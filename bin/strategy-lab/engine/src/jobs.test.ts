import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { claimJob, createJob, failJob, getJob, MAX_JOB_INPUT_BYTES } from "./jobs.ts";

const directories: string[] = [];

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "strategy-jobs-"));
  directories.push(root);
  return { root, database: join(root, "jobs.sqlite"), jobs: join(root, "private-jobs") };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("isolated backtest jobs", () => {
  test("stores bounded input privately and supports idempotent redelivery claims", async () => {
    const { database, jobs } = await fixture();
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const input = {
      version: 1 as const,
      dataset: "sample-market",
      indicators: {},
      contracts: [],
    };
    const job = await createJob(database, jobs, id, input);

    expect(job.status).toBe("queued");
    expect((await stat(jobs)).mode & 0o777).toBe(0o700);
    expect((await stat(join(jobs, `${id}.input.json`))).mode & 0o777).toBe(0o600);
    await expect(claimJob(database, id)).resolves.toEqual(input);
    await expect(claimJob(database, id)).resolves.toEqual(input);
    expect(getJob(database, id)?.status).toBe("running");
    await expect(readFile(join(jobs, `${id}.input.json`), "utf8")).resolves.toContain("sample-market");
  });

  test("rejects oversized job inputs and records bounded terminal errors", async () => {
    const { database, jobs } = await fixture();
    const id = "550e8400-e29b-41d4-a716-446655440001";
    await expect(createJob(database, jobs, id, {
      version: 1,
      dataset: "sample-market",
      indicators: {},
      strategy: {
        id: "b2f12410-ef8b-45c2-b648-796eb4da14a3",
        version: "1",
        source: "x".repeat(MAX_JOB_INPUT_BYTES),
      },
      contracts: [],
    })).rejects.toThrow("aggregate size limit");

    await createJob(database, jobs, id, {
      version: 1,
      dataset: "sample-market",
      indicators: {},
      contracts: [],
    });
    expect(failJob(database, id, "Worker failed.")?.status).toBe("failed");
    expect(getJob(database, id)?.error).toBe("Worker failed.");
    expect(await claimJob(database, id)).toBeNull();
  });
});
