import { sha256 } from "./canonical.ts";
import { isSupportedCodeId } from "./dependencies.ts";
import {
  isOutputSchema,
  type IndicatorOutputSchema,
} from "./outputSchema.ts";
import { TIMEFRAMES, type Timeframe } from "./types.ts";

export const MAX_BACKTEST_REQUEST_BYTES = 256_000;
export const MAX_STRATEGY_SOURCE_BYTES = 200_000;
export const MAX_INDICATOR_CONTRACT_BYTES = 200_000;
export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const INDICATOR_RESPONSE_BYTES = 2 * MAX_INDICATOR_CONTRACT_BYTES + 16_384;

export class BacktestRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "BacktestRequestError";
  }
}

export interface BacktestRequest {
  dataset: string;
  timeframes: Timeframe[];
  indicators: Partial<Record<Timeframe, string[]>>;
  strategy?: {
    id: string;
    version: string;
    source: string;
  };
}

export interface PublishedIndicatorContract {
  id: string;
  codeId: string;
  contractTs: string;
  sha256: string;
  contractSchemaVersion: number;
  outputSchema?: IndicatorOutputSchema;
}

export type HttpFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export function parseBacktestRequest(value: unknown): BacktestRequest {
  if (!isRecord(value)) {
    throw new BacktestRequestError("Request body must be a JSON object.", 400);
  }
  if (Object.keys(value).some((key) =>
    !["dataset", "timeframes", "indicators", "strategy"].includes(key)
  )) {
    throw new BacktestRequestError("Request contains an unsupported field.", 400);
  }

  if (
    typeof value.dataset !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value.dataset)
  ) {
    throw new BacktestRequestError("dataset must be a dataset ID, not a path.", 400);
  }

  if (!Array.isArray(value.timeframes) || value.timeframes.length === 0) {
    throw new BacktestRequestError(
      "timeframes must contain at least one supported timeframe.",
      400,
    );
  }
  if (value.timeframes.some((timeframe) =>
    typeof timeframe !== "string" || !TIMEFRAMES.includes(timeframe as Timeframe)
  )) {
    throw new BacktestRequestError("Unsupported timeframe in timeframes.", 400);
  }
  if (new Set(value.timeframes).size !== value.timeframes.length) {
    throw new BacktestRequestError("timeframes must not contain duplicates.", 400);
  }

  const timeframes = value.timeframes as Timeframe[];
  const indicators: Partial<Record<Timeframe, string[]>> = {};
  if (value.indicators !== undefined) {
    if (!isRecord(value.indicators)) {
      throw new BacktestRequestError("indicators must be an object keyed by timeframe.", 400);
    }
    for (const [timeframe, ids] of Object.entries(value.indicators)) {
      if (!TIMEFRAMES.includes(timeframe as Timeframe)) {
        throw new BacktestRequestError(`Unsupported timeframe '${timeframe}'.`, 400);
      }
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && UUID_PATTERN.test(id))) {
        throw new BacktestRequestError(
          `indicators.${timeframe} must contain UUID strings only.`,
          400,
        );
      }
      const normalizedIds = ids.map((id) => id.toLowerCase());
      if (new Set(normalizedIds).size !== ids.length) {
        throw new BacktestRequestError(`Duplicate indicator ID in ${timeframe}.`, 400);
      }
      indicators[timeframe as Timeframe] = normalizedIds;
    }
  }
  if (
    Object.keys(indicators).length !== timeframes.length ||
    timeframes.some((timeframe) => !Object.hasOwn(indicators, timeframe))
  ) {
    throw new BacktestRequestError(
      "indicators must contain exactly one entry for each declared timeframe.",
      400,
    );
  }
  const selectedIds = Object.values(indicators).flat();
  if (selectedIds.length > 24 || new Set(selectedIds.map((id) => id.toLowerCase())).size > 8) {
    throw new BacktestRequestError(
      "A backtest may select at most 24 indicator/timeframe pairs and 8 unique published indicators.",
      413,
    );
  }

  let strategy: BacktestRequest["strategy"];
  if (value.strategy !== undefined) {
    if (
      !isRecord(value.strategy) ||
      Object.keys(value.strategy).some((key) => !["id", "version", "source"].includes(key))
    ) {
      throw new BacktestRequestError(
        "strategy only supports id, version, and source fields.",
        400,
      );
    }
    if (
      typeof value.strategy.id !== "string" ||
      !UUID_PATTERN.test(value.strategy.id) ||
      typeof value.strategy.version !== "string" ||
      value.strategy.version.trim().length === 0 ||
      value.strategy.version.length > 128 ||
      typeof value.strategy.source !== "string" ||
      value.strategy.source.trim().length === 0
    ) {
      throw new BacktestRequestError(
        "strategy requires a UUID id, non-empty version, and non-empty TypeScript source.",
        400,
      );
    }
    if (new TextEncoder().encode(value.strategy.source).byteLength > MAX_STRATEGY_SOURCE_BYTES) {
      throw new BacktestRequestError("Strategy source exceeds the size limit.", 413);
    }
    strategy = {
      id: value.strategy.id.toLowerCase(),
      version: value.strategy.version,
      source: value.strategy.source,
    };
  }

  return { dataset: value.dataset, timeframes, indicators, ...(strategy ? { strategy } : {}) };
}

export interface StrategyValidationRequest {
  timeframes: Timeframe[];
  indicators: Partial<Record<Timeframe, string[]>>;
  strategy: { source: string };
}

export function parseStrategyValidationRequest(value: unknown): StrategyValidationRequest {
  if (!isRecord(value)) {
    throw new BacktestRequestError("Request body must be a JSON object.", 400);
  }
  if (Object.keys(value).some((key) => !["timeframes", "indicators", "strategy"].includes(key))) {
    throw new BacktestRequestError("Request contains an unsupported field.", 400);
  }

  const timeframes = value.timeframes;
  if (!Array.isArray(timeframes) || timeframes.length === 0) {
    throw new BacktestRequestError(
      "timeframes must contain at least one supported timeframe.",
      400,
    );
  }
  if (timeframes.some((timeframe) =>
    typeof timeframe !== "string" || !TIMEFRAMES.includes(timeframe as Timeframe)
  )) {
    throw new BacktestRequestError("Unsupported timeframe in timeframes.", 400);
  }
  if (new Set(timeframes).size !== timeframes.length) {
    throw new BacktestRequestError("timeframes must not contain duplicates.", 400);
  }

  if (!isRecord(value.indicators)) {
    throw new BacktestRequestError("indicators must be an object keyed by timeframe.", 400);
  }
  const indicators: Partial<Record<Timeframe, string[]>> = {};
  for (const [timeframe, ids] of Object.entries(value.indicators)) {
    if (!TIMEFRAMES.includes(timeframe as Timeframe)) {
      throw new BacktestRequestError(`Unsupported timeframe '${timeframe}'.`, 400);
    }
    if (!Array.isArray(ids) || !ids.every((id) =>
      typeof id === "string" && UUID_PATTERN.test(id)
    )) {
      throw new BacktestRequestError(
        `indicators.${timeframe} must contain UUID strings only.`,
        400,
      );
    }
    const normalizedIds = ids.map((id) => id.toLowerCase());
    if (new Set(normalizedIds).size !== normalizedIds.length) {
      throw new BacktestRequestError(`Duplicate indicator ID in ${timeframe}.`, 400);
    }
    indicators[timeframe as Timeframe] = normalizedIds;
  }
  if (
    Object.keys(indicators).length !== timeframes.length ||
    timeframes.some((timeframe) => !Object.hasOwn(indicators, timeframe))
  ) {
    throw new BacktestRequestError(
      "indicators must contain exactly one entry for each declared timeframe.",
      400,
    );
  }
  const selectedIds = Object.values(indicators).flat();
  if (selectedIds.length > 24 || new Set(selectedIds).size > 8) {
    throw new BacktestRequestError(
      "A validation request may select at most 24 indicator/timeframe pairs and 8 unique published indicators.",
      413,
    );
  }
  if (
    !isRecord(value.strategy) ||
    Object.keys(value.strategy).some((key) => key !== "source") ||
    typeof value.strategy.source !== "string" ||
    value.strategy.source.trim().length === 0
  ) {
    throw new BacktestRequestError("strategy.source must be non-empty TypeScript source.", 400);
  }
  if (new TextEncoder().encode(value.strategy.source).byteLength > MAX_STRATEGY_SOURCE_BYTES) {
    throw new BacktestRequestError("Strategy source exceeds the size limit.", 413);
  }

  return {
    timeframes: [...timeframes] as Timeframe[],
    indicators,
    strategy: { source: value.strategy.source },
  };
}

export async function resolvePublishedIndicatorContracts(
  request: Pick<BacktestRequest, "indicators">,
  serviceUrl: string,
  fetcher: HttpFetch = fetch,
): Promise<Map<string, PublishedIndicatorContract>> {
  const ids = [...new Set(Object.values(request.indicators).flat().map((id) => id.toLowerCase()))];
  const baseUrl = new URL(serviceUrl);
  if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") {
    throw new BacktestRequestError("Indicators Service URL must use HTTP or HTTPS.", 500);
  }

  const entries = await Promise.all(ids.map(async (id): Promise<[string, PublishedIndicatorContract]> => {
    let response: Response;
    try {
      const url = new URL(
        `/api/indicator-lab/indicators/get-indicator/${encodeURIComponent(id)}`,
        baseUrl,
      );
      response = await fetcher(url, { signal: AbortSignal.timeout(5_000) });
    } catch (error) {
      if (error instanceof BacktestRequestError) throw error;
      throw new BacktestRequestError(
        `Indicators Service is unavailable while resolving '${id}'.`,
        502,
      );
    }

    if (response.status === 404) {
      throw new BacktestRequestError(`Published indicator '${id}' was not found.`, 422);
    }
    if (!response.ok) {
      throw new BacktestRequestError(
        `Indicators Service returned HTTP ${response.status} for '${id}'.`,
        502,
      );
    }

    const contract = await parsePublishedContract(response, `indicator '${id}'`);
    if (contract.id.toLowerCase() !== id) {
      throw new BacktestRequestError(
        `Published indicator '${id}' resolved to a different UUID.`,
        422,
      );
    }
    return [id, contract];
  }));

  return new Map(entries);
}

async function parsePublishedContract(
  response: Response,
  label: string,
): Promise<PublishedIndicatorContract> {
  let value: unknown;
  try {
    const text = await readBoundedResponse(response, INDICATOR_RESPONSE_BYTES);
    value = JSON.parse(text) as unknown;
  } catch {
    throw new BacktestRequestError(
      `Indicators Service returned an invalid response for ${label}.`,
      502,
    );
  }
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    !UUID_PATTERN.test(value.id) ||
    typeof value.codeId !== "string" ||
    !isSupportedCodeId(value.codeId) ||
    typeof value.contractTs !== "string" ||
    value.contractTs.length === 0 ||
    new TextEncoder().encode(value.contractTs).byteLength > MAX_INDICATOR_CONTRACT_BYTES ||
    typeof value.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/i.test(value.sha256) ||
    ![1, 2, 3].includes(value.contractSchemaVersion as number) ||
    (value.contractSchemaVersion === 1 &&
      value.outputSchema !== null &&
      value.outputSchema !== undefined) ||
    ([2, 3].includes(value.contractSchemaVersion as number) &&
      !isOutputSchema(value.outputSchema))
  ) {
    throw new BacktestRequestError(
      `Published indicator returned an invalid or unsupported contract for ${label}.`,
      422,
    );
  }
  if (sha256(value.contractTs) !== value.sha256.toLowerCase()) {
    throw new BacktestRequestError(
      `Published indicator returned a contract with an invalid SHA-256 digest for ${label}.`,
      422,
    );
  }
  return {
    id: value.id.toLowerCase(),
    codeId: value.codeId,
    contractTs: value.contractTs,
    sha256: value.sha256.toLowerCase(),
    contractSchemaVersion: value.contractSchemaVersion as number,
    ...([2, 3].includes(value.contractSchemaVersion as number)
      ? { outputSchema: value.outputSchema as IndicatorOutputSchema }
      : {}),
  };
}

async function readBoundedResponse(response: Response, maxBytes: number): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new RangeError("Indicators Service response exceeds the size limit.");
  }
  if (!response.body) return "";

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new RangeError("Indicators Service response exceeds the size limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
