import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { sha256 } from "./src/canonical.ts";
import { calculateBacktest } from "./src/backtest.ts";
import type { JobInput } from "./src/jobs.ts";
import type {
  BacktestConfig,
  BacktestResult,
  IndicatorModule,
  IndicatorMetadata,
  StrategyRuleDefinition,
} from "./src/types.ts";
import {
  MAX_JOB_INPUT_BYTES,
  MAX_JOB_RESULT_BYTES,
  MAX_JOB_RESULT_EXPANDED_BYTES,
} from "./src/jobs.ts";

const INPUT_PATH = "/input/job.json";
const DATASET_PATH = "/data/dataset.parquet";
const OUTPUT_PATH = "/output/result.json";
const CODE_DIR = "/tmp/backtest-code";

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
    !Array.isArray(value.contracts)
  ) {
    throw new TypeError("Invalid job input schema.");
  }
  return value as unknown as JobInput;
}

async function loadIndicators(input: JobInput): Promise<Map<string, IndicatorModule>> {
  const modules = new Map<string, IndicatorModule>();
  const selectedIds = new Set(Object.values(input.indicators).flat());
  if (selectedIds.size !== input.contracts.length) throw new TypeError("Job contracts do not match selected indicators.");
  await mkdir(CODE_DIR, { recursive: true, mode: 0o700 });

  for (const [index, contract] of input.contracts.entries()) {
    if (
      !selectedIds.has(contract.id) ||
      contract.contractSchemaVersion !== 1 ||
      sha256(contract.contractTs) !== contract.sha256
    ) {
      throw new TypeError("Published indicator contract failed worker verification.");
    }
    const sourcePath = join(CODE_DIR, `indicator-${index}.ts`);
    await writeFile(sourcePath, contract.contractTs, { encoding: "utf8", mode: 0o400 });
    const imported = await import(pathToFileURL(sourcePath).href) as Partial<IndicatorModule>;
    if (typeof imported.run !== "function") {
      throw new TypeError(`Published indicator '${contract.id}' must export run().`);
    }
    const exported = imported.definition as Partial<IndicatorMetadata> | undefined;
    const metadata: IndicatorMetadata = {
      id: contract.id,
      version: typeof exported?.version === "string" &&
        exported.version.length > 0 &&
        exported.version.length <= 128
        ? exported.version
        : "contract-v1",
      parameters: exported?.parameters ?? {},
      outputNullability: exported?.outputNullability ?? {},
      visualAllowsNull: exported?.visualAllowsNull ?? false,
    };
    const run: IndicatorModule["run"] = async (context) => {
      const result = await imported.run!(context);
      if ((!exported?.outputNullability || typeof exported.outputNullability !== "object") &&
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

async function loadStrategy(source: string): Promise<StrategyRuleDefinition> {
  await mkdir(CODE_DIR, { recursive: true, mode: 0o700 });
  const sourcePath = join(CODE_DIR, "strategy.ts");
  await writeFile(sourcePath, source, { encoding: "utf8", mode: 0o400 });
  const imported = await import(pathToFileURL(sourcePath).href) as {
    definition?: Partial<StrategyRuleDefinition>;
  };
  const definition = imported.definition;
  if (
    !definition ||
    typeof definition.run !== "function" ||
    typeof definition.id !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(definition.id) ||
    typeof definition.version !== "string" ||
    definition.version.length === 0 ||
    definition.version.length > 128
  ) {
    throw new TypeError("Strategy source must export a valid definition with id, version, and run().");
  }
  return definition as StrategyRuleDefinition;
}

async function main(): Promise<void> {
  const input = await loadInput();
  const indicatorImplementations = await loadIndicators(input);
  let strategyImplementation: StrategyRuleDefinition | undefined;
  let strategySourceHash: string | undefined;
  const config: BacktestConfig = {
    dataset: input.dataset,
    indicators: input.indicators as BacktestConfig["indicators"],
  };
  if (input.strategy) {
    strategySourceHash = sha256(input.strategy.source);
    strategyImplementation = await loadStrategy(input.strategy.source);
    config.strategy = {
      id: strategyImplementation.id,
      version: strategyImplementation.version,
    };
  }

  const result: BacktestResult = await calculateBacktest({
    datasetPath: DATASET_PATH,
    config,
    indicatorImplementations,
    strategyImplementation,
    strategySourceHash,
  });
  // Candles are reproducible from the mounted dataset and are rebuilt by the
  // trusted API before persistence, keeping the artifact bounded for large sets.
  const { candles: _candles, ...artifact } = result;
  const serialized = JSON.stringify(artifact);
  if (!serialized || Buffer.byteLength(serialized) > MAX_JOB_RESULT_EXPANDED_BYTES) {
    throw new RangeError("Backtest result exceeds the artifact size limit.");
  }
  const compressed = gzipSync(serialized, { level: 6 });
  if (compressed.byteLength > MAX_JOB_RESULT_BYTES) {
    throw new RangeError("Compressed backtest result exceeds the artifact size limit.");
  }
  await writeFile(`${OUTPUT_PATH}.gz`, compressed, { mode: 0o600 });
}

main().catch((error: unknown) => {
  // Do not echo submitted source or arbitrary worker values into container logs.
  void error;
  console.error("Backtest worker failed.");
  process.exitCode = 1;
});
