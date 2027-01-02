import type { Dirent } from "node:fs";
import { gunzipSync } from "node:zlib";
import { readdir } from "node:fs/promises";
import { extname, basename, join, resolve } from "node:path";
import { connect, StringCodec, type NatsConnection } from "nats";
import { runBacktest } from "./src/backtest.ts";
import {
  BacktestRequestError,
  type HttpFetch,
  type PublishedIndicatorContract,
  MAX_BACKTEST_REQUEST_BYTES,
  parseBacktestRequest,
  parseStrategyValidationRequest,
  resolvePublishedIndicatorContracts,
} from "./src/backtestRequest.ts";
import {
  StrategyValidationUnavailableError,
  validateStrategySource,
} from "./src/strategyValidation.ts";
import {
  BASE_TIMEFRAME,
  TIMEFRAMES,
  TIMEFRAME_MS,
  type BacktestConfig,
  type BacktestResult,
  type Candle,
  type Timeframe,
} from "./src/types.ts";
import {
  listReplayBacktests,
  persistReplayFile,
  replayFilePath,
  resolveReplayDirectory,
} from "./src/replayPersistence.ts";
import {
  MAX_DECISION_TOTAL_BYTES,
  MAX_DECISION_VALUE_BYTES,
  MAX_DECISIONS,
} from "./src/strategyLimits.ts";
import { sha256 } from "./src/canonical.ts";
import { hashFile } from "./src/dataset.ts";
import { readParquetCandles } from "./src/dataset.ts";
import { resampleCandles } from "./src/resample.ts";
import {
  isOutputSchema,
  outputSchemasEqual,
  validateSchemaOutputs,
} from "./src/outputSchema.ts";
import {
  claimJob,
  countActiveJobs,
  createJob,
  expireStaleJobs,
  failJob,
  getJob,
  JOB_ID_PATTERN,
  MAX_JOB_INPUT_BYTES,
  MAX_JOB_RESULT_BYTES,
  MAX_JOB_RESULT_EXPANDED_BYTES,
  readJobInput,
  removeJobInput,
  completeJob,
  summarizeResult,
  type JobInput,
} from "./src/jobs.ts";

const DATASET_DIR = resolve(import.meta.dir, "dataset");
const DATASET_CATALOG_PATH = "/api/strategy-lab/engine/datasets";
const BACKTESTS_PATH = "/api/strategy-lab/engine/backtests";
const STRATEGY_VALIDATE_PATH = "/api/strategy-lab/engine/strategies/validate";
const DATASET_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const DEFAULT_INDICATORS_SERVICE_URL = "http://127.0.0.1:3003";
const DEFAULT_JOBS_DIR = resolve(import.meta.dir, ".jobs");
const JOBS_MAX_IN_FLIGHT = 16;
const MAX_ACTIVE_VALIDATIONS = 4;
const VALIDATION_RATE_WINDOW_MS = 60_000;
const VALIDATION_RATE_LIMIT = 120;

type LogLevel = "info" | "warn" | "error";
type LogFields = Record<string, unknown>;

function log(level: LogLevel, event: string, fields: LogFields = {}): void {
  console[level](JSON.stringify({
    timestamp: new Date().toISOString(),
    service: "strategy-engine",
    event,
    ...fields,
  }));
}

function safeLogText(value: string, maxLength = 500): string {
  return value
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "[redacted-url]")
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, maxLength);
}

function errorFields(error: unknown): LogFields {
  if (error instanceof Error) {
    return {
      errorType: safeLogText(error.name || "Error", 80),
      errorMessage: safeLogText(error.message || "Unknown error."),
    };
  }
  return { errorType: "UnknownError", errorMessage: "Unknown error." };
}

function durationSince(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
}

export type DatasetMetadata = {
  name: string;
  symbol: string;
  granularity: string;
  source: string;
};

export type DatasetCatalog = {
  datasets: string[];
  metadata: Record<string, DatasetMetadata>;
};

type ApiServerOptions = {
  hostname?: string;
  port?: number;
  datasetDir?: string;
  indicatorsServiceUrl?: string;
  fetch?: HttpFetch;
  runBacktest?: (options: {
    datasetPath: string;
    config: BacktestConfig;
    replayDirectory?: string;
    replayBatchBytes?: number;
  }) => Promise<BacktestResult>;
  replayDirectory?: string;
  replayBatchBytes?: number;
  jobsDirectory?: string;
  internalPort?: number;
  runnerHealthUrl?: string;
  natsUrl?: string;
  publishJob?: (jobId: string) => Promise<void>;
  loadCandles?: (datasetPath: string) => Promise<Record<Timeframe, Candle[]>>;
};

function isMissingPath(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

function isDatasetId(value: unknown): value is string {
  return typeof value === "string" && DATASET_ID_PATTERN.test(value);
}

function isDatasetMetadata(value: unknown, dataset: string): value is DatasetMetadata {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const metadata = value as Record<string, unknown>;
  return (
    metadata.name === dataset &&
    typeof metadata.symbol === "string" &&
    metadata.symbol.trim().length > 0 &&
    typeof metadata.granularity === "string" &&
    metadata.granularity.trim().length > 0 &&
    typeof metadata.source === "string" &&
    metadata.source.trim().length > 0
  );
}

export async function discoverDatasets(datasetDir = DATASET_DIR): Promise<DatasetCatalog> {
  let entries: Dirent[];
  try {
    entries = await readdir(datasetDir, { withFileTypes: true });
  } catch (error) {
    if (!isMissingPath(error)) throw error;
    entries = [];
  }

  const datasets = [
    ...new Set(
      entries
        .filter((entry) => entry.isFile() && extname(entry.name).toLowerCase() === ".parquet")
        .map((entry) => basename(entry.name, extname(entry.name)))
        .filter(isDatasetId),
    ),
  ].sort((left, right) => left.localeCompare(right));
  const sidecars = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
  const metadata: Record<string, DatasetMetadata> = {};

  for (const dataset of datasets) {
    const sidecar = `${dataset}.json`;
    if (!sidecars.has(sidecar)) continue;

    const value: unknown = await Bun.file(join(datasetDir, sidecar)).json();
    if (!isDatasetMetadata(value, dataset)) {
      throw new TypeError(
        `Invalid dataset metadata '${sidecar}': expected name to match the dataset and non-empty symbol, granularity, and source strings.`,
      );
    }
    metadata[dataset] = value;
  }

  return { datasets, metadata };
}

export function createApiServer(options: ApiServerOptions = {}) {
  const datasetDir = options.datasetDir ?? DATASET_DIR;
  const indicatorsServiceUrl =
    options.indicatorsServiceUrl ??
    process.env.INDICATORS_SERVICE_URL ??
    DEFAULT_INDICATORS_SERVICE_URL;
  const replayDirectory = resolveReplayDirectory(options.replayDirectory);
  const jobsDirectory = options.jobsDirectory ?? process.env.BACKTEST_JOBS_DIR ?? DEFAULT_JOBS_DIR;
  const runnerHealthUrl = options.runnerHealthUrl ??
    process.env.BACKTEST_RUNNER_HEALTH_URL ?? "http://127.0.0.1:8789/health";
  const natsUrl = options.natsUrl ?? process.env.NATS_URL ?? "nats://127.0.0.1:4222";
  let publisher: Promise<NatsConnection> | undefined;
  let activeValidations = 0;
  const validationRequests = new Map<string, { startedAt: number; count: number }>();
  let server!: Bun.Server<unknown> & { internalServer?: Bun.Server<unknown> };

  function acquireValidationSlot(request: Request): boolean {
    const now = Date.now();
    const key = server.requestIP(request)?.address ?? "local";
    let bucket = validationRequests.get(key);
    if (!bucket || now - bucket.startedAt >= VALIDATION_RATE_WINDOW_MS) {
      bucket = { startedAt: now, count: 0 };
      validationRequests.set(key, bucket);
    }
    if (bucket.count >= VALIDATION_RATE_LIMIT || activeValidations >= MAX_ACTIVE_VALIDATIONS) {
      return false;
    }
    bucket.count += 1;
    activeValidations += 1;
    if (validationRequests.size > 1_024) {
      for (const [address, entry] of validationRequests) {
        if (now - entry.startedAt >= VALIDATION_RATE_WINDOW_MS) {
          validationRequests.delete(address);
        }
      }
    }
    while (validationRequests.size > 2_048) {
      const oldest = validationRequests.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      validationRequests.delete(oldest);
    }
    return true;
  }

  async function publishJob(jobId: string): Promise<void> {
    if (options.publishJob) return options.publishJob(jobId);
    const pending = publisher ??= connect({ servers: natsUrl, timeout: 2_000 });
    let connection: NatsConnection;
    try {
      connection = await pending;
    } catch (error) {
      if (publisher === pending) publisher = undefined;
      throw error;
    }
    try {
      await connection.jetstream().publish("backtest.jobs", StringCodec().encode(jobId), {
        msgID: jobId,
      });
    } catch (error) {
      if (publisher === pending) publisher = undefined;
      void connection.close();
      throw error;
    }
  }

  async function isolatedRunnerReady(): Promise<boolean> {
    try {
      const response = await (options.fetch ?? fetch)(runnerHealthUrl, {
        signal: AbortSignal.timeout(1_500),
      });
      if (!response.ok) return false;
      const health: unknown = await response.json();
      return isRecord(health) && health.ready === true;
    } catch {
      return false;
    }
  }

  server = Bun.serve({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 8787,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === STRATEGY_VALIDATE_PATH) {
        if (request.method !== "POST") {
          return Response.json({ error: "Method not allowed" }, { status: 405 });
        }
        if (!acquireValidationSlot(request)) {
          return Response.json(
            { code: "VALIDATION_RATE_LIMITED", message: "Too many validation requests." },
            { status: 429 },
          );
        }
        try {
          const value = await readRequestJson(request);
          const validationRequest = parseStrategyValidationRequest(value);
          let contracts: Map<string, PublishedIndicatorContract>;
          try {
            contracts = await resolvePublishedIndicatorContracts(
              validationRequest,
              indicatorsServiceUrl,
              options.fetch ?? fetch,
            );
          } catch {
            throw new StrategyValidationUnavailableError();
          }
          const result = await validateStrategySource(validationRequest, contracts, request.signal);
          return Response.json(result, {
            headers: { "Cache-Control": "no-store" },
          });
        } catch (error) {
          if (error instanceof StrategyValidationUnavailableError) {
            return Response.json(
              { code: "VALIDATION_UNAVAILABLE", message: "Strategy validation is unavailable." },
              { status: 503 },
            );
          }
          if (error instanceof BacktestRequestError) {
            return Response.json(
              { code: "INVALID_VALIDATION_REQUEST", message: error.message },
              { status: error.status },
            );
          }
          return Response.json(
            { code: "VALIDATION_UNAVAILABLE", message: "Strategy validation is unavailable." },
            { status: 503 },
          );
        } finally {
          activeValidations = Math.max(0, activeValidations - 1);
        }
      }
      if (pathname === BACKTESTS_PATH) {
        if (request.method === "GET") {
          try {
            return Response.json({ backtests: await listReplayBacktests(replayDirectory) }, {
              headers: { "Cache-Control": "no-store" },
            });
          } catch (error) {
            log("error", "backtest_history_load_failed", errorFields(error));
            return Response.json({ error: "Failed to load backtests" }, { status: 500 });
          }
        }
        if (request.method !== "POST") {
          return Response.json({ error: "Method not allowed" }, { status: 405 });
        }

        const requestId = crypto.randomUUID();
        const requestStartedAt = performance.now();
        try {
          const value = await readRequestJson(request);
          const backtestRequest = parseBacktestRequest(value);
          const needsWorker = Boolean(
            backtestRequest.strategy || Object.values(backtestRequest.indicators).some((ids) => ids.length > 0),
          );
          const catalog = await discoverDatasets(datasetDir);
          if (!catalog.datasets.includes(backtestRequest.dataset)) {
            throw new BacktestRequestError(
              `Unknown dataset '${backtestRequest.dataset}'.`,
              422,
            );
          }

          const hasStrategy = backtestRequest.strategy !== undefined;
          if (hasStrategy && !acquireValidationSlot(request)) {
            return Response.json(
              { error: "Strategy validation is busy. Try again shortly." },
              { status: 429 },
            );
          }
          let contracts: Map<string, PublishedIndicatorContract>;
          let validation: Awaited<ReturnType<typeof validateStrategySource>> | undefined;
          try {
            contracts = await resolvePublishedIndicatorContracts(
              backtestRequest,
              indicatorsServiceUrl,
              options.fetch ?? fetch,
            );
            if (backtestRequest.strategy) {
              validation = await validateStrategySource({
                timeframes: backtestRequest.timeframes,
                indicators: backtestRequest.indicators,
                strategy: { source: backtestRequest.strategy.source },
              }, contracts, request.signal);
            }
          } catch (error) {
            if (backtestRequest.strategy) {
              throw new StrategyValidationUnavailableError();
            }
            throw error;
          } finally {
            if (hasStrategy) {
              activeValidations = Math.max(0, activeValidations - 1);
            }
          }
          if (validation && !validation.valid) {
            return Response.json(validation, {
              status: 422,
              headers: { "Cache-Control": "no-store" },
            });
          }
          if (needsWorker) {
            if (!await isolatedRunnerReady()) {
              throw new BacktestRequestError(
                "Isolated backtest runner is unavailable or has not verified Docker and gVisor.",
                503,
              );
            }
            await expireStaleJobs(jobsDirectory);
            if (await countActiveJobs(jobsDirectory) >= JOBS_MAX_IN_FLIGHT) {
              throw new BacktestRequestError("Backtest queue is full. Try again later.", 429);
            }

            const jobId = crypto.randomUUID();
            const input: JobInput = {
              version: 1,
              dataset: backtestRequest.dataset,
              indicators: backtestRequest.indicators,
              ...(backtestRequest.strategy ? { strategy: backtestRequest.strategy } : {}),
              contracts: [...contracts.values()],
            };
            const inputSize = Buffer.byteLength(JSON.stringify(input));
            if (inputSize > MAX_JOB_INPUT_BYTES) {
              throw new BacktestRequestError("Resolved contracts exceed the aggregate size limit.", 413);
            }
            await createJob(jobsDirectory, jobId, input);
            log("info", "backtest_job_queued", {
              requestId,
              jobId,
              dataset: input.dataset,
              strategyEnabled: Boolean(input.strategy),
              indicatorCount: Object.values(input.indicators).reduce((count, ids) => count + ids.length, 0),
              inputBytes: inputSize,
              queueDepth: await countActiveJobs(jobsDirectory),
            });
            const publishStartedAt = performance.now();
            try {
              await publishJob(jobId);
              log("info", "backtest_job_published", {
                requestId,
                jobId,
                durationMs: durationSince(publishStartedAt),
              });
            } catch (error) {
              await failJob(jobsDirectory, jobId, "Unable to publish the backtest job.");
              await removeJobInput(jobsDirectory, jobId);
              log("error", "backtest_job_publish_failed", {
                requestId,
                jobId,
                durationMs: durationSince(publishStartedAt),
                ...errorFields(error),
              });
              throw new BacktestRequestError("Backtest queue is unavailable.", 503);
            }
            return Response.json({
              jobId,
              status: "queued",
              statusUrl: `${BACKTESTS_PATH}/${jobId}`,
              resultUrl: `${BACKTESTS_PATH}/${jobId}/result`,
            }, {
              status: 202,
              headers: { "Cache-Control": "no-store" },
            });
          }

          const config: BacktestConfig = {
            dataset: backtestRequest.dataset,
            indicators: backtestRequest.indicators,
          };
          log("info", "backtest_sync_started", {
            requestId,
            dataset: backtestRequest.dataset,
            indicatorCount: Object.values(backtestRequest.indicators).reduce((count, ids) => count + ids.length, 0),
          });
          const backtestStartedAt = performance.now();
          const result = await (options.runBacktest ?? runBacktest)({
            datasetPath: resolve(datasetDir, `${backtestRequest.dataset}.parquet`),
            config,
            replayDirectory,
            replayBatchBytes: options.replayBatchBytes,
          });
          log("info", "backtest_sync_completed", {
            requestId,
            dataset: backtestRequest.dataset,
            durationMs: durationSince(backtestStartedAt),
            indicatorCount: result.indicators.length,
            decisionCount: result.decisions.length,
          });
          return Response.json({
            id: result.id,
            candles: Object.fromEntries(
              Object.entries(result.candles).map(([timeframe, candles]) => [
                timeframe,
                candles.length,
              ]),
            ),
            indicators: result.indicators.map(({
              id,
              timeframe,
              version,
              schemaVersion,
              outputSchema,
            }) => ({
              id,
              timeframe,
              version,
              schemaVersion,
              ...(outputSchema ? { outputSchema } : {}),
            })),
            decisions: result.decisions.length,
          }, {
            headers: { "Cache-Control": "no-store" },
          });
        } catch (error) {
          if (error instanceof StrategyValidationUnavailableError) {
            return Response.json(
              { code: "VALIDATION_UNAVAILABLE", message: "Strategy validation is unavailable." },
              { status: 503 },
            );
          }
          if (error instanceof BacktestRequestError) {
            log("warn", "backtest_request_rejected", {
              requestId,
              httpStatus: error.status,
              durationMs: durationSince(requestStartedAt),
              ...errorFields(error),
            });
            return Response.json({ error: error.message }, { status: error.status });
          }
          log("error", "backtest_request_failed", {
            requestId,
            httpStatus: 500,
            durationMs: durationSince(requestStartedAt),
            ...errorFields(error),
          });
          return Response.json({ error: "Failed to run backtest" }, { status: 500 });
        }
      }

      const jobMatch = pathname.match(
        /^\/api\/strategy-lab\/engine\/backtests\/([0-9a-f-]{36})(?:\/(result))?$/i,
      );
      if (jobMatch) {
        if (request.method !== "GET") {
          return Response.json({ error: "Method not allowed" }, { status: 405 });
        }
        const jobId = jobMatch[1]!;
        if (!JOB_ID_PATTERN.test(jobId)) return Response.json({ error: "Not found" }, { status: 404 });
        await expireStaleJobs(jobsDirectory);
        const job = await getJob(jobsDirectory, jobId);
        if (!job) return Response.json({ error: "Not found" }, { status: 404 });
        if (jobMatch[2] === "result") {
          if (job.status !== "completed") {
            return Response.json({ job }, {
              status: job.status === "failed" ? 409 : 202,
              headers: { "Cache-Control": "no-store" },
            });
          }
          return Response.json({ result: job.result }, {
            headers: { "Cache-Control": "no-store" },
          });
        }
        return Response.json({ job }, { headers: { "Cache-Control": "no-store" } });
      }

      if (pathname !== DATASET_CATALOG_PATH) {
        return Response.json({ error: "Not found" }, { status: 404 });
      }
      if (request.method !== "GET") {
        return Response.json({ error: "Method not allowed" }, { status: 405 });
      }

      try {
        return Response.json(await discoverDatasets(datasetDir), {
          headers: { "Cache-Control": "no-store" },
        });
      } catch (error) {
        log("error", "backtest_dataset_catalog_load_failed", errorFields(error));
        return Response.json({ error: "Failed to load dataset catalog" }, { status: 500 });
      }
    },
  }) as Bun.Server<unknown> & { internalServer?: Bun.Server<unknown> };

  const internalServer = Bun.serve({
    hostname: "127.0.0.1",
    port: options.internalPort ?? Number(process.env.BACKTEST_INTERNAL_PORT ?? 8788),
    async fetch(request) {
      const url = new URL(request.url);
      const match = url.pathname.match(/^\/internal\/jobs\/([0-9a-f-]{36})\/(claim|result|fail)$/i);
      if (!match || !JOB_ID_PATTERN.test(match[1]!)) {
        return Response.json({ error: "Not found" }, { status: 404 });
      }
      const jobId = match[1]!;
      const action = match[2]!;
      const actionStartedAt = performance.now();
      try {
        if (action === "claim" && request.method === "POST") {
          const input = await claimJob(jobsDirectory, jobId);
          if (!input) {
            log("warn", "backtest_job_claim_rejected", {
              jobId,
              httpStatus: 409,
              durationMs: durationSince(actionStartedAt),
            });
            return Response.json({ error: "Job is not claimable." }, { status: 409 });
          }
          log("info", "backtest_job_claimed", {
            jobId,
            dataset: input.dataset,
            strategyEnabled: Boolean(input.strategy),
            indicatorCount: Object.values(input.indicators).reduce((count, ids) => count + ids.length, 0),
            inputBytes: Buffer.byteLength(JSON.stringify(input)),
            durationMs: durationSince(actionStartedAt),
          });
          return Response.json({ input }, { headers: { "Cache-Control": "no-store" } });
        }
        if (action === "result" && request.method === "POST") {
          let value: unknown;
          let compressedBytes: number | undefined;
          let expandedBytes: number | undefined;
          const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
          if (contentType === "application/gzip") {
            const compressed = await readRequestBytes(request, MAX_JOB_RESULT_BYTES);
            compressedBytes = compressed.byteLength;
            log("info", "backtest_job_result_received", {
              jobId,
              contentType,
              compressedBytes,
            });
            let expanded: Buffer;
            try {
              expanded = gunzipSync(compressed, { maxOutputLength: MAX_JOB_RESULT_EXPANDED_BYTES });
            } catch (error) {
              if (error instanceof RangeError) throw error;
              throw new TypeError("Worker artifact is not a valid gzip stream.");
            }
            try {
              value = JSON.parse(new TextDecoder().decode(expanded)) as unknown;
            } catch {
              throw new TypeError("Worker artifact is not valid JSON.");
            }
            expandedBytes = expanded.byteLength;
          } else {
            value = await readRequestJson(request, MAX_JOB_RESULT_BYTES);
            expandedBytes = Buffer.byteLength(JSON.stringify(value));
            log("info", "backtest_job_result_received", {
              jobId,
              contentType: contentType ?? "unknown",
              artifactBytes: expandedBytes,
            });
          }
          log("info", "backtest_job_result_decoded", {
            jobId,
            ...(compressedBytes !== undefined ? { compressedBytes } : {}),
            ...(expandedBytes !== undefined ? { expandedBytes } : {}),
            durationMs: durationSince(actionStartedAt),
          });
          const input = await readJobInput(jobsDirectory, jobId);
          if (!input) return Response.json({ error: "Job is not running." }, { status: 409 });
          const datasetPath = resolve(datasetDir, `${input.dataset}.parquet`);
          const datasetLoadStartedAt = performance.now();
          const datasetHash = await hashFile(datasetPath);
          let candles: Record<Timeframe, Candle[]> | undefined =
            await (options.loadCandles ?? loadDatasetCandles)(datasetPath);
          if (await hashFile(datasetPath) !== datasetHash) {
            throw new TypeError("The authorized dataset changed while the artifact was being validated.");
          }
          log("info", "backtest_job_dataset_rebuilt", {
            jobId,
            timeframeCandleCounts: Object.fromEntries(
              Object.entries(candles).map(([timeframe, bars]) => [timeframe, bars.length]),
            ),
            durationMs: durationSince(datasetLoadStartedAt),
          });
          const validationStartedAt = performance.now();
          let result: BacktestResult | undefined =
            validateWorkerResult(value, input, datasetHash, datasetPath, candles);
          const validationDurationMs = durationSince(validationStartedAt);
          const resultSummary = summarizeResult(result);
          const resultId = result.id;
          const replayStartedAt = performance.now();
          const replayInfo = await persistReplayFile(
            result,
            replayFilePath(replayDirectory, resultId),
            { replayBatchBytes: options.replayBatchBytes },
          );
          log("info", "backtest_job_replay_persisted", {
            jobId,
            frameCount: replayInfo.frameCount,
            fileSizeBytes: replayInfo.fileSizeBytes,
            durationMs: durationSince(replayStartedAt),
          });
          result = undefined;
          candles = undefined;
          value = undefined;
          const persistenceStartedAt = performance.now();
          const job = await completeJob(jobsDirectory, jobId, resultSummary);
          if (!job) return Response.json({ error: "Job not found." }, { status: 404 });
          if (job.status !== "completed") {
            return Response.json({ error: "Job is not running." }, { status: 409 });
          }
          await removeJobInput(jobsDirectory, jobId);
          log("info", "backtest_job_result_accepted", {
            jobId,
            artifactBytes: expandedBytes,
            compressedBytes,
            indicatorCount: resultSummary.indicators.length,
            decisionCount: resultSummary.decisions,
            validationDurationMs,
            persistenceDurationMs: durationSince(persistenceStartedAt),
            totalDurationMs: durationSince(actionStartedAt),
          });
          return Response.json({ job }, { headers: { "Cache-Control": "no-store" } });
        }
        if (action === "fail" && request.method === "POST") {
          const value = await readRequestJson(request, 8_192);
          const message = isRecord(value) && typeof value.error === "string"
            ? value.error
            : "Worker failed.";
          const job = await failJob(jobsDirectory, jobId, message);
          if (!job) return Response.json({ error: "Job not found." }, { status: 404 });
          await removeJobInput(jobsDirectory, jobId);
          log("error", "backtest_job_failure_recorded", {
            jobId,
            failure: safeLogText(message, 300),
            durationMs: durationSince(actionStartedAt),
          });
          return Response.json({ job }, { headers: { "Cache-Control": "no-store" } });
        }
        log("warn", "backtest_job_internal_request_rejected", {
          jobId,
          action,
          method: request.method,
          httpStatus: 405,
          durationMs: durationSince(actionStartedAt),
        });
        return Response.json({ error: "Method not allowed" }, { status: 405 });
      } catch (error) {
        const httpStatus = error instanceof BacktestRequestError
          ? error.status
          : error instanceof RangeError
          ? 413
          : error instanceof TypeError
          ? 422
          : 500;
        log("error", "backtest_job_internal_request_failed", {
          jobId,
          action,
          httpStatus,
          durationMs: durationSince(actionStartedAt),
          ...errorFields(error),
        });
        return Response.json({ error: "Invalid or unavailable job payload." }, {
          status: httpStatus,
        });
      }
    },
  });
  server.internalServer = internalServer;
  const originalStop = server.stop.bind(server);
  server.stop = ((closeActiveConnections?: boolean) => {
    server.internalServer?.stop(closeActiveConnections);
    void publisher?.then((connection) => connection.close()).catch(() => {});
    return originalStop(closeActiveConnections);
  }) as typeof server.stop;
  return server;
}

async function readRequestJson(request: Request, maxBytes = MAX_BACKTEST_REQUEST_BYTES): Promise<unknown> {
  const contentType = request.headers.get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  if (contentType !== "application/json") {
    throw new BacktestRequestError("Content-Type must be application/json.", 415);
  }
  const body = await readRequestBytes(request, maxBytes);
  try {
    return JSON.parse(new TextDecoder().decode(body)) as unknown;
  } catch {
    throw new BacktestRequestError("Request body must be valid JSON.", 400);
  }
}

async function readRequestBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new BacktestRequestError("Request body exceeds the size limit.", 413);
  }
  if (!request.body) throw new BacktestRequestError("Request body must be valid JSON.", 400);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new BacktestRequestError("Request body exceeds the size limit.", 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertSerializableArtifact(value: unknown, path = "result"): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`${path} contains a non-finite number.`);
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      assertSerializableArtifact(value[index], `${path}[${index}]`);
    }
    return;
  }
  if (!isRecord(value)) throw new TypeError(`${path} is not JSON serializable.`);
  for (const [key, nested] of Object.entries(value)) {
    assertSerializableArtifact(nested, `${path}.${key}`);
  }
}

function validateAlignedOutput(value: unknown, length: number, path: string): void {
  if (Array.isArray(value)) {
    if (value.length !== length) throw new TypeError(`${path} is not aligned with its candles.`);
    return;
  }
  if (!isRecord(value)) return;
  if (value.kind === "series" && Array.isArray(value.values)) {
    if (value.values.length !== length) throw new TypeError(`${path} is not aligned with its candles.`);
    return;
  }
  for (const [key, nested] of Object.entries(value)) {
    validateAlignedOutput(nested, length, `${path}.${key}`);
  }
}

async function loadDatasetCandles(datasetPath: string): Promise<Record<Timeframe, Candle[]>> {
  const minuteCandles = await readParquetCandles(datasetPath);
  return Object.fromEntries(
    TIMEFRAMES.map((timeframe) => [
      timeframe,
      timeframe === BASE_TIMEFRAME
        ? minuteCandles
        : resampleCandles(minuteCandles, timeframe as Exclude<Timeframe, "1m">),
    ]),
  ) as Record<Timeframe, Candle[]>;
}

function validateWorkerResult(
  value: unknown,
  input: JobInput,
  expectedDatasetHash: string,
  datasetPath: string,
  candles: Record<Timeframe, Candle[]>,
): BacktestResult {
  if (!isRecord(value)) throw new TypeError("Worker artifact must be a JSON object.");
  if (Object.keys(value).some((key) =>
    !["id", "createdAt", "datasetHash", "strategyHash", "config", "indicators", "decisions"].includes(key)
  )) {
    throw new TypeError("Worker artifact contains unsupported fields.");
  }
  if (
    typeof value.id !== "string" ||
    !/^[a-f0-9]{64}$/i.test(value.id) ||
    typeof value.datasetHash !== "string" ||
    !/^[a-f0-9]{64}$/i.test(value.datasetHash) ||
    value.datasetHash !== expectedDatasetHash ||
    typeof value.createdAt !== "string" ||
    !Number.isFinite(Date.parse(value.createdAt)) ||
    !isRecord(value.config) ||
    value.config.dataset !== input.dataset ||
    "candles" in value ||
    "datasetPath" in value ||
    !Array.isArray(value.indicators) ||
    !Array.isArray(value.decisions)
  ) {
    throw new TypeError("Worker artifact does not match the result schema.");
  }
  const configuredIndicators = value.config.indicators;
  if (!isRecord(configuredIndicators)) throw new TypeError("Worker artifact has invalid indicator config.");
  if (Object.keys(value.config).some((key) => !["dataset", "indicators", "strategy"].includes(key))) {
    throw new TypeError("Worker artifact has unsupported config fields.");
  }
  if (Object.keys(configuredIndicators).length !== Object.keys(input.indicators).length) {
    throw new TypeError("Worker artifact config does not match its queued job.");
  }
  for (const [timeframe, ids] of Object.entries(input.indicators)) {
    if (JSON.stringify(configuredIndicators[timeframe]) !== JSON.stringify(ids)) {
      throw new TypeError("Worker artifact config does not match its queued job.");
    }
  }
  const requested = new Set(
    Object.entries(input.indicators).flatMap(([timeframe, ids]) => ids.map((id) => `${timeframe}:${id}`)),
  );
  const expectedTimeframes = new Set(Object.keys(input.indicators));
  const candleLengths: Partial<Record<Timeframe, number>> = {};
  let totalCandles = 0;
  for (const timeframe of TIMEFRAMES) {
    const bars = candles[timeframe];
    if (!Array.isArray(bars)) throw new TypeError(`Engine could not rebuild ${timeframe} candles.`);
    candleLengths[timeframe] = bars.length;
    totalCandles += bars.length;
    if (totalCandles > 10_000_000) throw new RangeError("Worker artifact contains too many candles.");
    let previousTime = -Infinity;
    for (let index = 0; index < bars.length; index += 1) {
      const candle = bars[index];
      if (
        !isRecord(candle) ||
        candle.index !== index ||
        !Number.isSafeInteger(candle.time) ||
        (candle.time as number) <= previousTime ||
        !["open", "high", "low", "close", "volume"].every((key) =>
          typeof candle[key] === "number" && Number.isFinite(candle[key])
        ) ||
        (candle.high as number) < Math.max(candle.open as number, candle.close as number, candle.low as number) ||
        (candle.low as number) > Math.min(candle.open as number, candle.close as number, candle.high as number) ||
        (candle.volume as number) < 0
      ) {
        throw new TypeError(`Worker artifact has invalid ${timeframe} candle data.`);
      }
      previousTime = candle.time as number;
    }
  }
  function hasCandleCloseAt(timeframe: Timeframe, closeTime: number): boolean {
    const bars = candles[timeframe] ?? [];
    const candleTime = closeTime - TIMEFRAME_MS[timeframe];
    let low = 0;
    let high = bars.length;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      if (bars[middle]!.time < candleTime) low = middle + 1;
      else high = middle;
    }
    return low < bars.length && bars[low]!.time === candleTime;
  }
  const seenIndicators = new Set<string>();
  for (const indicator of value.indicators) {
    if (
      !isRecord(indicator) ||
      typeof indicator.id !== "string" ||
      typeof indicator.timeframe !== "string" ||
      !TIMEFRAMES.includes(indicator.timeframe as Timeframe) ||
      typeof indicator.version !== "string" ||
      indicator.version.length === 0 ||
      indicator.version.length > 128 ||
      ![1, 2, 3].includes(indicator.schemaVersion as number) ||
      !("parameters" in indicator) ||
      typeof indicator.codeId !== "string" ||
      typeof indicator.contractHash !== "string" ||
      !isRecord(indicator.outputs) ||
      !("visual" in indicator)
    ) {
      throw new TypeError("Worker artifact contains an invalid indicator.");
    }
    const key = `${indicator.timeframe}:${indicator.id}`;
    if (!requested.has(key) || seenIndicators.has(key)) {
      throw new TypeError("Worker artifact contains an unexpected indicator.");
    }
    const contract = input.contracts.find((entry) => entry.id === indicator.id);
    const schemaMatchesPublishedContract = contract &&
      [2, 3].includes(contract.contractSchemaVersion)
      ? isOutputSchema(contract.outputSchema) &&
        isOutputSchema(indicator.outputSchema) &&
        outputSchemasEqual(indicator.outputSchema, contract.outputSchema)
      : contract?.contractSchemaVersion === 1 &&
        !Object.hasOwn(indicator, "outputSchema");
    const allowedIndicatorFields = contract &&
        [2, 3].includes(contract.contractSchemaVersion)
      ? ["id", "codeId", "version", "contractHash", "timeframe", "parameters", "schemaVersion", "outputSchema", "outputs", "visual"]
      : ["id", "codeId", "version", "contractHash", "timeframe", "parameters", "schemaVersion", "outputs", "visual"];
    if (
      !contract ||
      Object.keys(indicator).some((field) => !allowedIndicatorFields.includes(field)) ||
      indicator.schemaVersion !== contract.contractSchemaVersion ||
      indicator.codeId !== contract.codeId ||
      indicator.contractHash !== contract.sha256 ||
      !schemaMatchesPublishedContract
    ) {
      throw new TypeError("Worker artifact contains an unexpected indicator identity or contract hash.");
    }
    seenIndicators.add(key);
    const indicatorLength = candleLengths[indicator.timeframe as Timeframe] ?? 0;
    if ([2, 3].includes(contract.contractSchemaVersion)) {
      if (!isOutputSchema(contract.outputSchema)) {
        throw new TypeError("Published indicator has invalid output schema metadata.");
      }
      validateSchemaOutputs(
        contract.outputSchema,
        indicator.outputs,
        indicatorLength,
        `indicators.${contract.codeId}.outputs`,
      );
    } else {
      for (const [name, output] of Object.entries(indicator.outputs)) {
        validateAlignedOutput(output, indicatorLength, `indicators.${name}`);
      }
    }
  }
  if (seenIndicators.size !== requested.size) {
    throw new TypeError("Worker artifact is missing requested indicators.");
  }
  for (const [timeframe, ids] of Object.entries(configuredIndicators)) {
    if (!expectedTimeframes.has(timeframe) || !Array.isArray(ids) ||
      ids.some((id) => typeof id !== "string" || !input.contracts.some((contract) => contract.id === id))) {
      throw new TypeError("Worker artifact config does not match its queued job.");
    }
  }
  if (input.strategy) {
    if (!isRecord(value.config.strategy) ||
      Object.keys(value.config.strategy).some((key) => key !== "id" && key !== "version") ||
      value.config.strategy.id !== input.strategy.id ||
      value.config.strategy.version !== input.strategy.version ||
      value.strategyHash !== sha256(input.strategy.source)) {
      throw new TypeError("Worker artifact is missing strategy identity.");
    }
  } else if (value.config.strategy !== undefined) {
    throw new TypeError("Worker artifact contains an unrequested strategy.");
  } else if (value.strategyHash !== undefined) {
    throw new TypeError("Worker artifact contains an unrequested strategy hash.");
  }
  let decisionBytes = 0;
  if (value.decisions.length > MAX_DECISIONS) throw new RangeError("Worker artifact contains too many decisions.");
  const seenDecisions = new Set<string>();
  for (const decision of value.decisions) {
    if (
      !isRecord(decision) ||
      !Number.isSafeInteger(decision.index) ||
      (decision.index as number) < 0 ||
      (decision.index as number) >= (candleLengths[BASE_TIMEFRAME] ?? 0) ||
      typeof decision.timeframe !== "string" ||
      !TIMEFRAMES.includes(decision.timeframe as Timeframe) ||
      !input.strategy ||
      decision.strategyId !== input.strategy.id ||
      decision.strategyVersion !== input.strategy.version ||
      !isRecord(decision.value) ||
      Object.keys(decision.value).length !== 1 ||
      !["BUY", "SELL", "HOLD"].includes(decision.value.action as string)
    ) {
      throw new TypeError("Worker artifact contains an invalid strategy decision.");
    }
    if (Object.keys(decision).some((key) =>
      !["index", "timeframe", "strategyId", "strategyVersion", "value"].includes(key)
    )) {
      throw new TypeError("Worker artifact decision contains unsupported fields.");
    }
    const timeframe = decision.timeframe as Timeframe;
    const decisionCandle = candles[BASE_TIMEFRAME]![decision.index as number]!;
    const closeTime = decisionCandle.time + TIMEFRAME_MS[BASE_TIMEFRAME];
    if (!hasCandleCloseAt(timeframe, closeTime)) {
      throw new TypeError("Worker artifact decision is not attributed to a timeframe close.");
    }
    const decisionKey = `${decision.index}:${timeframe}:${input.strategy.id}:${input.strategy.version}`;
    if (seenDecisions.has(decisionKey)) {
      throw new TypeError("Worker artifact contains duplicate decisions for one timeframe close.");
    }
    seenDecisions.add(decisionKey);
    const serializedDecision = JSON.stringify(decision.value);
    decisionBytes += Buffer.byteLength(serializedDecision);
    if (
      Buffer.byteLength(serializedDecision) > MAX_DECISION_VALUE_BYTES ||
      decisionBytes > MAX_DECISION_TOTAL_BYTES
    ) {
      throw new RangeError("Worker artifact decisions exceed the output limit.");
    }
  }
  assertSerializableArtifact(value);
  return { ...value, datasetPath, candles } as unknown as BacktestResult;
}

if (import.meta.main) {
  const server = createApiServer();
  log("info", "strategy_engine_ready", {
    hostname: server.hostname,
    port: server.port,
    internalPort: server.internalServer?.port,
    queueLimit: JOBS_MAX_IN_FLIGHT,
  });
}
