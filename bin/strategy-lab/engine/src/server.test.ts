import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createApiServer, discoverDatasets } from "../server.ts";
import { openReplay } from "../../../shared/replay-db/index.ts";
import { persistReplayFile, replayFilePath } from "./replayPersistence.ts";
import { sha256 } from "./canonical.ts";
import type { HttpFetch } from "./backtestRequest.ts";
import { TIMEFRAMES, type BacktestResult } from "./types.ts";

const temporaryDirectories: string[] = [];

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), "strategy-lab-datasets-"));
  temporaryDirectories.push(root);
  const datasetDir = join(root, "dataset");
  await mkdir(datasetDir);
  return { root, datasetDir };
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

describe("discoverDatasets", () => {
  test("lists parquet files and reads matching metadata sidecars", async () => {
    const { datasetDir } = await createFixture();
    await writeFile(join(datasetDir, "z-dataset.parquet"), "");
    await writeFile(join(datasetDir, "a-dataset.PARQUET"), "");
    await writeFile(join(datasetDir, "ignore.csv"), "");
    await mkdir(join(datasetDir, "folder.parquet"));
    await writeFile(
      join(datasetDir, "a-dataset.json"),
      JSON.stringify({
        name: "a-dataset",
        symbol: "TESTUSDT",
        granularity: "1m",
        source: "Test Exchange",
      }),
    );
    await writeFile(
      join(datasetDir, "orphan.json"),
      JSON.stringify({
        name: "orphan",
        symbol: "ORPHANUSDT",
        granularity: "1m",
        source: "Test Exchange",
      }),
    );

    await expect(discoverDatasets(datasetDir)).resolves.toEqual({
      datasets: ["a-dataset", "z-dataset"],
      metadata: {
        "a-dataset": {
          name: "a-dataset",
          symbol: "TESTUSDT",
          granularity: "1m",
          source: "Test Exchange",
        },
      },
    });
  });

  test("returns empty data when the dataset directory does not exist", async () => {
    const { root } = await createFixture();
    await rm(join(root, "dataset"), { recursive: true });

    await expect(discoverDatasets(join(root, "dataset"))).resolves.toEqual({
      datasets: [],
      metadata: {},
    });
  });

  test("serves the dataset catalog over the local API", async () => {
    const { datasetDir } = await createFixture();
    await writeFile(join(datasetDir, "market-data.parquet"), "");
    await writeFile(
      join(datasetDir, "market-data.json"),
      JSON.stringify({
        name: "market-data",
        symbol: "BTCUSDT",
        granularity: "1m",
        source: "Test Exchange",
      }),
    );
    const server = createApiServer({ port: 0, internalPort: 0, datasetDir });

    try {
      const response = await fetch(
        `http://127.0.0.1:${server.port}/api/strategy-lab/engine/datasets`,
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        datasets: ["market-data"],
        metadata: {
          "market-data": {
            name: "market-data",
            symbol: "BTCUSDT",
            granularity: "1m",
            source: "Test Exchange",
          },
        },
      });

      const oldRouteResponse = await fetch(`http://127.0.0.1:${server.port}/api/datasets`);
      expect(oldRouteResponse.status).toBe(404);
    } finally {
      server.stop(true);
    }
  });

  test("rejects malformed metadata sidecars", async () => {
    const { datasetDir } = await createFixture();
    await writeFile(join(datasetDir, "market-data.parquet"), "");
    await writeFile(
      join(datasetDir, "market-data.json"),
      JSON.stringify({
        name: "market-data",
        symbol: "",
        granularity: "1m",
        source: "Test Exchange",
      }),
    );

    await expect(discoverDatasets(datasetDir)).rejects.toThrow("Invalid dataset metadata");
  });

  test("accepts a safe backtest request without editing the shared config file", async () => {
    const { datasetDir } = await createFixture();
    await writeFile(join(datasetDir, "market-data.parquet"), "");
    let receivedPath = "";
    let receivedConfig: unknown;
    const result = {
      id: "a".repeat(64),
      createdAt: "2026-01-01T00:00:00.000Z",
      datasetPath: "",
      datasetHash: "b".repeat(64),
      config: {},
      candles: Object.fromEntries(TIMEFRAMES.map((timeframe) => [timeframe, []])),
      indicators: [],
      decisions: [],
    } as unknown as BacktestResult;
    const server = createApiServer({
      port: 0,
      internalPort: 0,
      datasetDir,
      runBacktest: async ({ datasetPath, config }) => {
        receivedPath = datasetPath;
        receivedConfig = config;
        return result;
      },
    });

    try {
      const response = await fetch(
        `http://127.0.0.1:${server.port}/api/strategy-lab/engine/backtests`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ dataset: "market-data", timeframes: ["1m"], indicators: { "1m": [] } }),
        },
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        id: "a".repeat(64),
        decisions: 0,
      });
      expect(receivedPath).toBe(join(datasetDir, "market-data.parquet"));
      expect(receivedConfig).toEqual({
        dataset: "market-data",
        indicators: { "1m": [] },
      });
    } finally {
      server.stop(true);
    }
  });

  test("lists persisted backtests without exposing their full configuration", async () => {
    const { root, datasetDir } = await createFixture();
    const replayDirectory = join(root, "replays");
    const backtest: BacktestResult = {
      id: "c".repeat(64),
      createdAt: "2026-03-01T12:30:00.000Z",
      datasetPath: "/private/datasets/market-data.parquet",
      datasetHash: "d".repeat(64),
      config: { dataset: "market-data" },
      candles: Object.fromEntries(TIMEFRAMES.map((timeframe) => [timeframe, []])),
      indicators: [],
      decisions: [],
    };
    await persistReplayFile(
      backtest,
      replayFilePath(replayDirectory, backtest.id),
    );
    const server = createApiServer({
      port: 0,
      internalPort: 0,
      datasetDir,
      replayDirectory,
    });

    try {
      const response = await fetch(
        `http://127.0.0.1:${server.port}/api/strategy-lab/engine/backtests`,
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        backtests: [{
          id: "c".repeat(64),
          createdAt: expect.any(String),
          dataset: "market-data",
          status: "complete",
          candleCount: 0,
          indicatorCount: 0,
          decisionCount: 0,
        }],
      });
    } finally {
      server.stop(true);
    }
  });

  test("validates the dataset and refuses to execute submitted strategy source", async () => {
    const { datasetDir } = await createFixture();
    await writeFile(join(datasetDir, "market-data.parquet"), "");
    let executions = 0;
    const server = createApiServer({
      port: 0,
      internalPort: 0,
      datasetDir,
      runnerHealthUrl: "http://runner.test/health",
      fetch: async () => Response.json({ ready: false }),
      runBacktest: async () => {
        executions += 1;
        throw new Error("must not execute");
      },
    });

    try {
      const base = `http://127.0.0.1:${server.port}/api/strategy-lab/engine/backtests`;
      const unknownDataset = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dataset: "other", timeframes: ["1m"], indicators: { "1m": [] } }),
      });
      expect(unknownDataset.status).toBe(422);

      const strategyRequest = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          dataset: "market-data",
          timeframes: ["1m"],
          indicators: { "1m": [] },
          strategy: {
            id: "b2f12410-ef8b-45c2-b648-796eb4da14a3",
            version: "1",
            source: "const onTimeframeClose = { '1m': () => undefined };",
          },
        }),
      });
      expect(strategyRequest.status).toBe(503);
      await expect(strategyRequest.json()).resolves.toMatchObject({
        error: expect.stringContaining("runner"),
      });
      expect(executions).toBe(0);
    } finally {
      server.stop(true);
    }
  });

  test("verifies and deduplicates selected indicator UUIDs before refusing unsafe execution", async () => {
    const { datasetDir } = await createFixture();
    await writeFile(join(datasetDir, "market-data.parquet"), "");
    const id = "a2f12410-ef8b-45c2-b648-796eb4da14a3";
    const contractTs = "export function run() { return {}; }";
    let lookups = 0;
    const server = createApiServer({
      port: 0,
      internalPort: 0,
      datasetDir,
      indicatorsServiceUrl: "http://indicators.test",
      runnerHealthUrl: "http://runner.test/health",
      fetch: (async (input) => {
        if (String(input) === "http://runner.test/health") {
          return Response.json({ ready: false });
        }
        lookups += 1;
        return Response.json({
          id,
          codeId: "RSI_v1",
          contractTs,
          sha256: sha256(contractTs),
          contractSchemaVersion: 1,
        });
      }) as HttpFetch,
      runBacktest: async () => {
        throw new Error("must not execute");
      },
    });

    try {
      const response = await fetch(
        `http://127.0.0.1:${server.port}/api/strategy-lab/engine/backtests`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            dataset: "market-data",
            timeframes: ["30m", "1h"],
            indicators: { "30m": [id], "1h": [id] },
          }),
        },
      );
      expect(response.status).toBe(503);
      expect(lookups).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("strategy validation rejects indicator codeIds that are unavailable in the handler timeframe", async () => {
    const { datasetDir } = await createFixture();
    await writeFile(join(datasetDir, "market-data.parquet"), "");
    const id = "a2f12410-ef8b-45c2-b648-796eb4da14a3";
    const contractTs = "export function run() { return {}; }";
    let runnerChecks = 0;
    const server = createApiServer({
      port: 0,
      internalPort: 0,
      datasetDir,
      indicatorsServiceUrl: "http://indicators.test",
      runnerHealthUrl: "http://runner.test/health",
      fetch: (async (input) => {
        const url = new URL(String(input));
        if (url.hostname === "runner.test") {
          runnerChecks += 1;
          return Response.json({ ready: false });
        }
        return Response.json({
          id,
          codeId: "RSI_v1",
          contractTs,
          sha256: sha256(contractTs),
          contractSchemaVersion: 1,
        });
      }) as HttpFetch,
      publishJob: async () => { throw new Error("An unavailable runner must not be queued."); },
    });

    try {
      const response = await fetch(
        `http://127.0.0.1:${server.port}/api/strategy-lab/engine/backtests`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            dataset: "market-data",
            timeframes: ["30m", "1h"],
            indicators: { "30m": [id], "1h": [] },
            strategy: {
              id: "b2f12410-ef8b-45c2-b648-796eb4da14a3",
              version: "1",
              source: "const onTimeframeClose = { '1h': ({ indicators }) => indicators.get('RSI_v1') };",
            },
          }),
        },
      );
      expect(response.status).toBe(422);
      await expect(response.json()).resolves.toMatchObject({
        valid: false,
        diagnostics: expect.arrayContaining([
          expect.objectContaining({ code: "TS2345" }),
        ]),
      });
      expect(runnerChecks).toBe(0);
    } finally {
      server.stop(true);
    }
  });

  test("serves static validation without a dataset and never executes the strategy source", async () => {
    const { datasetDir } = await createFixture();
    const server = createApiServer({ port: 0, internalPort: 0, datasetDir });
    const marker = "__strategyValidationSourceExecuted";
    (globalThis as Record<string, unknown>)[marker] = false;
    try {
      const source = `const onTimeframeClose = {
  "1m": () => { throw new Error("handler should not run"); },
};
`;
      const response = await fetch(
        `http://127.0.0.1:${server.port}/api/strategy-lab/engine/strategies/validate`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            timeframes: ["1m"],
            indicators: { "1m": [] },
            strategy: { source },
          }),
        },
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ valid: true, diagnostics: [] });
      expect((globalThis as Record<string, unknown>)[marker]).toBe(false);
    } finally {
      delete (globalThis as Record<string, unknown>)[marker];
      server.stop(true);
    }
  });

  test("returns structured diagnostics for invalid source and caps error details", async () => {
    const { datasetDir } = await createFixture();
    const server = createApiServer({ port: 0, internalPort: 0, datasetDir });
    const source = `const onTimeframeClose = { "4h": ({ candle }) => candle.close() };`;
    try {
      const response = await fetch(
        `http://127.0.0.1:${server.port}/api/strategy-lab/engine/strategies/validate`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            timeframes: ["1m"],
            indicators: { "1m": [] },
            strategy: { source },
          }),
        },
      );
      expect(response.status).toBe(200);
      const payload = await response.json() as {
        valid: boolean;
        diagnostics: Array<{ code: string; start: number; end: number }>;
      };
      expect(payload.valid).toBe(false);
      expect(payload.diagnostics).toContainEqual(expect.objectContaining({
        code: "STRATEGY_HANDLER_TIMEFRAME_NOT_DECLARED",
        start: source.indexOf('"4h"'),
        end: source.indexOf('"4h"') + 4,
      }));
      expect(payload.diagnostics.every((diagnostic) =>
        diagnostic.start >= 0 && diagnostic.end <= source.length
      )).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("reports validation service failures as unavailable without leaking source", async () => {
    const { datasetDir } = await createFixture();
    const id = "a2f12410-ef8b-45c2-b648-796eb4da14a3";
    const server = createApiServer({
      port: 0,
      internalPort: 0,
      datasetDir,
      indicatorsServiceUrl: "http://indicators.test",
      fetch: async () => { throw new Error("private upstream details"); },
    });
    const source = "private strategy source";
    try {
      const response = await fetch(
        `http://127.0.0.1:${server.port}/api/strategy-lab/engine/strategies/validate`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            timeframes: ["1m"],
            indicators: { "1m": [id] },
            strategy: { source },
          }),
        },
      );
      expect(response.status).toBe(503);
      const payload = await response.json() as Record<string, unknown>;
      expect(payload).toEqual({
        code: "VALIDATION_UNAVAILABLE",
        message: "Strategy validation is unavailable.",
      });
      expect(JSON.stringify(payload)).not.toContain(source);
      expect(JSON.stringify(payload)).not.toContain("private upstream");
    } finally {
      server.stop(true);
    }
  });

  test("rejects invalid strategies before checking the runner or queueing a job", async () => {
    const { datasetDir } = await createFixture();
    await writeFile(join(datasetDir, "market-data.parquet"), "");
    let runnerChecks = 0;
    let published = false;
    const server = createApiServer({
      port: 0,
      internalPort: 0,
      datasetDir,
      runnerHealthUrl: "http://runner.test/health",
      fetch: async () => {
        runnerChecks += 1;
        return Response.json({ ready: true });
      },
      publishJob: async () => { published = true; },
    });
    try {
      const response = await fetch(
        `http://127.0.0.1:${server.port}/api/strategy-lab/engine/backtests`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            dataset: "market-data",
            timeframes: ["1m"],
            indicators: { "1m": [] },
            strategy: {
              id: "b2f12410-ef8b-45c2-b648-796eb4da14a3",
              version: "1",
              source: `const onTimeframeClose = { "1m": () => 1 };`,
            },
          }),
        },
      );
      expect(response.status).toBe(422);
      await expect(response.json()).resolves.toMatchObject({
        valid: false,
        diagnostics: expect.arrayContaining([
          expect.objectContaining({ severity: "error" }),
        ]),
      });
      expect(runnerChecks).toBe(0);
      expect(published).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  test("does not check the runner or queue a job when published contracts cannot be resolved", async () => {
    const { datasetDir } = await createFixture();
    await writeFile(join(datasetDir, "market-data.parquet"), "");
    const id = "a2f12410-ef8b-45c2-b648-796eb4da14a3";
    const requestedUrls: string[] = [];
    let published = false;
    const server = createApiServer({
      port: 0,
      internalPort: 0,
      datasetDir,
      indicatorsServiceUrl: "http://indicators.test",
      runnerHealthUrl: "http://runner.test/health",
      fetch: async (input) => {
        requestedUrls.push(String(input));
        throw new Error("private upstream details");
      },
      publishJob: async () => { published = true; },
    });
    try {
      const response = await fetch(
        `http://127.0.0.1:${server.port}/api/strategy-lab/engine/backtests`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            dataset: "market-data",
            timeframes: ["1m"],
            indicators: { "1m": [id] },
            strategy: {
              id: "b2f12410-ef8b-45c2-b648-796eb4da14a3",
              version: "1",
              source: `const onTimeframeClose = { "1m": () => undefined };`,
            },
          }),
        },
      );
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({
        code: "VALIDATION_UNAVAILABLE",
        message: "Strategy validation is unavailable.",
      });
      expect(requestedUrls).toEqual([
        "http://indicators.test/api/indicator-lab/indicators/get-indicator/a2f12410-ef8b-45c2-b648-796eb4da14a3",
      ]);
      expect(published).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  test("queues jobs and accepts runner calls only on the private listener", async () => {
    const { root, datasetDir } = await createFixture();
    await writeFile(join(datasetDir, "market-data.parquet"), "");
    const replayDirectory = join(root, "replays");
    const published: string[] = [];
    const infoLogs: string[] = [];
    const errorLogs: string[] = [];
    const infoSpy = spyOn(console, "info").mockImplementation((message?: unknown) => {
      if (typeof message === "string") infoLogs.push(message);
    });
    const errorSpy = spyOn(console, "error").mockImplementation((message?: unknown) => {
      if (typeof message === "string") errorLogs.push(message);
    });
    const server = createApiServer({
      port: 0,
      datasetDir,
      replayDirectory,
      jobsDirectory: join(root, "jobs"),
      internalPort: 0,
      runnerHealthUrl: "http://runner.test/health",
      fetch: async () => Response.json({ ready: true }),
      loadCandles: async () =>
        Object.fromEntries(TIMEFRAMES.map((timeframe) => [timeframe, []])) as Record<
          (typeof TIMEFRAMES)[number],
          []
        >,
      publishJob: async (jobId) => { published.push(jobId); },
    });

    try {
      const base = `http://127.0.0.1:${server.port}/api/strategy-lab/engine/backtests`;
      const response = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          dataset: "market-data",
          timeframes: ["1m"],
          indicators: { "1m": [] },
          strategy: {
            id: "b2f12410-ef8b-45c2-b648-796eb4da14a3",
            version: "1",
            source: "const onTimeframeClose = { '1m': () => undefined };",
          },
        }),
      });
      expect(response.status).toBe(202);
      const queued = await response.json() as { jobId: string; statusUrl: string };
      expect(published).toEqual([queued.jobId]);

      const publicInternalRoute = await fetch(
        `http://127.0.0.1:${server.port}/api/strategy-lab/engine/internal/jobs/${queued.jobId}/claim`,
        { method: "POST" },
      );
      expect(publicInternalRoute.status).toBe(404);

      const internalBase = `http://127.0.0.1:${server.internalServer!.port}/internal/jobs/${queued.jobId}`;
      const claim = await fetch(`${internalBase}/claim`, {
        method: "POST",
      });
      expect(claim.status).toBe(200);
      await expect(claim.json()).resolves.toMatchObject({
        input: {
          dataset: "market-data",
          strategy: {
            id: "b2f12410-ef8b-45c2-b648-796eb4da14a3",
            version: "1",
            source: expect.any(String),
          },
        },
      });

      const malformedGzip = await fetch(`${internalBase}/result`, {
        method: "POST",
        headers: {
          "content-type": "application/gzip",
        },
        body: new Uint8Array([1, 2, 3]),
      });
      expect(malformedGzip.status).toBe(422);

      const artifact = {
        id: "c".repeat(64),
        createdAt: "2026-03-01T12:30:00.000Z",
        datasetHash: sha256(""),
        strategyHash: sha256("const onTimeframeClose = { '1m': () => undefined };"),
        config: {
          dataset: "market-data",
          indicators: { "1m": [] },
          strategy: {
            id: "b2f12410-ef8b-45c2-b648-796eb4da14a3",
            version: "1",
          },
        },
        indicators: [],
        decisions: [],
      };
      const resultResponse = await fetch(`${internalBase}/result`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify(artifact),
      });
      expect(resultResponse.status).toBe(200);
      const binaryReplay = await openReplay(
        join(root, "replays", "c".repeat(64), "replay.bin"),
      );
      try {
        expect(binaryReplay.length).toBe(0);
        expect(binaryReplay.metadata).toMatchObject({
          backtestId: "c".repeat(64),
          dataset: "market-data",
        });
      } finally {
        await binaryReplay.close();
      }
      const loggedEvents = infoLogs.map((entry) => JSON.parse(entry) as Record<string, unknown>);
      expect(loggedEvents).toContainEqual(expect.objectContaining({
        service: "strategy-engine",
        event: "backtest_job_queued",
        jobId: queued.jobId,
        strategyEnabled: true,
      }));
      expect(loggedEvents).toContainEqual(expect.objectContaining({
        event: "backtest_job_claimed",
        jobId: queued.jobId,
      }));
      expect(loggedEvents).toContainEqual(expect.objectContaining({
        event: "backtest_job_result_accepted",
        jobId: queued.jobId,
      }));
      expect(infoLogs.join("\n")).not.toContain("const onTimeframeClose");
      expect(errorLogs.map((entry) => JSON.parse(entry))).toContainEqual(expect.objectContaining({
        event: "backtest_job_internal_request_failed",
        jobId: queued.jobId,
        action: "result",
        httpStatus: 422,
        errorType: "TypeError",
      }));
      const status = await fetch(`${base}/${queued.jobId}`);
      expect(status.status).toBe(200);
      await expect(status.json()).resolves.toMatchObject({
        job: { status: "completed", result: { id: "c".repeat(64) } },
      });
    } finally {
      server.stop(true);
      infoSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  test("rejects unsupported timeframe and non-JSON requests", async () => {
    const { datasetDir } = await createFixture();
    const server = createApiServer({ port: 0, internalPort: 0, datasetDir });
    try {
      const url = `http://127.0.0.1:${server.port}/api/strategy-lab/engine/backtests`;
      const invalidTimeframe = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          dataset: "market",
          timeframes: ["2w"],
          indicators: { "2w": [] },
        }),
      });
      expect(invalidTimeframe.status).toBe(400);

      const invalidType = await fetch(url, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "{}",
      });
      expect(invalidType.status).toBe(415);
    } finally {
      server.stop(true);
    }
  });
});
