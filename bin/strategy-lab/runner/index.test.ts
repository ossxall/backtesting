import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatasetUnavailableError, prepareDatasetPath, WorkerProgressParser } from "./index.ts";

describe("runner dataset catalog", () => {
  test("classifies a missing parquet dataset as permanently unavailable", async () => {
    const directory = await mkdtemp(join(tmpdir(), "strategy-runner-dataset-"));
    try {
      await expect(prepareDatasetPath(directory, "market-data")).rejects.toBeInstanceOf(
        DatasetUnavailableError,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("resolves an available parquet dataset", async () => {
    const directory = await mkdtemp(join(tmpdir(), "strategy-runner-dataset-"));
    try {
      const datasetPath = join(directory, "market-data.parquet");
      await writeFile(datasetPath, "fixture");
      await expect(prepareDatasetPath(directory, "market-data")).resolves.toBe(datasetPath);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("worker progress logging", () => {
  const spies: Array<{ mockRestore: () => void }> = [];

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  test("logs only allowlisted phase details, never arbitrary worker output", () => {
    const logs: string[] = [];
    spies.push(spyOn(console, "info").mockImplementation((message?: unknown) => {
      if (typeof message === "string") logs.push(message);
    }));

    const parser = new WorkerProgressParser("550e8400-e29b-41d4-a716-446655440000");
    parser.push(Buffer.from([
      JSON.stringify({
        event: "backtest_worker_phase",
        jobId: "550e8400-e29b-41d4-a716-446655440000",
        phase: "run_indicators",
        status: "completed",
        durationMs: 125,
        source: "DO_NOT_LOG_THIS",
      }),
      "strategy printed DO_NOT_LOG_THIS",
      JSON.stringify({
        event: "backtest_worker_phase",
        jobId: "another-job",
        phase: "run_strategy",
        status: "failed",
        errorType: "TypeError",
      }),
    ].join("\n") + "\n"));
    parser.finish();

    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!)).toMatchObject({
      service: "strategy-runner",
      event: "backtest_worker_phase",
      jobId: "550e8400-e29b-41d4-a716-446655440000",
      phase: "run_indicators",
      status: "completed",
      durationMs: 125,
    });
    expect(logs.join("\n")).not.toContain("DO_NOT_LOG_THIS");
    expect(logs.join("\n")).not.toContain("another-job");
  });

  test("records a validated worker failure category without its raw message", () => {
    const logs: string[] = [];
    spies.push(spyOn(console, "error").mockImplementation((message?: unknown) => {
      if (typeof message === "string") logs.push(message);
    }));

    const parser = new WorkerProgressParser("550e8400-e29b-41d4-a716-446655440000");
    parser.push(Buffer.from(`${JSON.stringify({
      event: "backtest_worker_failed",
      jobId: "550e8400-e29b-41d4-a716-446655440000",
      phase: "evaluate_strategy",
      errorType: "TypeError",
      message: "DO_NOT_LOG_THIS",
    })}\n`));
    parser.finish();

    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!)).toMatchObject({
      service: "strategy-runner",
      event: "backtest_worker_failed",
      phase: "evaluate_strategy",
      workerErrorType: "TypeError",
    });
    expect(logs.join("\n")).not.toContain("DO_NOT_LOG_THIS");
  });
});
