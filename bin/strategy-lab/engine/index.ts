import { resolve } from "node:path";
import {
  BACKTEST_REPLAY_DIRECTORY,
  runBacktest,
} from "./src/backtest.ts";
import { replayFilePath } from "./src/replayPersistence.ts";
import { assertSerializableConfig } from "./src/indicators.ts";
import type { BacktestConfig } from "./src/types.ts";

const CONFIG_FILE = resolve(import.meta.dir, "config.json");

export {
  BACKTEST_REPLAY_DIRECTORY,
  calculateBacktest,
  runBacktest,
} from "./src/backtest.ts";
export {
  DEFAULT_REPLAY_BATCH_BYTES,
  listReplayBacktests,
  persistReplayFile,
  replayFilePath,
  resolveReplayBatchBytes,
  resolveReplayDirectory,
} from "./src/replayPersistence.ts";
export { readParquetCandles, validateCandles, hashFile } from "./src/dataset.ts";
export { resampleCandles } from "./src/resample.ts";
export type * from "./src/types.ts";

async function readConfig(): Promise<BacktestConfig> {
  let value: unknown;
  try {
    value = await Bun.file(CONFIG_FILE).json();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read config file '${CONFIG_FILE}': ${message}`, { cause: error });
  }

  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`Config file '${CONFIG_FILE}' must contain a JSON object.`);
  }
  return value as BacktestConfig;
}

async function main(): Promise<void> {
  const config = await readConfig();
  assertSerializableConfig(config);
  if (!config.dataset) {
    throw new Error("config.dataset is required and must name a dataset in bin/engine/dataset.");
  }
  const datasetPath = resolve(import.meta.dir, "dataset", `${config.dataset}.parquet`);

  const result = await runBacktest({ datasetPath, config });
  console.log(JSON.stringify({
    id: result.id,
    datasetHash: result.datasetHash,
    candles: Object.fromEntries(
      Object.entries(result.candles).map(([timeframe, candles]) => [timeframe, candles.length]),
    ),
    indicators: result.indicators.map(({ timeframe, id, version }) => ({ timeframe, id, version })),
    decisions: result.decisions.length,
    replayFile: replayFilePath(BACKTEST_REPLAY_DIRECTORY, result.id),
  }, null, 2));
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
