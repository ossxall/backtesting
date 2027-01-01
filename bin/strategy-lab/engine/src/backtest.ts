import { canonicalJson, sha256 } from "./canonical.ts";
import { hashFile, readParquetCandles } from "./dataset.ts";
import { runIndicators, assertSerializableConfig, indicatorIdentity } from "./indicators.ts";
import {
  persistReplayFile,
  replayFilePath,
  resolveReplayDirectory,
} from "./replayPersistence.ts";
import { resampleCandles } from "./resample.ts";
import { evaluateStrategy, prepareStrategy, strategyIdentity } from "./strategy.ts";
import { ENGINE_VERSION, PERSISTENCE_SCHEMA_VERSION } from "./constants.ts";
import {
  BASE_TIMEFRAME,
  TIMEFRAMES,
  TIMEFRAME_MS,
  type BacktestConfig,
  type BacktestResult,
  type Candle,
  type IndicatorModule,
  type StrategyImplementation,
  type Timeframe,
} from "./types.ts";

export { ENGINE_VERSION, PERSISTENCE_SCHEMA_VERSION } from "./constants.ts";

export const BACKTEST_REPLAY_DIRECTORY = resolveReplayDirectory();

export interface RunBacktestOptions {
  datasetPath: string;
  config?: BacktestConfig;
  indicatorImplementations?: ReadonlyMap<string, IndicatorModule>;
  strategyImplementation?: StrategyImplementation;
  strategySourceHash?: string;
  replayDirectory?: string;
  replayBatchBytes?: number;
  onProgress?: (event: BacktestProgressEvent) => void;
}

export type BacktestPhase =
  | "validate_config"
  | "hash_dataset"
  | "read_dataset"
  | "verify_dataset"
  | "resample_candles"
  | "prepare_strategy"
  | "run_indicators"
  | "evaluate_strategy"
  | "build_identity"
  | "build_result";

export type BacktestProgressEvent = {
  phase: BacktestPhase;
  status: "started" | "completed" | "failed";
  durationMs?: number;
};

async function runPhase<T>(
  phase: BacktestPhase,
  action: () => T | Promise<T>,
  onProgress?: (event: BacktestProgressEvent) => void,
): Promise<T> {
  const startedAt = performance.now();
  const report = (event: BacktestProgressEvent) => {
    try {
      onProgress?.(event);
    } catch {
      // Observability must not affect backtest behavior.
    }
  };
  try {
    report({ phase, status: "started" });
    const result = await action();
    report({
      phase,
      status: "completed",
      durationMs: Math.round(performance.now() - startedAt),
    });
    return result;
  } catch (error) {
    report({
      phase,
      status: "failed",
      durationMs: Math.round(performance.now() - startedAt),
    });
    throw error;
  }
}

export async function calculateBacktest(options: RunBacktestOptions): Promise<BacktestResult> {
  const progress = options.onProgress;
  const config = await runPhase("validate_config", () => {
    const value = options.config ?? {};
    assertSerializableConfig(value);
    return value;
  }, progress);
  const datasetHash = await runPhase("hash_dataset", () => hashFile(options.datasetPath), progress);
  const candles1m = await runPhase("read_dataset", () => readParquetCandles(options.datasetPath), progress);
  await runPhase("verify_dataset", async () => {
    if (await hashFile(options.datasetPath) !== datasetHash) {
      throw new Error("The input dataset changed while the backtest was being calculated.");
    }
  }, progress);
  const candles = await runPhase("resample_candles", () =>
    Object.fromEntries(
      TIMEFRAMES.map((timeframe) => [
        timeframe,
        timeframe === BASE_TIMEFRAME
          ? candles1m
          : resampleCandles(candles1m, timeframe as Exclude<Timeframe, "1m">),
      ]),
    ) as Record<(typeof TIMEFRAMES)[number], Candle[]>, progress);
  const strategy = await runPhase("prepare_strategy", () => prepareStrategy(
    config,
    options.strategyImplementation,
    options.strategySourceHash,
  ), progress);
  const indicators = await runPhase(
    "run_indicators",
    () => runIndicators(candles, config, options.indicatorImplementations),
    progress,
  );
  const decisions = await runPhase(
    "evaluate_strategy",
    () => evaluateStrategy(candles, indicators, strategy),
    progress,
  );

  const identity = await runPhase("build_identity", () => ({
    datasetHash,
    ...(options.strategySourceHash ? { strategyHash: options.strategySourceHash } : {}),
    config,
    engineVersion: ENGINE_VERSION,
    persistenceSchemaVersion: PERSISTENCE_SCHEMA_VERSION,
    indicators: indicatorIdentity(indicators),
    strategy: strategyIdentity(strategy),
    timeframes: TIMEFRAMES,
    resampling: {
      durationsMs: Object.fromEntries(
        TIMEFRAMES.filter((timeframe) => timeframe !== "1m")
          .map((timeframe) => [timeframe, TIMEFRAME_MS[timeframe]]),
      ),
      alignment: "UTC",
      weeklyAnchor: "Monday",
      incomplete: "discard-boundary-windows-only",
    },
  }), progress);
  return runPhase("build_result", () => ({
    id: sha256(canonicalJson(identity)),
    createdAt: new Date().toISOString(),
    datasetPath: options.datasetPath,
    datasetHash,
    ...(options.strategySourceHash ? { strategyHash: options.strategySourceHash } : {}),
    config,
    candles,
    indicators,
    decisions,
  }), progress);
}

export async function runBacktest(options: RunBacktestOptions): Promise<BacktestResult> {
  const result = await calculateBacktest(options);
  const replayDirectory = resolveReplayDirectory(
    options.replayDirectory,
  );
  await persistReplayFile(
    result,
    replayFilePath(replayDirectory, result.id),
    { replayBatchBytes: options.replayBatchBytes },
  );
  return result;
}
