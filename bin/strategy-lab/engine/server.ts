import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { extname, basename, join, resolve } from "node:path";
import { BACKTEST_DATABASE_FILE, runBacktest } from "./src/backtest.ts";
import {
  BacktestRequestError,
  type HttpFetch,
  MAX_BACKTEST_REQUEST_BYTES,
  parseBacktestRequest,
  resolvePublishedIndicatorContracts,
} from "./src/backtestRequest.ts";
import type { BacktestConfig, BacktestResult } from "./src/types.ts";
import { listPersistedBacktests } from "./src/persistence.ts";

const DATASET_DIR = resolve(import.meta.dir, "dataset");
const DATASET_CATALOG_PATH = "/api/strategy-lab/engine/datasets";
const BACKTESTS_PATH = "/api/strategy-lab/engine/backtests";
const DATASET_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const DEFAULT_INDICATORS_SERVICE_URL = "http://127.0.0.1:3003";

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
  backtestDatabasePath?: string;
  fetch?: HttpFetch;
  runBacktest?: (options: { datasetPath: string; config: BacktestConfig }) => Promise<BacktestResult>;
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
  const backtestDatabasePath = options.backtestDatabasePath ?? BACKTEST_DATABASE_FILE;

  return Bun.serve({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 8787,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === BACKTESTS_PATH) {
        if (request.method === "GET") {
          try {
            return Response.json({ backtests: listPersistedBacktests(backtestDatabasePath) }, {
              headers: { "Cache-Control": "no-store" },
            });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.error("Failed to load backtests:", message);
            return Response.json({ error: "Failed to load backtests" }, { status: 500 });
          }
        }
        if (request.method !== "POST") {
          return Response.json({ error: "Method not allowed" }, { status: 405 });
        }

        try {
          const value = await readRequestJson(request);
          const backtestRequest = parseBacktestRequest(value);
          const catalog = await discoverDatasets(datasetDir);
          if (!catalog.datasets.includes(backtestRequest.dataset)) {
            throw new BacktestRequestError(
              `Unknown dataset '${backtestRequest.dataset}'.`,
              422,
            );
          }

          const contracts = await resolvePublishedIndicatorContracts(
            backtestRequest,
            indicatorsServiceUrl,
            options.fetch ?? fetch,
          );
          if (backtestRequest.strategy || contracts.size > 0) {
            throw new BacktestRequestError(
              "Backtest code execution is disabled until strategy and indicator contracts run in an isolated worker.",
              503,
            );
          }

          const config: BacktestConfig = {
            dataset: backtestRequest.dataset,
            indicators: backtestRequest.indicators,
          };
          const result = await (options.runBacktest ?? runBacktest)({
            datasetPath: resolve(datasetDir, `${backtestRequest.dataset}.parquet`),
            config,
          });
          return Response.json({
            id: result.id,
            candles: Object.fromEntries(
              Object.entries(result.candles).map(([timeframe, candles]) => [
                timeframe,
                candles.length,
              ]),
            ),
            indicators: result.indicators.map(({ id, timeframe, version }) => ({
              id,
              timeframe,
              version,
            })),
            decisions: result.decisions.length,
          }, {
            headers: { "Cache-Control": "no-store" },
          });
        } catch (error) {
          if (error instanceof BacktestRequestError) {
            return Response.json({ error: error.message }, { status: error.status });
          }
          const message = error instanceof Error ? error.message : String(error);
          console.error("Failed to run backtest request:", message);
          return Response.json({ error: "Failed to run backtest" }, { status: 500 });
        }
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
        const message = error instanceof Error ? error.message : String(error);
        console.error("Failed to load dataset catalog:", message);
        return Response.json({ error: "Failed to load dataset catalog" }, { status: 500 });
      }
    },
  });
}

async function readRequestJson(request: Request): Promise<unknown> {
  const contentType = request.headers.get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  if (contentType !== "application/json") {
    throw new BacktestRequestError("Content-Type must be application/json.", 415);
  }
  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BACKTEST_REQUEST_BYTES) {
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
      if (totalBytes > MAX_BACKTEST_REQUEST_BYTES) {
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
  try {
    return JSON.parse(new TextDecoder().decode(body)) as unknown;
  } catch {
    throw new BacktestRequestError("Request body must be valid JSON.", 400);
  }
}

if (import.meta.main) {
  const server = createApiServer();
  console.log(`Strategy Lab engine API listening on http://${server.hostname}:${server.port}`);
}
