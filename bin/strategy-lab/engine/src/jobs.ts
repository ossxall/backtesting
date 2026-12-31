import { mkdirSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Database } from "bun:sqlite";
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

const TABLE = `
CREATE TABLE IF NOT EXISTS backtest_jobs (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  input_path TEXT NOT NULL,
  result_json TEXT,
  error TEXT
);
`;

function openJobsDatabase(path: string): Database {
  const resolved = resolve(path);
  mkdirSync(dirname(resolved), { recursive: true });
  const db = new Database(resolved);
  db.exec(TABLE);
  return db;
}

function jobInputPath(directory: string, id: string): string {
  if (!JOB_ID_PATTERN.test(id)) throw new TypeError("Invalid job ID.");
  return join(directory, `${id}.input.json`);
}

export async function createJob(
  databasePath: string,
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
  await writeFile(inputPath, body, { encoding: "utf8", mode: 0o600, flag: "wx" });
  const now = new Date().toISOString();
  let db: Database | undefined;
  try {
    db = openJobsDatabase(databasePath);
    db.query(`
      INSERT INTO backtest_jobs (id, status, created_at, updated_at, input_path)
      VALUES (?, 'queued', ?, ?, ?)
    `).run(id, now, now, inputPath);
  } catch (error) {
    await rm(inputPath, { force: true });
    throw error;
  } finally {
    db?.close();
  }
  return { jobId: id, status: "queued", createdAt: now, updatedAt: now };
}

export function getJob(databasePath: string, id: string): JobSummary | null {
  if (!JOB_ID_PATTERN.test(id)) return null;
  const db = openJobsDatabase(databasePath);
  try {
    const row = db.query(`
      SELECT id, status, created_at AS createdAt, updated_at AS updatedAt, result_json AS resultJson, error
      FROM backtest_jobs WHERE id = ?
    `).get(id) as {
      id: string;
      status: JobStatus;
      createdAt: string;
      updatedAt: string;
      resultJson: string | null;
      error: string | null;
    } | null;
    if (!row) return null;
    return {
      jobId: row.id,
      status: row.status,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      ...(row.resultJson ? { result: JSON.parse(row.resultJson) as JobSummary["result"] } : {}),
      ...(row.error ? { error: row.error } : {}),
    };
  } finally {
    db.close();
  }
}

export async function claimJob(
  databasePath: string,
  id: string,
): Promise<JobInput | null> {
  if (!JOB_ID_PATTERN.test(id)) return null;
  const db = openJobsDatabase(databasePath);
  let inputPath: string | null = null;
  try {
    const claim = db.transaction(() => {
      const row = db.query(
        "SELECT status, input_path AS inputPath FROM backtest_jobs WHERE id = ?",
      ).get(id) as { status: JobStatus; inputPath: string } | null;
      if (!row || !["queued", "running"].includes(row.status)) return;
      const updated = db.query(`
        UPDATE backtest_jobs SET status = 'running', updated_at = ?
        WHERE id = ? AND status IN ('queued', 'running')
      `).run(new Date().toISOString(), id);
      if (updated.changes === 1) inputPath = row.inputPath;
    });
    claim();
  } finally {
    db.close();
  }
  if (!inputPath) return null;
  const raw = await readFile(inputPath, "utf8");
  if (Buffer.byteLength(raw) > MAX_JOB_INPUT_BYTES) {
    throw new RangeError("Stored job input exceeds the size limit.");
  }
  return JSON.parse(raw) as JobInput;
}

export async function readJobInput(databasePath: string, id: string): Promise<JobInput | null> {
  if (!JOB_ID_PATTERN.test(id)) return null;
  const db = openJobsDatabase(databasePath);
  let inputPath: string | null = null;
  try {
    const row = db.query(
      "SELECT input_path AS inputPath FROM backtest_jobs WHERE id = ? AND status IN ('queued', 'running')",
    ).get(id) as { inputPath: string } | null;
    inputPath = row?.inputPath ?? null;
  } finally {
    db.close();
  }
  if (!inputPath) return null;
  const raw = await readFile(inputPath, "utf8");
  if (Buffer.byteLength(raw) > MAX_JOB_INPUT_BYTES) {
    throw new RangeError("Stored job input exceeds the size limit.");
  }
  return JSON.parse(raw) as JobInput;
}

export function countActiveJobs(databasePath: string): number {
  const db = openJobsDatabase(databasePath);
  try {
    const row = db.query(
      "SELECT COUNT(*) AS count FROM backtest_jobs WHERE status IN ('queued', 'running')",
    ).get() as { count: number };
    return Number(row.count);
  } finally {
    db.close();
  }
}

export async function expireStaleJobs(
  databasePath: string,
  jobsDirectory: string,
  maxAgeMs = 24 * 60 * 60 * 1_000,
): Promise<number> {
  const cutoff = new Date(Date.now() - maxAgeMs).toISOString();
  const db = openJobsDatabase(databasePath);
  let expired: string[] = [];
  try {
    const expire = db.transaction(() => {
      expired = (db.query(`
        SELECT id FROM backtest_jobs
        WHERE status IN ('queued', 'running') AND updated_at < ?
      `).all(cutoff) as Array<{ id: string }>).map(({ id }) => id);
      if (expired.length > 0) {
        const update = db.query(`
          UPDATE backtest_jobs
          SET status = 'failed', updated_at = ?, error = 'Job expired after the retention window.'
          WHERE id = ? AND status IN ('queued', 'running')
        `);
        const now = new Date().toISOString();
        for (const id of expired) update.run(now, id);
      }
    });
    expire();
  } finally {
    db.close();
  }
  await Promise.all(expired.map((id) => removeJobInput(jobsDirectory, id)));
  return expired.length;
}

export async function finishJob(
  databasePath: string,
  id: string,
  datasetPath: string,
  result: BacktestResult,
): Promise<JobSummary | null> {
  if (!JOB_ID_PATTERN.test(id)) return null;
  const summary = summarizeResult(result);
  const existing = getJob(databasePath, id);
  if (!existing || existing.status === "failed") return existing;
  if (existing.status === "completed") return existing;
  const { persistBacktest } = await import("./persistence.ts");
  persistBacktest(databasePath, { ...result, datasetPath });
  const db = openJobsDatabase(databasePath);
  try {
    const finish = db.transaction(() => {
      const row = db.query(
        "SELECT status FROM backtest_jobs WHERE id = ?",
      ).get(id) as { status: JobStatus } | null;
      if (!row || row.status === "completed" || row.status === "failed") return false;
      const now = new Date().toISOString();
      db.query(`
        UPDATE backtest_jobs SET status = 'completed', updated_at = ?, result_json = ?, error = NULL
        WHERE id = ?
      `).run(now, JSON.stringify(summary), id);
      return true;
    });
    if (!finish()) return getJob(databasePath, id);
  } finally {
    db.close();
  }
  return getJob(databasePath, id);
}

export function failJob(databasePath: string, id: string, message: string): JobSummary | null {
  if (!JOB_ID_PATTERN.test(id)) return null;
  const safeMessage = message.slice(0, 500);
  const db = openJobsDatabase(databasePath);
  try {
    db.query(`
      UPDATE backtest_jobs SET status = 'failed', updated_at = ?, error = ?
      WHERE id = ? AND status IN ('queued', 'running')
    `).run(new Date().toISOString(), safeMessage, id);
  } finally {
    db.close();
  }
  return getJob(databasePath, id);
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
