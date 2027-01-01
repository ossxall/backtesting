import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claimJob,
  completeJob,
  countActiveJobs,
  createJob,
  expireStaleJobs,
  failJob,
  getJob,
  MAX_JOB_INPUT_BYTES,
  readJobInput,
} from "./jobs.ts";

const directories: string[] = [];

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "strategy-jobs-"));
  directories.push(root);
  const jobs = join(root, "private-jobs");
  await mkdir(jobs, { mode: 0o700 });
  return { root, jobs };
}

function jobInput(source?: string) {
  return {
    version: 1 as const,
    dataset: "sample-market",
    indicators: {},
    ...(source ? {
      strategy: {
        id: "b2f12410-ef8b-45c2-b648-796eb4da14a3",
        version: "1",
        source,
      },
    } : {}),
    contracts: [],
  };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true }),
  ));
});

describe("file-backed isolated backtest jobs", () => {
  test("stores bounded input and atomically tracks job state without a database", async () => {
    const { jobs } = await fixture();
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const input = jobInput();
    const job = await createJob(jobs, id, input);

    expect(job.status).toBe("queued");
    expect((await stat(jobs)).mode & 0o777).toBe(0o700);
    expect((await stat(join(jobs, `${id}.input.json`))).mode & 0o777).toBe(0o600);
    expect((await getJob(jobs, id))?.status).toBe("queued");
    expect(await readJobInput(jobs, id)).toEqual(input);
    expect(await countActiveJobs(jobs)).toBe(1);
    expect((await readdir(jobs)).some((name) => name.endsWith(".sqlite"))).toBe(false);
  });

  test("claim is idempotent and completes with only a compact summary", async () => {
    const { jobs } = await fixture();
    const id = "550e8400-e29b-41d4-a716-446655440001";
    const input = jobInput();
    await createJob(jobs, id, input);

    const claims = await Promise.all([claimJob(jobs, id), claimJob(jobs, id)]);
    expect(claims).toEqual([input, input]);
    expect((await getJob(jobs, id))?.status).toBe("running");
    expect(await countActiveJobs(jobs)).toBe(1);

    const result = {
      id: "a".repeat(64),
      candles: { "1m": 10 },
      indicators: [],
      decisions: 2,
    };
    const completed = await completeJob(jobs, id, result);
    expect(completed).toMatchObject({ status: "completed", result });
    expect(await countActiveJobs(jobs)).toBe(0);
    expect(await claimJob(jobs, id)).toBeNull();
  });

  test("rejects oversized inputs without leaving job state", async () => {
    const { jobs } = await fixture();
    const id = "550e8400-e29b-41d4-a716-446655440002";
    await expect(createJob(jobs, id, jobInput("x".repeat(MAX_JOB_INPUT_BYTES))))
      .rejects.toThrow("aggregate size limit");
    expect(await readdir(jobs)).toEqual([]);
  });

  test("records bounded terminal errors and expires stale queued jobs", async () => {
    const { jobs } = await fixture();
    const failedId = "550e8400-e29b-41d4-a716-446655440003";
    await createJob(jobs, failedId, jobInput());
    const failed = await failJob(jobs, failedId, "Worker failed.".repeat(100));
    expect(failed?.status).toBe("failed");
    expect(failed?.error?.length).toBeLessThanOrEqual(500);
    expect(await claimJob(jobs, failedId)).toBeNull();

    const staleId = "550e8400-e29b-41d4-a716-446655440004";
    await createJob(jobs, staleId, jobInput());
    const statePath = join(jobs, `${staleId}.job.json`);
    const state = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
    state.updatedAt = new Date(Date.now() - 10_000).toISOString();
    await writeFile(statePath, JSON.stringify(state));
    expect(await expireStaleJobs(jobs, 1_000)).toBe(1);
    expect((await getJob(jobs, staleId))?.status).toBe("failed");
    expect(await readJobInput(jobs, staleId)).toBeNull();
    expect(await countActiveJobs(jobs)).toBe(0);
  });
});
