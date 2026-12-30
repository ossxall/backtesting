import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { persistBacktest } from "./persistence.ts";
import type { BacktestResult } from "./types.ts";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("reproducibility metadata persistence", () => {
  test("stores published contract and strategy source digests", async () => {
    const directory = await mkdtemp(join(tmpdir(), "strategy-metadata-"));
    directories.push(directory);
    const databasePath = join(directory, "backtests.sqlite");
    const result: BacktestResult = {
      id: "a".repeat(64),
      createdAt: "2026-01-01T00:00:00.000Z",
      datasetPath: "fixture.parquet",
      datasetHash: "b".repeat(64),
      strategyHash: "c".repeat(64),
      config: { dataset: "fixture" },
      candles: { "1m": [] },
      indicators: [{
        id: "indicator-uuid",
        version: "contract-v1",
        contractHash: "d".repeat(64),
        timeframe: "1m",
        parameters: {},
        schemaVersion: 1,
        outputs: { value: [] },
        visual: {},
      }],
      decisions: [],
    };

    persistBacktest(databasePath, result);
    const database = new Database(databasePath, { readonly: true });
    try {
      expect(database.query("SELECT strategy_hash AS hash FROM backtests").get()).toEqual({
        hash: "c".repeat(64),
      });
      expect(database.query("SELECT contract_hash AS hash FROM indicators").get()).toEqual({
        hash: "d".repeat(64),
      });
    } finally {
      database.close();
    }
  });
});
