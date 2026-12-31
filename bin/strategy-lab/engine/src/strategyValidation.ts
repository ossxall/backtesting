import type { PublishedIndicatorContract, StrategyValidationRequest } from "./backtestRequest.ts";
import type { Timeframe } from "./types.ts";

export type StrategyDiagnosticSeverity = "error" | "warning" | "info";

export interface StrategyDiagnostic {
  severity: StrategyDiagnosticSeverity;
  code: string;
  message: string;
  start: number;
  end: number;
}

export interface StrategyValidationResult {
  valid: boolean;
  diagnostics: StrategyDiagnostic[];
  diagnosticsTruncated?: true;
}

export class StrategyValidationUnavailableError extends Error {
  constructor() {
    super("Strategy validation is unavailable.");
    this.name = "StrategyValidationUnavailableError";
  }
}

const VALIDATION_TIMEOUT_MS = 2_000;
const MAX_DIAGNOSTICS = 100;
const MAX_DIAGNOSTIC_MESSAGE_LENGTH = 400;

export async function validateStrategySource(
  request: StrategyValidationRequest,
  contracts: ReadonlyMap<string, PublishedIndicatorContract>,
  signal?: AbortSignal,
): Promise<StrategyValidationResult> {
  const worker = new Worker(new URL("./strategyValidationWorker.ts", import.meta.url), {
    type: "module",
  });

  return await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (result?: StrategyValidationResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      void worker.terminate();
      if (result) resolve(result);
      else reject(new StrategyValidationUnavailableError());
    };
    const timeout = setTimeout(() => finish(), VALIDATION_TIMEOUT_MS);
    const onAbort = () => finish();
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.onmessage = ({ data }: MessageEvent<unknown>) => {
      const result = data;
      if (!isValidationResult(result, request.strategy.source.length)) {
        finish();
        return;
      }
      finish(result);
    };
    worker.onerror = () => finish();
    if (signal?.aborted) {
      finish();
      return;
    }
    try {
      worker.postMessage({
        source: request.strategy.source,
        timeframes: request.timeframes,
        indicators: request.indicators,
        contracts: [...contracts.values()].map((contract) => ({
          id: contract.id,
          codeId: contract.codeId,
          sha256: contract.sha256,
          contractSchemaVersion: contract.contractSchemaVersion,
          ...(contract.outputSchema
            ? { outputSchema: contract.outputSchema }
            : {}),
        })),
      });
    } catch {
      finish();
    }
  });
}

export function capStrategyDiagnostics(
  diagnostics: readonly StrategyDiagnostic[],
  sourceLength: number,
): StrategyValidationResult {
  const bounded = diagnostics.slice(0, MAX_DIAGNOSTICS).map((diagnostic) => ({
    severity: diagnostic.severity,
    code: diagnostic.code.slice(0, 80),
    message: diagnostic.message
      .replace(/[\r\n\t]+/g, " ")
      .slice(0, MAX_DIAGNOSTIC_MESSAGE_LENGTH),
    start: Math.max(0, Math.min(sourceLength, diagnostic.start)),
    end: Math.max(
      Math.max(0, Math.min(sourceLength, diagnostic.start)),
      Math.min(sourceLength, diagnostic.end),
    ),
  }));
  const hasErrors = diagnostics.some((diagnostic) => diagnostic.severity === "error");
  return {
    valid: !hasErrors,
    diagnostics: bounded,
    ...(diagnostics.length > MAX_DIAGNOSTICS ? { diagnosticsTruncated: true as const } : {}),
  };
}

function isValidationResult(value: unknown, sourceLength: number): value is StrategyValidationResult {
  if (
    typeof value !== "object" ||
    value === null ||
    !("diagnostics" in value) ||
    !Array.isArray(value.diagnostics) ||
    !("valid" in value) ||
    typeof value.valid !== "boolean" ||
    ("diagnosticsTruncated" in value && value.diagnosticsTruncated !== true)
  ) {
    return false;
  }
  if (
    value.diagnostics.length > MAX_DIAGNOSTICS ||
    value.valid !== !value.diagnostics.some((diagnostic: unknown) =>
      typeof diagnostic === "object" &&
      diagnostic !== null &&
      "severity" in diagnostic &&
      diagnostic.severity === "error"
    )
  ) {
    return false;
  }
  return value.diagnostics.every((diagnostic: unknown) =>
    typeof diagnostic === "object" &&
    diagnostic !== null &&
    "severity" in diagnostic &&
    ["error", "warning", "info"].includes(String(diagnostic.severity)) &&
    "code" in diagnostic &&
    typeof diagnostic.code === "string" &&
    diagnostic.code.length <= 80 &&
    "message" in diagnostic &&
    typeof diagnostic.message === "string" &&
    diagnostic.message.length <= MAX_DIAGNOSTIC_MESSAGE_LENGTH &&
    "start" in diagnostic &&
    Number.isInteger(diagnostic.start) &&
    (diagnostic.start as number) >= 0 &&
    (diagnostic.start as number) <= sourceLength &&
    "end" in diagnostic &&
    Number.isInteger(diagnostic.end) &&
    (diagnostic.end as number) >= (diagnostic.start as number) &&
    (diagnostic.end as number) <= sourceLength
  );
}

export interface StrategyAnalysisInput {
  source: string;
  timeframes: readonly Timeframe[];
  indicators: Partial<Record<Timeframe, string[]>>;
  contracts: readonly Pick<
    PublishedIndicatorContract,
    "id" | "codeId" | "sha256" | "contractSchemaVersion" | "outputSchema"
  >[];
}
