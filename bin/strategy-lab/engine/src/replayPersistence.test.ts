import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openReplay } from "../../../shared/replay-db/index.ts";
import type { ReplayFrame } from "../../replay/types.ts";
import {
  DEFAULT_REPLAY_BATCH_BYTES,
  listReplayBacktests,
  persistReplayFile,
  replayFilePath,
  resolveReplayBatchBytes,
  resolveReplayDirectory,
} from "./replayPersistence.ts";
import type { BacktestResult, Candle } from "./types.ts";

const directories: string[] = [];

function candle(index: number, time: number): Candle {
  return {
    index,
    time,
    open: 100 + index,
    high: 102 + index,
    low: 99 + index,
    close: 101 + index,
    volume: 10 + index,
  };
}

function result(): BacktestResult {
  return {
    id: "a".repeat(64),
    createdAt: "2027-01-01T00:00:00.000Z",
    datasetPath: "/data/fixture.parquet",
    datasetHash: "b".repeat(64),
    config: {
      dataset: "fixture",
      strategy: { id: "strategy-id", version: "1" },
    },
    candles: {
      "1m": [candle(0, 0), candle(1, 29 * 60_000)],
      "30m": [candle(0, 0)],
    },
    indicators: [{
      id: "rsi",
      version: "1.0.0",
      timeframe: "30m",
      parameters: { period: 14 },
      schemaVersion: 1,
      outputs: { rsi: { kind: "series", values: [55] } },
      visual: {},
    }],
    decisions: [
      {
        index: 1,
        timeframe: "30m",
        strategyId: "strategy-id",
        strategyVersion: "1",
        value: { action: "HOLD" },
      },
      {
        index: 1,
        timeframe: "1m",
        strategyId: "strategy-id",
        strategyVersion: "1",
        value: { action: "BUY" },
      },
    ],
  };
}

async function fixture(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "replay-persistence-"));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true }),
  ));
});

describe("file-only replay persistence", () => {
  test("writes one frame per base candle in byte-bounded batches", async () => {
    const directory = await fixture();
    const backtest = result();
    const path = replayFilePath(directory, backtest.id);
    const written = await persistReplayFile(backtest, path, { replayBatchBytes: 1 });
    expect(written.frameCount).toBe(2);
    expect(written.indexCount).toBe(1);

    const replay = await openReplay<ReplayFrame>(path);
    try {
      expect(replay.length).toBe(2);
      expect(replay.metadata).toMatchObject({
        backtestId: backtest.id,
        dataset: "fixture",
        range: { startTime: 0, endTime: 30 * 60_000, candleCount: 2 },
        strategy: { id: "strategy-id", version: "1" },
      });
      expect((await replay.next())?.outputs["30m"]).toBeNull();
      const second = await replay.next();
      expect(second?.outputs["30m"]).toEqual({ rsi: { rsi: 55 } });
      expect(second?.decisions.map(({ timeframe }) => timeframe)).toEqual(["1m", "30m"]);
      expect(await replay.next()).toBeNull();
    } finally {
      await replay.close();
    }

    const summaries = await listReplayBacktests(directory);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      id: backtest.id,
      dataset: "fixture",
      candleCount: 2,
      indicatorCount: 1,
      decisionCount: 2,
    });
  });

  test("does not replace a complete replay if frame generation fails", async () => {
    const directory = await fixture();
    const backtest = result();
    const path = replayFilePath(directory, backtest.id);
    await persistReplayFile(backtest, path);
    const invalid = result();
    invalid.decisions.push({
      index: 2,
      timeframe: "1m",
      strategyId: "strategy-id",
      strategyVersion: "1",
      value: { action: "SELL" },
    });

    await expect(persistReplayFile(invalid, path)).rejects.toThrow("beyond the base candle range");
    const replay = await openReplay<ReplayFrame>(path);
    try {
      expect(replay.length).toBe(2);
    } finally {
      await replay.close();
    }
    expect(await readdir(join(path, ".."))).toEqual(["replay.bin"]);
  });

  test("resolves and validates replay batch settings and output paths", () => {
    expect(resolveReplayBatchBytes(undefined, undefined)).toBe(DEFAULT_REPLAY_BATCH_BYTES);
    expect(resolveReplayBatchBytes(128, "256")).toBe(128);
    expect(resolveReplayBatchBytes(undefined, "256")).toBe(256);
    expect(() => resolveReplayBatchBytes(0, "256")).toThrow(RangeError);
    expect(() => resolveReplayBatchBytes(undefined, "1.5")).toThrow(RangeError);
    expect(resolveReplayDirectory("/srv/replays")).toBe("/srv/replays");
    expect(replayFilePath("/srv/replays", result().id))
      .toBe(`/srv/replays/${result().id}/replay.bin`);
    expect(() => replayFilePath("/srv/replays", "../escape")).toThrow(TypeError);
  });
});
