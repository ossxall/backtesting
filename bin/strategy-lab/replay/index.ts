import { existsSync } from "node:fs";
import { openDatabase, openReadDatabase } from "../engine/src/persistence.ts";
import type { IndicatorOutputSchema } from "../engine/src/outputSchema.ts";
import {
  BASE_TIMEFRAME,
  TIMEFRAMES,
  TIMEFRAME_MS,
  type Candle,
  type PersistedDecision,
  type Timeframe,
} from "../engine/src/types.ts";

export interface ReplayMetadata {
  backtestId: string;
  dataset: string | null;
  datasetPath: string;
  datasetHash: string;
  granularity: Timeframe;
  range: {
    startTime: number | null;
    endTime: number | null;
    candleCount: number;
  };
  strategy: { id: string; version: string } | null;
  indicators: Array<{
    id: string;
    timeframe: Timeframe;
    version: string;
    schemaVersion: number;
    outputSchema?: IndicatorOutputSchema;
  }>;
  config: Record<string, unknown>;
  engineVersion: string;
  persistenceSchemaVersion: number;
}

export interface ReplayFrame {
  index: number;
  time: number;
  candle: Candle;
  outputs: Record<Timeframe, Record<string, unknown> | null>;
  decisions: PersistedDecision[];
  state: {
    orders: unknown[];
    executions: unknown[];
    balance: number | null;
    positions: unknown[];
    equity: number | null;
    costs: number | null;
  };
}

export interface Replay {
  metadata: ReplayMetadata;
  next(): ReplayFrame | null;
  prev(): ReplayFrame | null;
  close(): void;
}

interface OutputRow {
  indicator_id: string;
  outputs_json: string;
}

interface IndicatorMetadataRow {
  id: string;
  timeframe: Timeframe;
  version: string;
  schemaVersion: number;
  outputSchemaJson: string | null;
}

interface CountRow {
  count: number;
  startTime: number | null;
  lastTime: number | null;
}

interface BacktestRow {
  id: string;
  datasetPath: string;
  datasetHash: string;
  configJson: string;
  engineVersion: string;
  schemaVersion: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function openReplay(databasePath: string, backtestId: string): Replay {
  if (!existsSync(databasePath)) {
    throw new Error(`Backtest '${backtestId}' was not found.`);
  }
  // Apply pending schema migrations before opening the replay connection readonly.
  openDatabase(databasePath).close();
  const db = openReadDatabase(databasePath);
  try {
    const backtest = db
      .query(`
        SELECT
          id,
          dataset_path AS datasetPath,
          dataset_hash AS datasetHash,
          config_json AS configJson,
          engine_version AS engineVersion,
          schema_version AS schemaVersion
        FROM backtests WHERE id = ?
      `)
      .get(backtestId) as BacktestRow | null;
    if (!backtest) {
      throw new Error(`Backtest '${backtestId}' was not found.`);
    }
    const config: unknown = JSON.parse(backtest.configJson);
    if (!isRecord(config)) throw new TypeError("Persisted backtest config is invalid.");

    const countRow = db
      .query(`
        SELECT
          COUNT(*) AS count,
          MIN(time) AS startTime,
          MAX(time) AS lastTime
        FROM candles
        WHERE backtest_id = ? AND timeframe = ?
      `)
      .get(backtestId, BASE_TIMEFRAME) as CountRow | null;
    const candleCount = Number(countRow?.count ?? 0);
    const strategyConfig = isRecord(config.strategy) ? config.strategy : null;
    const indicators = (db.query(`
      SELECT
        indicator_id AS id,
        timeframe,
        version,
        schema_version AS schemaVersion,
        output_schema_json AS outputSchemaJson
      FROM indicators
      WHERE backtest_id = ?
      ORDER BY timeframe, indicator_id
    `).all(backtestId) as IndicatorMetadataRow[]).map((indicator) => ({
      id: indicator.id,
      timeframe: indicator.timeframe,
      version: indicator.version,
      schemaVersion: Number(indicator.schemaVersion),
      ...(indicator.outputSchemaJson
        ? { outputSchema: JSON.parse(indicator.outputSchemaJson) as IndicatorOutputSchema }
        : {}),
    }));
    const metadata: ReplayMetadata = {
      backtestId,
      dataset: typeof config.dataset === "string" ? config.dataset : null,
      datasetPath: backtest.datasetPath,
      datasetHash: backtest.datasetHash,
      granularity: BASE_TIMEFRAME,
      range: {
        startTime: countRow?.startTime ?? null,
        endTime: countRow?.lastTime === null || countRow?.lastTime === undefined
          ? null
          : countRow.lastTime + TIMEFRAME_MS[BASE_TIMEFRAME],
        candleCount,
      },
      strategy: strategyConfig &&
          typeof strategyConfig.id === "string" &&
          typeof strategyConfig.version === "string"
        ? { id: strategyConfig.id, version: strategyConfig.version }
        : null,
      indicators,
      config,
      engineVersion: backtest.engineVersion,
      persistenceSchemaVersion: Number(backtest.schemaVersion),
    };

    const readCandle = db.query(`
      SELECT candle_index AS "index", time, open, high, low, close, volume
      FROM candles
      WHERE backtest_id = ? AND timeframe = ? AND candle_index = ?
    `);
    const readLatestClosedCandle = db.query(`
      SELECT candle_index AS "index", time, open, high, low, close, volume
      FROM candles
      WHERE backtest_id = ? AND timeframe = ? AND time + ? <= ?
      ORDER BY time DESC, candle_index DESC
      LIMIT 1
    `);
    const readOutputs = db.query(`
      SELECT output.indicator_id, output.outputs_json
      FROM indicator_outputs AS output
      JOIN indicators AS indicator
        ON indicator.backtest_id = output.backtest_id
        AND indicator.timeframe = output.timeframe
        AND indicator.indicator_id = output.indicator_id
      WHERE output.backtest_id = ? AND output.timeframe = ? AND output.candle_index = ?
      ORDER BY output.indicator_id
    `);
    const readDecisions = db.query(`
      SELECT timeframe, strategy_id AS strategyId,
        strategy_version AS strategyVersion, decision_json AS decisionJson
      FROM decisions
      WHERE backtest_id = ? AND candle_index = ?
    `);

    let cursor = -1;
    let closed = false;

    function assertOpen(): void {
      if (closed) throw new Error("Replay is closed.");
    }

    function frameAt(index: number): ReplayFrame | null {
      const candle = readCandle.get(backtestId, BASE_TIMEFRAME, index) as Candle | null;
      if (!candle) return null;

      const cutoff = candle.time + TIMEFRAME_MS[BASE_TIMEFRAME];
      const outputs = Object.fromEntries(
        TIMEFRAMES.map((timeframe) => {
          const closedCandle = readLatestClosedCandle.get(
            backtestId,
            timeframe,
            TIMEFRAME_MS[timeframe],
            cutoff,
          ) as Candle | null;
          if (!closedCandle) return [timeframe, null];

          const rows = readOutputs.all(
            backtestId,
            timeframe,
            closedCandle.index,
          ) as OutputRow[];
          return [
            timeframe,
            Object.fromEntries(
              rows.map((row) => [
                row.indicator_id,
                JSON.parse(row.outputs_json) as unknown,
              ]),
            ),
          ];
        }),
      ) as Record<Timeframe, Record<string, unknown> | null>;

      const decisions = (readDecisions.all(backtestId, index) as Array<{
        timeframe: Timeframe;
        strategyId: string;
        strategyVersion: string;
        decisionJson: string;
      }>).map((row): PersistedDecision => ({
        index,
        timeframe: row.timeframe,
        strategyId: row.strategyId,
        strategyVersion: row.strategyVersion,
        value: JSON.parse(row.decisionJson) as PersistedDecision["value"],
      })).sort((left, right) =>
        TIMEFRAMES.indexOf(left.timeframe) - TIMEFRAMES.indexOf(right.timeframe) ||
        left.strategyId.localeCompare(right.strategyId) ||
        left.strategyVersion.localeCompare(right.strategyVersion)
      );

      return {
        index: candle.index,
        time: candle.time,
        candle,
        outputs,
        decisions,
        // This engine records signals only; it has no order or portfolio simulator.
        state: {
          orders: [],
          executions: [],
          balance: null,
          positions: [],
          equity: null,
          costs: null,
        },
      };
    }

    return {
      metadata,
      next(): ReplayFrame | null {
        assertOpen();
        const nextIndex = cursor + 1;
        if (nextIndex >= candleCount) return null;
        const frame = frameAt(nextIndex);
        if (frame) cursor = nextIndex;
        return frame;
      },
      prev(): ReplayFrame | null {
        assertOpen();
        if (cursor <= 0) return null;
        cursor -= 1;
        return frameAt(cursor);
      },
      close(): void {
        if (closed) return;
        closed = true;
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
