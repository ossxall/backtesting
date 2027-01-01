import { randomUUID } from "node:crypto";
import {
  chmod,
  link,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { BacktestResult } from "./types.ts";
import type { IndicatorOutputSchema } from "./outputSchema.ts";

export const MAX_JOB_INPUT_BYTES = 2_000_000;
export const MAX_JOB_RESULT_BYTES = 1_000_000_000;
export const MAX_JOB_RESULT_EXPANDED_BYTES = 1_000_000_000;
export const JOB_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type JobStatus = "queued" | "running" | "completed" | "failed";
export type JobInput = {
  version: 1;
  dataset: string;
  indicators: Record<string, string[]>;
  strategy?: {
    id: string;
    version: string;
    source: string;
  };
  contracts: Array<{
    id: string;
    codeId: string;
    contractTs: string;
    sha256: string;
    contractSchemaVersion: number;
    outputSchema?: IndicatorOutputSchema;
  }>;
};

export type JobSummary = {
  jobId: string;
  status: JobStatus;
  createdAt: string;
  updatedAt: string;
  result?: {
    id: string;
    candles: Record<string, number>;
    indicators: Array<{
      id: string;
      timeframe: string;
      version: string;
      schemaVersion: number;
      outputSchema?: IndicatorOutputSchema;
    }>;
    decisions: number;
  };
  error?: string;
};

const INPUT_SUFFIX = ".input.json";
const STATE_SUFFIX = ".job.json";
const LOCK_STALE_MS = 60_000;
const LOCK_ATTEMPTS = 100;

function isNodeError(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    (error as NodeJS.ErrnoException).code === code;
}

function statePath(directory: string, id: string): string {
  if (!JOB_ID_PATTERN.test(id)) throw new TypeError("Invalid job ID.");
  return join(directory, `${id}${STATE_SUFFIX}`);
}

function jobInputPath(directory: string, id: string): string {
  if (!JOB_ID_PATTERN.test(id)) throw new TypeError("Invalid job ID.");
  return join(directory, `${id}${INPUT_SUFFIX}`);
}

function lockPath(directory: string, id: string): string {
  if (!JOB_ID_PATTERN.test(id)) throw new TypeError("Invalid job ID.");
  return join(directory, `${id}.lock`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJobSummary(raw: string, id: string): JobSummary {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    throw new TypeError(`Stored job '${id}' contains invalid JSON.`);
  }
  if (
    !isRecord(value) ||
    value.jobId !== id ||
    !["queued", "running", "completed", "failed"].includes(value.status as string) ||
    typeof value.createdAt !== "string" ||
    typeof value.updatedAt !== "string" ||
    (value.error !== undefined && typeof value.error !== "string") ||
    (value.result !== undefined && !isRecord(value.result))
  ) {
    throw new TypeError(`Stored job '${id}' has an invalid state record.`);
  }
  return value as unknown as JobSummary;
}

async function readState(directory: string, id: string): Promise<JobSummary | null> {
  try {
    return parseJobSummary(await readFile(statePath(directory, id), "utf8"), id);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return null;
    throw error;
  }
}

async function writeAtomicJson(
  path: string,
  value: unknown,
  replaceExisting: boolean,
): Promise<void> {
  const temporaryPath = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`,
  );
  await writeFile(temporaryPath, JSON.stringify(value), {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  let published = false;
  try {
    if (replaceExisting) {
      await rename(temporaryPath, path);
      published = true;
    } else {
      await link(temporaryPath, path);
      published = true;
      await unlink(temporaryPath).catch(() => {});
    }
  } catch (error) {
    if (!published) await unlink(temporaryPath).catch(() => {});
    if (!replaceExisting && isNodeError(error, "EEXIST")) {
      throw new Error("Job ID already exists.");
    }
    throw error;
  }
}

async function withJobLock<T>(
  directory: string,
  id: string,
  action: () => Promise<T>,
): Promise<T> {
  const path = lockPath(directory, id);
  let handle: FileHandle | undefined;
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    try {
      handle = await open(path, "wx", 0o600);
      break;
    } catch (error) {
      if (!isNodeError(error, "EEXIST")) throw error;
      try {
        const lockStat = await stat(path);
        if (Date.now() - lockStat.mtimeMs > LOCK_STALE_MS) {
          await unlink(path);
          continue;
        }
      } catch (statError) {
        if (isNodeError(statError, "ENOENT")) continue;
        throw statError;
      }
      await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 10));
    }
  }
  if (!handle) throw new Error("Timed out waiting for the job state lock.");
  try {
    return await action();
  } finally {
    await handle.close();
    await unlink(path).catch(() => {});
  }
}

async function readJobInputFile(directory: string, id: string): Promise<JobInput> {
  const path = jobInputPath(directory, id);
  const raw = await readFile(path, "utf8");
  if (Buffer.byteLength(raw) > MAX_JOB_INPUT_BYTES) {
    throw new RangeError("Stored job input exceeds the size limit.");
  }
  try {
    return JSON.parse(raw) as JobInput;
  } catch {
    throw new TypeError("Stored job input is invalid JSON.");
  }
}

export async function createJob(
  jobsDirectory: string,
  id: string,
  input: JobInput,
): Promise<JobSummary> {
  if (!JOB_ID_PATTERN.test(id)) throw new TypeError("Invalid job ID.");
  const body = JSON.stringify(input);
  if (Buffer.byteLength(body) > MAX_JOB_INPUT_BYTES) {
    throw new RangeError("Resolved backtest contracts exceed the aggregate size limit.");
  }
  await mkdir(jobsDirectory, { recursive: true, mode: 0o700 });
  await chmod(jobsDirectory, 0o700);
  const inputPath = jobInputPath(jobsDirectory, id);
  const now = new Date().toISOString();
  const summary: JobSummary = { jobId: id, status: "queued", createdAt: now, updatedAt: now };
  let inputCreated = false;
  try {
    await writeFile(inputPath, body, { encoding: "utf8", mode: 0o600, flag: "wx" });
    inputCreated = true;
    await writeAtomicJson(statePath(jobsDirectory, id), summary, false);
  } catch (error) {
    if (inputCreated) await rm(inputPath, { force: true });
    throw error;
  }
  return summary;
}

export async function getJob(jobsDirectory: string, id: string): Promise<JobSummary | null> {
  if (!JOB_ID_PATTERN.test(id)) return null;
  return readState(jobsDirectory, id);
}

export async function claimJob(
  jobsDirectory: string,
  id: string,
): Promise<JobInput | null> {
  if (!JOB_ID_PATTERN.test(id)) return null;
  return withJobLock(jobsDirectory, id, async () => {
    const state = await readState(jobsDirectory, id);
    if (!state || !["queued", "running"].includes(state.status)) return null;
    const input = await readJobInputFile(jobsDirectory, id);
    await writeAtomicJson(statePath(jobsDirectory, id), {
      ...state,
      status: "running",
      updatedAt: new Date().toISOString(),
    }, true);
    return input;
  });
}

export async function readJobInput(jobsDirectory: string, id: string): Promise<JobInput | null> {
  if (!JOB_ID_PATTERN.test(id)) return null;
  const state = await readState(jobsDirectory, id);
  if (!state || !["queued", "running"].includes(state.status)) return null;
  try {
    return await readJobInputFile(jobsDirectory, id);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return null;
    throw error;
  }
}

export async function countActiveJobs(jobsDirectory: string): Promise<number> {
  let entries: string[];
  try {
    entries = await readdir(jobsDirectory);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return 0;
    throw error;
  }
  let active = 0;
  for (const entry of entries) {
    if (!entry.endsWith(STATE_SUFFIX)) continue;
    const id = entry.slice(0, -STATE_SUFFIX.length);
    if (!JOB_ID_PATTERN.test(id)) continue;
    const state = await readState(jobsDirectory, id);
    if (state && (state.status === "queued" || state.status === "running")) active += 1;
  }
  return active;
}

export async function expireStaleJobs(
  jobsDirectory: string,
  maxAgeMs = 24 * 60 * 60 * 1_000,
): Promise<number> {
  let entries: string[];
  try {
    entries = await readdir(jobsDirectory);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return 0;
    throw error;
  }
  const cutoff = Date.now() - maxAgeMs;
  let expired = 0;
  for (const entry of entries) {
    if (!entry.endsWith(STATE_SUFFIX)) continue;
    const id = entry.slice(0, -STATE_SUFFIX.length);
    if (!JOB_ID_PATTERN.test(id)) continue;
    await withJobLock(jobsDirectory, id, async () => {
      const state = await readState(jobsDirectory, id);
      if (
        !state ||
        (state.status !== "queued" && state.status !== "running") ||
        Date.parse(state.updatedAt) >= cutoff
      ) {
        return;
      }
      await writeAtomicJson(statePath(jobsDirectory, id), {
        ...state,
        status: "failed",
        updatedAt: new Date().toISOString(),
        error: "Job expired after the retention window.",
      }, true);
      await rm(jobInputPath(jobsDirectory, id), { force: true });
      expired += 1;
    });
  }
  return expired;
}

export async function completeJob(
  jobsDirectory: string,
  id: string,
  summary: NonNullable<JobSummary["result"]>,
): Promise<JobSummary | null> {
  if (!JOB_ID_PATTERN.test(id)) return null;
  return withJobLock(jobsDirectory, id, async () => {
    const state = await readState(jobsDirectory, id);
    if (!state) return null;
    if (state.status === "completed" || state.status === "failed") return state;
    const completed: JobSummary = {
      jobId: id,
      status: "completed",
      createdAt: state.createdAt,
      updatedAt: new Date().toISOString(),
      result: summary,
    };
    await writeAtomicJson(statePath(jobsDirectory, id), completed, true);
    return completed;
  });
}

export async function failJob(
  jobsDirectory: string,
  id: string,
  message: string,
): Promise<JobSummary | null> {
  if (!JOB_ID_PATTERN.test(id)) return null;
  return withJobLock(jobsDirectory, id, async () => {
    const state = await readState(jobsDirectory, id);
    if (!state) return null;
    if (state.status === "completed" || state.status === "failed") return state;
    const failed: JobSummary = {
      jobId: id,
      status: "failed",
      createdAt: state.createdAt,
      updatedAt: new Date().toISOString(),
      error: message.slice(0, 500),
    };
    await writeAtomicJson(statePath(jobsDirectory, id), failed, true);
    return failed;
  });
}

export async function removeJobInput(jobsDirectory: string, id: string): Promise<void> {
  if (!JOB_ID_PATTERN.test(id)) return;
  await rm(jobInputPath(jobsDirectory, id), { force: true });
}

export function summarizeResult(result: BacktestResult): NonNullable<JobSummary["result"]> {
  return {
    id: result.id,
    candles: Object.fromEntries(
      Object.entries(result.candles).map(([timeframe, candles]) => [timeframe, candles?.length ?? 0]),
    ),
    indicators: result.indicators.map(({
      id,
      timeframe,
      version,
      schemaVersion,
      outputSchema,
    }) => ({
      id,
      timeframe,
      version,
      schemaVersion,
      ...(outputSchema ? { outputSchema } : {}),
    })),
    decisions: result.decisions.length,
  };
}
