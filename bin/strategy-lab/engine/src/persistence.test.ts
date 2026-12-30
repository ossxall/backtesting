import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openReplay } from "../../replay/index.ts";
import { persistBacktest } from "./persistence.ts";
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
      config: {},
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
        schemaVersion: 1,
        outputs: { rsi: { kind: "series", values: [55] } },
        visual: { schemaVersion: 1, charts: [] },
      }],
      decisions: [{ index: 1, ruleId: "test-rule", value: { action: "hold" } }],
    };

    persistBacktest(sqliteFile, result);
    const replay = openReplay(sqliteFile, result.id);
    try {
      expect(replay.prev()).toBeNull();
      expect(replay.next()?.outputs["30m"]).toBeNull();
      const second = replay.next();
      expect(second?.outputs["30m"]).toEqual({ rsi: { rsi: 55 } });
      expect(second?.decision).toEqual({ "test-rule": { action: "hold" } });
      expect(replay.next()).toBeNull();
      expect(replay.prev()?.candle.index).toBe(0);
    } finally {
      replay.close();
    }
  });
});
