import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openReplay } from "../../replay/index.ts";
import { openDatabase, persistBacktest } from "./persistence.ts";
import type { BacktestResult, Candle } from "./types.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function candle(index: number, time: number): Candle {
  return { index, time, open: 1, high: 2, low: 0.5, close: 1.5, volume: 3 };
}

describe("SQLite persistence and replay", () => {
  test("stores a complete result and replays only outputs closed by the candle", () => {
    const directory = mkdtempSync("/tmp/opencode/engine-replay-");
    temporaryDirectories.push(directory);
    const sqliteFile = join(directory, "backtests.sqlite");
    const result: BacktestResult = {
      id: "test-backtest",
      createdAt: "2026-01-01T00:00:00.000Z",
      datasetPath: "fixture.parquet",
      datasetHash: "dataset-hash",
      config: {
        dataset: "fixture",
        strategy: { id: "strategy-uuid", version: "2" },
      },
      candles: {
        "1m": [candle(0, 0), candle(1, 29 * 60_000)],
        "30m": [candle(0, 0)],
        "1h": [],
      },
      indicators: [{
        id: "rsi",
        version: "1.0.0",
        timeframe: "30m",
        parameters: { period: 14 },
        schemaVersion: 2,
        outputSchema: {
          rsi: {
            kind: "series",
            valueType: "number",
            nullable: false,
          },
        },
        outputs: { rsi: { kind: "series", values: [55] } },
        visual: { schemaVersion: 1, charts: [] },
      }],
      decisions: [
        {
          index: 1,
          timeframe: "30m",
          strategyId: "strategy-uuid",
          strategyVersion: "2",
          value: { action: "HOLD" },
        },
        {
          index: 1,
          timeframe: "1m",
          strategyId: "strategy-uuid",
          strategyVersion: "2",
          value: { action: "BUY" },
        },
      ],
    };

    persistBacktest(sqliteFile, result);
    const replay = openReplay(sqliteFile, result.id);
    try {
      expect(replay.prev()).toBeNull();
      expect(replay.metadata).toMatchObject({
        dataset: "fixture",
        datasetPath: "fixture.parquet",
        datasetHash: "dataset-hash",
        granularity: "1m",
        range: { startTime: 0, endTime: 30 * 60_000, candleCount: 2 },
        strategy: { id: "strategy-uuid", version: "2" },
        indicators: [{
          id: "rsi",
          timeframe: "30m",
          version: "1.0.0",
          schemaVersion: 2,
          outputSchema: {
            rsi: {
              kind: "series",
              valueType: "number",
              nullable: false,
            },
          },
        }],
      });
      const first = replay.next();
      expect(first?.index).toBe(0);
      expect(first?.decisions).toEqual([]);
      expect(first?.outputs["30m"]).toBeNull();
      expect(first?.state).toEqual({
        orders: [],
        executions: [],
        balance: null,
        positions: [],
        equity: null,
        costs: null,
      });
      const second = replay.next();
      expect(second?.outputs["30m"]).toEqual({ rsi: { rsi: 55 } });
      expect(second?.decisions).toEqual([
        {
          index: 1,
          timeframe: "1m",
          strategyId: "strategy-uuid",
          strategyVersion: "2",
          value: { action: "BUY" },
        },
        {
          index: 1,
          timeframe: "30m",
          strategyId: "strategy-uuid",
          strategyVersion: "2",
          value: { action: "HOLD" },
        },
      ]);
      expect(replay.next()).toBeNull();
      expect(replay.prev()?.candle.index).toBe(0);
    } finally {
      replay.close();
    }
  });

  test("migrates legacy decisions while preserving their value", () => {
    const directory = mkdtempSync("/tmp/opencode/engine-replay-migration-");
    temporaryDirectories.push(directory);
    const sqliteFile = join(directory, "backtests.sqlite");
    const legacy = new Database(sqliteFile);
    legacy.exec(`
      CREATE TABLE backtests (
        id TEXT PRIMARY KEY, created_at TEXT NOT NULL, dataset_path TEXT NOT NULL,
        dataset_hash TEXT NOT NULL, config_json TEXT NOT NULL,
        engine_version TEXT NOT NULL, schema_version INTEGER NOT NULL,
        status TEXT NOT NULL
      );
      INSERT INTO backtests VALUES (
        'legacy-backtest', '2026-01-01T00:00:00.000Z', 'old.parquet',
        'old-hash', '{}', '1.0.0', 1, 'complete'
      );
      CREATE TABLE candles (
        backtest_id TEXT NOT NULL REFERENCES backtests(id) ON DELETE CASCADE,
        timeframe TEXT NOT NULL,
        candle_index INTEGER NOT NULL,
        time INTEGER NOT NULL,
        open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL,
        close REAL NOT NULL, volume REAL NOT NULL,
        PRIMARY KEY (backtest_id, timeframe, candle_index)
      );
      INSERT INTO candles VALUES (
        'legacy-backtest', '1m', 3, 180000, 1, 2, 0.5, 1.5, 3
      );
      CREATE TABLE decisions (
        backtest_id TEXT NOT NULL REFERENCES backtests(id) ON DELETE CASCADE,
        timeframe TEXT NOT NULL DEFAULT '1m' CHECK (timeframe = '1m'),
        candle_index INTEGER NOT NULL,
        rule_id TEXT NOT NULL,
        decision_json TEXT NOT NULL,
        PRIMARY KEY (backtest_id, candle_index, rule_id)
      );
      INSERT INTO decisions VALUES (
        'legacy-backtest', '1m', 3, 'legacy-rule', '{"signal":"old"}'
      );
    `);
    legacy.close();

    openDatabase(sqliteFile).close();
    const migrated = new Database(sqliteFile, { readonly: true });
    try {
      expect(migrated.query(`
        SELECT timeframe, candle_index AS candleIndex, strategy_id AS strategyId,
          strategy_version AS strategyVersion, decision_json AS decisionJson
        FROM decisions
      `).get()).toEqual({
        timeframe: "1m",
        candleIndex: 3,
        strategyId: "legacy-rule",
        strategyVersion: "legacy",
        decisionJson: '{"signal":"old"}',
      });
    } finally {
      migrated.close();
    }
  });
});
