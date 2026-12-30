import { resolve } from "node:path";
import { canonicalJson, sha256 } from "./canonical.ts";
import { hashFile, readParquetCandles } from "./dataset.ts";
import { runIndicators, assertSerializableConfig, indicatorIdentity } from "./indicators.ts";
import { persistBacktest } from "./persistence.ts";
import { resampleCandles } from "./resample.ts";
import { evaluateStrategy, prepareStrategy, strategyIdentity } from "./strategy.ts";
import { ENGINE_VERSION, PERSISTENCE_SCHEMA_VERSION } from "./constants.ts";
import {
  TIMEFRAMES,
  TIMEFRAME_MS,
  type BacktestConfig,
  type BacktestResult,
  type Candle,
  type IndicatorModule,
  type StrategyRuleDefinition,
} from "./types.ts";

export { ENGINE_VERSION, PERSISTENCE_SCHEMA_VERSION } from "./constants.ts";

export const BACKTEST_DATABASE_FILE = resolve(
  process.env.BACKTEST_DATABASE_FILE ?? resolve(import.meta.dir, "../backtests.sqlite"),
);

export interface RunBacktestOptions {
  datasetPath: string;
  config?: BacktestConfig;
  indicatorImplementations?: ReadonlyMap<string, IndicatorModule>;
  strategyImplementation?: StrategyRuleDefinition;
  strategySourceHash?: string;
}

export async function calculateBacktest(options: RunBacktestOptions): Promise<BacktestResult> {
  const config = options.config ?? {};
  assertSerializableConfig(config);
  const datasetHash = await hashFile(options.datasetPath);
  const candles1m = await readParquetCandles(options.datasetPath);
  if (await hashFile(options.datasetPath) !== datasetHash) {
    throw new Error("The input dataset changed while the backtest was being calculated.");
  }
  const candles = Object.fromEntries(
    TIMEFRAMES.map((timeframe) => [
      timeframe,
      timeframe === "1m" ? candles1m : resampleCandles(candles1m, timeframe),
    ]),
  ) as Record<(typeof TIMEFRAMES)[number], Candle[]>;
  const strategy = await prepareStrategy(
    config,
    options.strategyImplementation,
    options.strategySourceHash,
  );
  const indicators = await runIndicators(candles, config, options.indicatorImplementations);
  const decisions = await evaluateStrategy(candles, indicators, strategy);

  const identity = {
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
      incomplete: "discard",
    },
  };
  return {
    id: sha256(canonicalJson(identity)),
    createdAt: new Date().toISOString(),
    datasetPath: options.datasetPath,
    datasetHash,
    config,
    candles,
    indicators,
    decisions,
  };
}

export async function runBacktest(options: RunBacktestOptions): Promise<BacktestResult> {
  const result = await calculateBacktest(options);
  persistBacktest(BACKTEST_DATABASE_FILE, result);
  return result;
}
