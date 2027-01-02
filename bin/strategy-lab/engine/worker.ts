import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { sha256 } from "./src/canonical.ts";
import { calculateBacktest } from "./src/backtest.ts";
import { isSupportedCodeId } from "./src/dependencies.ts";
import { isOutputSchema } from "./src/outputSchema.ts";
import type { JobInput } from "./src/jobs.ts";
import type {
  BacktestConfig,
  BacktestResult,
  IndicatorModule,
  IndicatorMetadata,
  StrategyImplementation,
} from "./src/types.ts";
import { TIMEFRAMES } from "./src/types.ts";
import {
  MAX_JOB_INPUT_BYTES,
  MAX_JOB_RESULT_BYTES,
  MAX_JOB_RESULT_EXPANDED_BYTES,
} from "./src/jobs.ts";

const INPUT_PATH = "/input/job.json";
const DATASET_PATH = "/data/dataset.parquet";
const OUTPUT_PATH = "/output/result.json";
const CODE_DIR = "/tmp/backtest-code";
const WORKER_JOB_ID = process.env.BACKTEST_JOB_ID ?? "unknown";
let activeStage = "startup";

function safeErrorType(error: unknown): string {
  if (error instanceof SyntaxError) return "SyntaxError";
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof RangeError) return "RangeError";
  if (error instanceof ReferenceError) return "ReferenceError";
  if (error instanceof URIError) return "URIError";
  if (error instanceof EvalError) return "EvalError";
  if (error instanceof Error) return "Error";
  return "UnknownError";
}

function logWorkerEvent(
  event: "backtest_worker_phase" | "backtest_worker_failed",
  fields: Record<string, string | number>,
): void {
  // Only fixed phase names, status, duration, and built-in error class are logged.
  console.info(JSON.stringify({ event, jobId: WORKER_JOB_ID, ...fields }));
}

async function runWorkerPhase<T>(phase: string, action: () => T | Promise<T>): Promise<T> {
  activeStage = phase;
  const startedAt = performance.now();
  logWorkerEvent("backtest_worker_phase", { phase, status: "started" });
  try {
    const result = await action();
    logWorkerEvent("backtest_worker_phase", {
      phase,
      status: "completed",
      durationMs: Math.round(performance.now() - startedAt),
    });
    return result;
  } catch (error) {
    logWorkerEvent("backtest_worker_phase", {
      phase,
      status: "failed",
      durationMs: Math.round(performance.now() - startedAt),
      errorType: safeErrorType(error),
    });
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function loadInput(): Promise<JobInput> {
  const raw = await readFile(INPUT_PATH, "utf8");
  if (Buffer.byteLength(raw) > MAX_JOB_INPUT_BYTES) throw new RangeError("Job input exceeds the size limit.");
  const value: unknown = JSON.parse(raw);
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    typeof value.dataset !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value.dataset) ||
    !isRecord(value.indicators) ||
    !Array.isArray(value.contracts) ||
    (value.strategy !== undefined &&
      (!isRecord(value.strategy) ||
        typeof value.strategy.id !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.strategy.id) ||
        typeof value.strategy.version !== "string" ||
        value.strategy.version.trim().length === 0 ||
        value.strategy.version.length > 128 ||
        typeof value.strategy.source !== "string" ||
        value.strategy.source.trim().length === 0))
  ) {
    throw new TypeError("Invalid job input schema.");
  }
  if (Object.keys(value).some((key) =>
    !["version", "dataset", "indicators", "strategy", "contracts"].includes(key)
  )) {
    throw new TypeError("Job input contains unsupported fields.");
  }
  for (const [timeframe, ids] of Object.entries(value.indicators)) {
    if (
      !TIMEFRAMES.includes(timeframe as (typeof TIMEFRAMES)[number]) ||
      !Array.isArray(ids) ||
      ids.some((id) =>
        typeof id !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
      ) ||
      new Set((ids as string[]).map((id) => id.toLowerCase())).size !== ids.length
    ) {
      throw new TypeError("Job input contains invalid indicator UUID/timeframe selections.");
    }
  }
  if (value.strategy !== undefined) {
    if (Object.keys(value.strategy).some((key) => !["id", "version", "source"].includes(key))) {
      throw new TypeError("Job input strategy contains unsupported fields.");
    }
  }
  return value as unknown as JobInput;
}

async function loadIndicators(input: JobInput): Promise<Map<string, IndicatorModule>> {
  const modules = new Map<string, IndicatorModule>();
  const selectedIds = new Set(Object.values(input.indicators).flat());
  if (selectedIds.size !== input.contracts.length) throw new TypeError("Job contracts do not match selected indicators.");
  const codeIds = new Set<string>();
  await mkdir(CODE_DIR, { recursive: true, mode: 0o700 });

  for (const [index, contract] of input.contracts.entries()) {
    if (
      !selectedIds.has(contract.id) ||
      typeof contract.codeId !== "string" ||
      !isSupportedCodeId(contract.codeId) ||
      ![1, 2, 3].includes(contract.contractSchemaVersion) ||
      (contract.contractSchemaVersion === 1 && contract.outputSchema !== undefined) ||
      ([2, 3].includes(contract.contractSchemaVersion) && !isOutputSchema(contract.outputSchema)) ||
      sha256(contract.contractTs) !== contract.sha256
    ) {
      throw new TypeError("Published indicator contract failed worker verification.");
    }
    if (codeIds.has(contract.codeId.toLowerCase())) {
      throw new TypeError("Job contracts contain duplicate codeIds.");
    }
    codeIds.add(contract.codeId.toLowerCase());
    const sourcePath = join(CODE_DIR, `indicator-${index}.ts`);
    await writeFile(sourcePath, contract.contractTs, { encoding: "utf8", mode: 0o400 });
    const imported = await import(pathToFileURL(sourcePath).href) as Partial<IndicatorModule>;
    if (
      contract.contractSchemaVersion === 3
        ? typeof imported.createIndicator !== "function" || typeof imported.run === "function"
        : typeof imported.run !== "function" || typeof imported.createIndicator === "function"
    ) {
      throw new TypeError(
        `Published indicator '${contract.id}' entry point does not match v${contract.contractSchemaVersion}.`,
      );
    }
    const exported = imported.definition as Partial<IndicatorMetadata> | undefined;
    const metadata: IndicatorMetadata = {
      id: contract.id,
      codeId: contract.codeId,
      contractSchemaVersion: contract.contractSchemaVersion,
      ...(contract.outputSchema ? { outputSchema: contract.outputSchema } : {}),
      version: typeof exported?.version === "string" &&
        exported.version.length > 0 &&
        exported.version.length <= 128
        ? exported.version
        : "contract-v1",
      parameters: exported?.parameters ?? {},
      outputNullability: exported?.outputNullability ?? {},
      visualAllowsNull: contract.contractSchemaVersion === 3
        ? true
        : exported?.visualAllowsNull ?? false,
    };
    if (contract.contractSchemaVersion === 3) {
      modules.set(contract.id, {
        definition: metadata,
        createIndicator: imported.createIndicator,
        contractHash: contract.sha256,
      });
      continue;
    }
    const run: IndicatorModule["run"] = async (context) => {
      const result = await imported.run!(context);
      if (contract.contractSchemaVersion === 1 &&
        (!exported?.outputNullability || typeof exported.outputNullability !== "object") &&
        result && typeof result === "object" && "outputs" in result &&
        result.outputs && typeof result.outputs === "object") {
        for (const [name, output] of Object.entries(result.outputs as Record<string, unknown>)) {
          if (containsNull(output)) {
            metadata.outputNullability = { ...metadata.outputNullability, [name]: true };
          }
        }
      }
      if (exported?.visualAllowsNull === undefined && result && typeof result === "object" &&
        "visual" in result && containsNull(result.visual)) {
        metadata.visualAllowsNull = true;
      }
      return result;
    };
    modules.set(contract.id, {
      definition: metadata,
      run,
      contractHash: contract.sha256,
    });
  }
  return modules;
}

function containsNull(value: unknown): boolean {
  if (value === null) return true;
  if (Array.isArray(value)) return value.some(containsNull);
  if (value && typeof value === "object") return Object.values(value).some(containsNull);
  return false;
}

async function loadStrategy(source: string): Promise<StrategyImplementation> {
  await mkdir(CODE_DIR, { recursive: true, mode: 0o700 });
  const sourcePath = join(CODE_DIR, "strategy.ts");
  await writeFile(sourcePath, `${source}\nexport { onTimeframeClose };\n`, {
    encoding: "utf8",
    mode: 0o400,
  });
  const imported = await import(pathToFileURL(sourcePath).href) as Record<string, unknown>;
  if (Object.keys(imported).length !== 1 || !Object.hasOwn(imported, "onTimeframeClose")) {
    throw new TypeError("Strategy source must export only onTimeframeClose.");
  }
  return { onTimeframeClose: imported.onTimeframeClose as StrategyImplementation["onTimeframeClose"] };
}

async function main(): Promise<void> {
  const input = await runWorkerPhase("load_input", loadInput);
  const indicatorImplementations = await runWorkerPhase(
    "load_indicators",
    () => loadIndicators(input),
  );
  let strategyImplementation: StrategyImplementation | undefined;
  let strategySourceHash: string | undefined;
  const config: BacktestConfig = {
    dataset: input.dataset,
    indicators: input.indicators as BacktestConfig["indicators"],
  };
  if (input.strategy) {
    strategySourceHash = sha256(input.strategy.source);
    strategyImplementation = await runWorkerPhase(
      "load_strategy",
      () => loadStrategy(input.strategy!.source),
    );
    config.strategy = {
      id: input.strategy.id,
      version: input.strategy.version,
    };
  }

  const result: BacktestResult = await runWorkerPhase("calculate_backtest", () =>
    calculateBacktest({
      datasetPath: DATASET_PATH,
      config,
      indicatorImplementations,
      strategyImplementation,
      strategySourceHash,
      onProgress: ({ phase, status, durationMs }) => {
        activeStage = phase;
        const fields: Record<string, string | number> = { phase, status };
        if (durationMs !== undefined) fields.durationMs = durationMs;
        logWorkerEvent("backtest_worker_phase", fields);
      },
    }));
  // Candles are reproducible from the mounted dataset and are rebuilt by the
  // trusted API before persistence, keeping the artifact bounded for large sets.
  const { candles: _candles, datasetPath: _datasetPath, ...artifact } = result;
  const serialized = await runWorkerPhase("serialize_artifact", () => {
    const value = JSON.stringify(artifact);
    if (!value || Buffer.byteLength(value) > MAX_JOB_RESULT_EXPANDED_BYTES) {
      throw new RangeError("Backtest result exceeds the artifact size limit.");
    }
    return value;
  });
  const compressed = await runWorkerPhase("compress_artifact", () => {
    const value = gzipSync(serialized, { level: 6 });
    if (value.byteLength > MAX_JOB_RESULT_BYTES) {
      throw new RangeError("Compressed backtest result exceeds the artifact size limit.");
    }
    return value;
  });
  await runWorkerPhase(
    "write_artifact",
    () => writeFile(`${OUTPUT_PATH}.gz`, compressed, { mode: 0o600 }),
  );
}

main().catch((error: unknown) => {
  // Do not echo submitted source, error messages, or stack traces into logs.
  logWorkerEvent("backtest_worker_failed", {
    phase: activeStage,
    errorType: safeErrorType(error),
  });
  process.exitCode = 1;
});
