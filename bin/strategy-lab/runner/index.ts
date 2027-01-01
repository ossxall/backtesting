import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { chmod, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { lstat, realpath } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  connect,
  StringCodec,
  StorageType,
  RetentionPolicy,
  AckPolicy,
  type JsMsg,
  type NatsConnection,
} from "nats";
import {
  JOB_ID_PATTERN,
  MAX_JOB_INPUT_BYTES,
  MAX_JOB_RESULT_BYTES,
  type JobInput,
} from "../engine/src/jobs.ts";

const STREAM = "BACKTEST_JOBS";
const SUBJECT = "backtest.jobs";
const DURABLE = "BACKTEST_RUNNER";
const RETRY_DELAY_MS = 10_000;
const DEFAULT_DATASET_DIR = resolve(import.meta.dir, "../engine/dataset");
const DEFAULT_WORK_DIRECTORY = "/var/tmp/strategy-backtest-jobs";
const WORKER_TIMEOUT_MS = 30 * 60_000;
const ACK_WAIT_MS = WORKER_TIMEOUT_MS + 15 * 60_000;
const WORKER_PHASES = new Set([
  "startup",
  "load_input",
  "load_indicators",
  "load_strategy",
  "validate_config",
  "hash_dataset",
  "read_dataset",
  "verify_dataset",
  "resample_candles",
  "prepare_strategy",
  "run_indicators",
  "evaluate_strategy",
  "build_identity",
  "build_result",
  "serialize_artifact",
  "compress_artifact",
  "write_artifact",
]);
const WORKER_ERROR_TYPES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "URIError",
  "EvalError",
  "UnknownError",
]);

type LogLevel = "info" | "warn" | "error";
type LogFields = Record<string, string | number | boolean | null | undefined>;

export class DatasetUnavailableError extends Error {
  constructor(readonly dataset: string) {
    super(`Dataset '${dataset}' is not available in the runner dataset directory.`);
    this.name = "DatasetUnavailableError";
  }
}

function log(level: LogLevel, event: string, fields: LogFields = {}): void {
  console[level](JSON.stringify({
    timestamp: new Date().toISOString(),
    service: "strategy-runner",
    event,
    ...fields,
  }));
}

function safeText(value: string, maxLength = 1_000): string {
  return value
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "[redacted-url]")
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, maxLength);
}

class DockerCommandError extends Error {
  constructor(
    message: string,
    readonly details: {
      exitCode?: number | null;
      signal?: NodeJS.Signals | null;
      timedOut?: boolean;
      stderr?: string;
      spawnErrorCode?: string;
    } = {},
  ) {
    super(message);
    this.name = "DockerCommandError";
  }
}

function errorFields(error: unknown): LogFields {
  if (error instanceof DockerCommandError) {
    return {
      errorType: error.name,
      errorMessage: safeText(error.message, 300),
      ...(error.details.exitCode !== undefined ? { exitCode: error.details.exitCode } : {}),
      ...(error.details.signal ? { signal: error.details.signal } : {}),
      ...(error.details.timedOut ? { timedOut: true } : {}),
      ...(error.details.spawnErrorCode ? { spawnErrorCode: error.details.spawnErrorCode } : {}),
      ...(error.details.stderr ? { dockerStderr: safeText(error.details.stderr) } : {}),
    };
  }
  if (error instanceof Error) {
    return {
      errorType: safeText(error.name || "Error", 80),
      errorMessage: safeText(error.message || "Unknown error.", 500),
    };
  }
  return { errorType: "UnknownError", errorMessage: "Unknown error." };
}

export class WorkerProgressParser {
  private pending = "";
  private lastFailure?: { phase: string; errorType: string };

  constructor(private readonly jobId: string) {}

  get failure(): { phase: string; errorType: string } | undefined {
    return this.lastFailure;
  }

  push(chunk: Buffer): void {
    this.pending += chunk.toString("utf8");
    if (this.pending.length > 4_096 && !this.pending.includes("\n")) {
      this.pending = "";
      return;
    }
    let newline = this.pending.indexOf("\n");
    while (newline >= 0) {
      const line = this.pending.slice(0, newline);
      this.pending = this.pending.slice(newline + 1);
      this.parseLine(line);
      newline = this.pending.indexOf("\n");
    }
    if (this.pending.length > 4_096) this.pending = "";
  }

  finish(): void {
    if (this.pending) this.parseLine(this.pending);
    this.pending = "";
  }

  private parseLine(line: string): void {
    if (line.length === 0 || line.length > 4_096) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(value) || value.jobId !== this.jobId) return;
    const phase = value.phase;
    if (typeof phase !== "string" || !WORKER_PHASES.has(phase)) return;

    if (value.event === "backtest_worker_phase") {
      if (value.status !== "started" && value.status !== "completed" && value.status !== "failed") return;
      const durationMs = value.durationMs;
      if (
        durationMs !== undefined &&
        (typeof durationMs !== "number" || !Number.isSafeInteger(durationMs) || durationMs < 0)
      ) return;
      const errorType = value.errorType;
      if (errorType !== undefined && (typeof errorType !== "string" || !WORKER_ERROR_TYPES.has(errorType))) {
        return;
      }
      if (value.status === "failed" && typeof errorType === "string") {
        this.lastFailure = { phase, errorType };
      }
      log(value.status === "failed" ? "warn" : "info", "backtest_worker_phase", {
        jobId: this.jobId,
        phase,
        status: value.status,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(errorType ? { workerErrorType: errorType } : {}),
      });
      return;
    }

    if (
      value.event === "backtest_worker_failed" &&
      typeof value.errorType === "string" &&
      WORKER_ERROR_TYPES.has(value.errorType)
    ) {
      this.lastFailure = { phase, errorType: value.errorType };
      log("error", "backtest_worker_failed", {
        jobId: this.jobId,
        phase,
        workerErrorType: value.errorType,
      });
    }
  }
}

class WorkerExecutionError extends Error {
  constructor(
    readonly reason: "timeout" | "oom" | "worker_error",
    readonly details: LogFields = {},
  ) {
    super(reason);
  }
}

type RunnerOptions = {
  datasetDirectory?: string;
  workDirectory?: string;
  image?: string;
  internalUrl?: string;
  natsUrl?: string;
  healthPort?: number;
  dockerCommand?: string;
};

function command(
  executable: string,
  args: string[],
  options: {
    timeoutMs?: number;
    captureOutput?: boolean;
    onStdoutChunk?: (chunk: Buffer) => void;
    onStderrChunk?: (chunk: Buffer) => void;
  } = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(executable, args, { stdio: ["ignore", "pipe", "pipe"], shell: false });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    const timer = options.timeoutMs
      ? setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
      }, options.timeoutMs)
      : undefined;
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (options.captureOutput !== false && stdoutBytes <= 16_384) stdout.push(chunk);
      try {
        options.onStdoutChunk?.(chunk);
      } catch {
        // Diagnostics must not interrupt or block the worker process.
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (options.captureOutput !== false && stderrBytes <= 16_384) stderr.push(chunk);
      try {
        options.onStderrChunk?.(chunk);
      } catch {
        // Diagnostics must not interrupt or block the worker process.
      }
    });
    child.once("error", (error) => {
      if (timer) clearTimeout(timer);
      reject(new DockerCommandError("Could not start Docker CLI.", {
        spawnErrorCode: (error as NodeJS.ErrnoException).code,
      }));
    });
    child.once("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      const stderrText = Buffer.concat(stderr).toString("utf8");
      if (timedOut) {
        return reject(new DockerCommandError("Docker command timed out.", {
          exitCode: code,
          signal,
          timedOut: true,
          ...(stderrText ? { stderr: stderrText } : {}),
        }));
      }
      if (code !== 0) {
        return reject(new DockerCommandError(`Docker command exited with status ${code}.`, {
          exitCode: code,
          signal,
          ...(stderrText ? { stderr: stderrText } : {}),
        }));
      }
      resolvePromise({
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: stderrText,
      });
    });
  });
}

function isPinnedImage(image: string): boolean {
  if (/^sha256:[a-f0-9]{64}$/.test(image)) {
    return process.env.BACKTEST_ALLOW_LOCAL_WORKER_IMAGE_ID === "1";
  }
  return /^[a-zA-Z0-9][a-zA-Z0-9._/:+-]*@sha256:[a-f0-9]{64}$/.test(image);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return "Unknown startup error.";
  return safeText(error.message || error.name, 300);
}

async function ensureRuntime(docker: string): Promise<void> {
  const info = await command(docker, [
    "info",
    "--format",
    "{{range $name, $runtime := .Runtimes}}{{$name}} {{end}}",
  ], { timeoutMs: 5_000 });
  if (!info.stdout.split(/\s+/).includes("runsc")) {
    throw new Error("Docker does not advertise the required runsc runtime.");
  }
}

async function ensureImage(docker: string, image: string): Promise<void> {
  if (!isPinnedImage(image)) {
    throw new Error("BACKTEST_WORKER_IMAGE must be pinned by sha256 digest.");
  }
  await command(docker, ["image", "inspect", image, "--format", "{{.Id}}"], { timeoutMs: 10_000 });
}

async function ensureJetStream(connection: NatsConnection): Promise<void> {
  const manager = await connection.jetstreamManager();
  try {
    const stream = await manager.streams.info(STREAM);
    if (
      !stream.config.subjects?.includes(SUBJECT) ||
      stream.config.retention !== "workqueue" ||
      stream.config.storage !== StorageType.File
    ) {
      throw new Error(`JetStream stream '${STREAM}' does not match the isolated backtest queue policy.`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("JetStream stream")) throw error;
    await manager.streams.add({
      name: STREAM,
      subjects: [SUBJECT],
      retention: RetentionPolicy.Workqueue,
      storage: StorageType.File,
      max_age: 7 * 24 * 60 * 60 * 1_000_000_000,
      max_bytes: 64 * 1024 * 1024,
      duplicate_window: 10 * 60 * 1_000_000_000,
    });
  }
  try {
    const consumer = await manager.consumers.info(STREAM, DURABLE);
    if (
      consumer.config.filter_subject !== SUBJECT ||
      consumer.config.ack_policy !== AckPolicy.Explicit ||
      consumer.config.max_ack_pending !== 1 ||
      consumer.config.max_deliver !== -1 ||
      (consumer.config.ack_wait ?? 0) < ACK_WAIT_MS * 1_000_000
    ) {
      throw new Error(`JetStream consumer '${DURABLE}' does not match the runner policy.`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("JetStream consumer")) throw error;
    await manager.consumers.add(STREAM, {
      durable_name: DURABLE,
      filter_subject: SUBJECT,
      ack_policy: AckPolicy.Explicit,
      ack_wait: ACK_WAIT_MS * 1_000_000,
      max_deliver: -1,
      max_ack_pending: 1,
    });
  }
}

async function postInternal(
  baseUrl: string,
  id: string,
  action: "claim" | "result" | "fail",
  body?: BodyInit,
  contentType = "application/json",
): Promise<Response> {
  return fetch(`${baseUrl}/internal/jobs/${id}/${action}`, {
    method: "POST",
    headers: {
      ...(body ? { "content-type": contentType } : {}),
    },
    body,
    signal: AbortSignal.timeout(action === "result" ? 120_000 : 10_000),
  });
}

function isErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

export async function prepareDatasetPath(datasetDirectory: string, dataset: string): Promise<string> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(dataset)) {
    throw new TypeError("Invalid dataset identifier.");
  }
  const root = await realpath(datasetDirectory).catch((error: unknown) => {
    if (isErrorCode(error, "ENOENT")) throw new DatasetUnavailableError(dataset);
    throw error;
  });
  const candidate = join(root, `${dataset}.parquet`);
  const stat = await lstat(candidate).catch((error: unknown) => {
    if (isErrorCode(error, "ENOENT")) throw new DatasetUnavailableError(dataset);
    throw error;
  });
  if (!stat.isFile() || stat.isSymbolicLink()) throw new TypeError("Dataset must be a regular file.");
  const actual = await realpath(candidate).catch((error: unknown) => {
    if (isErrorCode(error, "ENOENT")) throw new DatasetUnavailableError(dataset);
    throw error;
  });
  if (basename(actual) !== `${dataset}.parquet` || resolve(actual) !== resolve(candidate)) {
    throw new TypeError("Dataset path escapes the configured catalog.");
  }
  return actual;
}

async function runWorker(
  docker: string,
  image: string,
  datasetPath: string,
  input: JobInput,
  jobId: string,
  workDirectory: string,
): Promise<Uint8Array> {
  const startedAt = performance.now();
  const jobDirectory = join(workDirectory, jobId);
  const inputPath = join(jobDirectory, "input.json");
  const outputDirectory = join(jobDirectory, "output");
  const outputPath = join(outputDirectory, "result.json.gz");
  await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
  const serializedInput = JSON.stringify(input);
  if (Buffer.byteLength(serializedInput) > MAX_JOB_INPUT_BYTES) {
    throw new RangeError("Job input exceeds the runner limit.");
  }
  await writeFile(inputPath, serializedInput, { encoding: "utf8", mode: 0o400 });
  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  if (uid === 0) throw new Error("The sandbox runner must not run as root.");
  await chmod(outputDirectory, 0o700);
  const containerName = `backtest-${jobId}`;
  const args = [
    "run",
    "--name", containerName,
    "--label", "backtest-job=true",
    "--label", `backtest-job-id=${jobId}`,
    "--runtime=runsc",
    "--network=none",
    "--log-driver=none",
    "--user", `${uid}:${gid}`,
    "--env", "HOME=/tmp",
    "--env", "TMPDIR=/tmp",
    "--env", `BACKTEST_JOB_ID=${jobId}`,
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--memory=16g",
    "--memory-swap=16g",
    "--cpus=1",
    "--pids-limit=64",
    "--ulimit", "nofile=256:256",
    "--tmpfs", `/tmp:rw,noexec,nosuid,nodev,size=64m,uid=${uid},gid=${gid}`,
    "--mount", `type=bind,src=${inputPath},dst=/input/job.json,readonly`,
    "--mount", `type=bind,src=${datasetPath},dst=/data/dataset.parquet,readonly`,
    "--mount", `type=bind,src=${outputDirectory},dst=/output`,
    image,
  ];
  const stdoutProgress = new WorkerProgressParser(jobId);
  const stderrProgress = new WorkerProgressParser(jobId);
  try {
    try {
      log("info", "backtest_worker_started", {
        jobId,
        memoryLimitBytes: 17_179_869_184,
        cpuLimit: 1,
        pidsLimit: 64,
        timeoutMs: WORKER_TIMEOUT_MS,
      });
      await command(docker, args, {
        timeoutMs: WORKER_TIMEOUT_MS,
        captureOutput: false,
        onStdoutChunk: (chunk) => stdoutProgress.push(chunk),
        onStderrChunk: (chunk) => stderrProgress.push(chunk),
      });
      stdoutProgress.finish();
      stderrProgress.finish();
    } catch (error) {
      stdoutProgress.finish();
      stderrProgress.finish();
      const state: { OOMKilled?: boolean; ExitCode?: number; Error?: string } = await command(docker, [
        "inspect",
        containerName,
        "--format",
        "{{json .State}}",
      ], { timeoutMs: 5_000 })
        .then(({ stdout }) => JSON.parse(stdout) as { OOMKilled?: boolean; ExitCode?: number; Error?: string })
        .catch(() => ({}));
      const timedOut = error instanceof DockerCommandError && error.details.timedOut === true;
      const oomKilled = state.OOMKilled === true;
      const reason = timedOut
        ? "timeout"
        : oomKilled
        ? "oom"
        : "worker_error";
      const diagnostics: LogFields = {
        durationMs: Math.round(performance.now() - startedAt),
        oomKilled,
        ...(Number.isInteger(state.ExitCode) ? { exitCode: state.ExitCode } : {}),
        ...(state.Error ? { containerError: safeText(state.Error, 500) } : {}),
        ...(stdoutProgress.failure ?? stderrProgress.failure
          ? {
            workerPhase: (stdoutProgress.failure ?? stderrProgress.failure)!.phase,
            workerErrorType: (stdoutProgress.failure ?? stderrProgress.failure)!.errorType,
          }
          : {}),
        ...errorFields(error),
      };
      log("error", "backtest_worker_execution_failed", {
        jobId,
        failureReason: reason,
        ...diagnostics,
      });
      throw new WorkerExecutionError(reason, diagnostics);
    }
    log("info", "backtest_worker_execution_succeeded", {
      jobId,
      durationMs: Math.round(performance.now() - startedAt),
    });
    const stat = await lstat(outputPath);
    if (!stat.isFile() || stat.size > MAX_JOB_RESULT_BYTES) {
      throw new RangeError("Worker artifact is missing or exceeds the size limit.");
    }
    const artifact = await readFile(outputPath);
    log("info", "backtest_worker_artifact_collected", {
      jobId,
      artifactBytes: artifact.byteLength,
      totalDurationMs: Math.round(performance.now() - startedAt),
    });
    return artifact;
  } finally {
    await command(docker, ["rm", "--force", containerName], { timeoutMs: 10_000 }).catch((error) => {
      log("warn", "backtest_worker_container_cleanup_failed", {
        jobId,
        ...errorFields(error),
      });
    });
    await rm(jobDirectory, { recursive: true, force: true }).catch((error) => {
      log("warn", "backtest_worker_workspace_cleanup_failed", {
        jobId,
        ...errorFields(error),
      });
    });
  }
}

async function cleanAbandonedContainers(docker: string): Promise<number> {
  const { stdout } = await command(docker, [
    "ps", "-aq", "--filter", "label=backtest-job=true",
  ], { timeoutMs: 10_000 });
  const ids = stdout.split(/\s+/).filter((value) => /^[a-f0-9]{12,64}$/i.test(value));
  for (const id of ids) {
    await command(docker, ["rm", "--force", id], { timeoutMs: 10_000 }).catch(() => {});
  }
  return ids.length;
}

async function cleanAbandonedWorkspaces(workDirectory: string): Promise<number> {
  const entries = await readdir(workDirectory, { withFileTypes: true });
  let removed = 0;
  for (const entry of entries) {
    if (entry.isDirectory() && JOB_ID_PATTERN.test(entry.name)) {
      await rm(join(workDirectory, entry.name), { recursive: true, force: true });
      removed += 1;
    }
  }
  return removed;
}

export function createRunner(options: RunnerOptions = {}) {
  const docker = options.dockerCommand ?? process.env.DOCKER_COMMAND ?? "docker";
  const datasetDirectory = resolve(options.datasetDirectory ?? process.env.BACKTEST_DATASET_DIR ?? DEFAULT_DATASET_DIR);
  const workDirectory = resolve(options.workDirectory ?? process.env.BACKTEST_RUNNER_WORK_DIR ?? DEFAULT_WORK_DIRECTORY);
  const image = options.image ?? process.env.BACKTEST_WORKER_IMAGE ?? "";
  const internalUrl = (options.internalUrl ?? process.env.BACKTEST_INTERNAL_URL ?? "http://127.0.0.1:8788").replace(/\/$/, "");
  const natsUrl = options.natsUrl ?? process.env.NATS_URL ?? "nats://127.0.0.1:4222";
  let ready = false;
  let connection: NatsConnection | undefined;
  let workerLoop: Promise<void> | undefined;
  let healthServer: Server | undefined;
  let healthTimer: ReturnType<typeof setInterval> | undefined;
  let checkingHealth = false;
  let stopping = false;
  let workerFailed = false;
  let lastHealthFailure = "";

  async function processMessage(message: JsMsg | null) {
    if (!message) return;
    const jobId = StringCodec().decode(message.data).trim();
    if (!JOB_ID_PATTERN.test(jobId)) {
      message.ack();
      return;
    }
    const startedAt = performance.now();
    const deliveryCount = message.info.deliveryCount;
    try {
      const claimResponse = await postInternal(internalUrl, jobId, "claim");
      if (claimResponse.status === 409 || claimResponse.status === 404) {
        log("info", "backtest_job_claim_skipped", {
          jobId,
          httpStatus: claimResponse.status,
          deliveryCount,
        });
        message.ack();
        return;
      }
      if (!claimResponse.ok) {
        if (claimResponse.status >= 400 && claimResponse.status < 500) {
          await failMessage(message, jobId, "Queued backtest job input is invalid.", deliveryCount, {
            failureReason: "invalid_job_input",
            httpStatus: claimResponse.status,
          });
          return;
        }
        throw new Error("Engine did not provide the queued job.");
      }
      const claim: unknown = await claimResponse.json();
      if (!isRecord(claim) || !isRecord(claim.input)) throw new TypeError("Invalid job claim response.");
      const input = claim.input as unknown as JobInput;
      const inputBytes = Buffer.byteLength(JSON.stringify(input));
      const indicatorCount = Object.values(input.indicators).reduce((count, ids) => count + ids.length, 0);
      log("info", "backtest_job_started", {
        jobId,
        deliveryCount,
        dataset: input.dataset,
        strategyEnabled: Boolean(input.strategy),
        indicatorCount,
        inputBytes,
      });
      const datasetPath = await prepareDatasetPath(datasetDirectory, input.dataset);
      log("info", "backtest_dataset_resolved", { jobId, dataset: input.dataset });
      let artifact: Uint8Array;
      try {
        artifact = await runWorker(docker, image, datasetPath, input, jobId, workDirectory);
      } catch (error) {
        const reason = error instanceof WorkerExecutionError ? error.reason : "worker_error";
        const diagnostics = error instanceof WorkerExecutionError
          ? error.details
          : errorFields(error);
        const workerPhase = diagnostics.workerPhase;
        const workerErrorType = diagnostics.workerErrorType;
        let messageText = "Isolated worker execution failed.";
        if (reason === "worker_error") {
          if (workerPhase === "read_dataset" && workerErrorType === "TypeError") {
            messageText =
              "Dataset validation failed. Check timestamp order, uniqueness, one-minute continuity, and OHLCV values.";
          } else if (workerPhase === "resample_candles" && workerErrorType === "TypeError") {
            messageText = "Dataset contains a minute gap that prevents complete timeframe resampling.";
          } else if (typeof workerPhase === "string" && typeof workerErrorType === "string") {
            messageText = `Backtest failed during ${workerPhase} (${workerErrorType}).`;
          }
        } else if (reason === "timeout") {
          messageText = "Backtest exceeded the worker time limit.";
        } else if (reason === "oom") {
          messageText = "Backtest exceeded the worker memory limit.";
        }
        await failMessage(message, jobId, messageText, deliveryCount, {
          failureReason: reason,
          ...diagnostics,
        });
        return;
      }
      if (artifact.byteLength > MAX_JOB_RESULT_BYTES) {
        throw new RangeError("Worker artifact exceeds the result size limit.");
      }
      const transferStartedAt = performance.now();
      log("info", "backtest_result_transfer_started", {
        jobId,
        artifactBytes: artifact.byteLength,
      });
      const resultResponse = await postInternal(
        internalUrl,
        jobId,
        "result",
        copyArrayBuffer(artifact),
        "application/gzip",
      );
      if (!resultResponse.ok) {
        if (resultResponse.status >= 400 && resultResponse.status < 500) {
          await failMessage(message, jobId, "Worker returned an invalid result artifact.", deliveryCount, {
            failureReason: "invalid_result_artifact",
            httpStatus: resultResponse.status,
          });
          return;
        }
        throw new Error("Engine did not accept the worker artifact.");
      }
      message.ack();
      log("info", "backtest_result_transfer_completed", {
        jobId,
        durationMs: Math.round(performance.now() - transferStartedAt),
        artifactBytes: artifact.byteLength,
      });
      log("info", "backtest_job_completed", {
        jobId,
        deliveryCount,
        durationMs: Math.round(performance.now() - startedAt),
        artifactBytes: artifact.byteLength,
      });
    } catch (error) {
      const publicError = error instanceof RangeError || error instanceof TypeError
        ? safeText(error.message, 300)
        : "Isolated worker failed.";
      if (error instanceof DatasetUnavailableError) {
        await failMessage(message, jobId, error.message, deliveryCount, {
          failureReason: "dataset_unavailable",
          dataset: error.dataset,
          ...errorFields(error),
        });
      } else if (error instanceof RangeError || error instanceof TypeError) {
        await failMessage(message, jobId, publicError, deliveryCount, {
          failureReason: "invalid_or_oversized_job",
          ...errorFields(error),
        });
      } else {
        log("warn", "backtest_job_retry", {
          jobId,
          deliveryCount,
          retryDelayMs: RETRY_DELAY_MS,
          durationMs: Math.round(performance.now() - startedAt),
          ...errorFields(error),
        });
        message.nak(RETRY_DELAY_MS);
      }
    }
  }

  async function failMessage(
    message: JsMsg,
    jobId: string,
    error: string,
    deliveryCount = message.info.deliveryCount,
    diagnostics: LogFields = {},
  ): Promise<void> {
    let postError: unknown;
    const failureResponse = await postInternal(
      internalUrl,
      jobId,
      "fail",
      JSON.stringify({ error }),
    ).catch((caught) => {
      postError = caught;
      return null;
    });
    if (
      !failureResponse ||
      (!failureResponse.ok && failureResponse.status !== 404 && failureResponse.status !== 409)
    ) {
      log("warn", "backtest_job_failure_report_retry", {
        jobId,
        deliveryCount,
        ...(failureResponse ? { httpStatus: failureResponse.status } : {}),
        ...(postError ? errorFields(postError) : {}),
      });
      message.nak(RETRY_DELAY_MS);
      return;
    }
    message.ack();
    log("error", "backtest_job_failed", {
      jobId,
      deliveryCount,
      failure: safeText(error, 300),
      ...diagnostics,
    });
  }

  function copyArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    return buffer;
  }

  async function start(): Promise<void> {
    await mkdir(workDirectory, { recursive: true, mode: 0o700 });
    await chmod(workDirectory, 0o700);
    const removedWorkspaces = await cleanAbandonedWorkspaces(workDirectory);
    await ensureRuntime(docker);
    await ensureImage(docker, image);
    const removedContainers = await cleanAbandonedContainers(docker);
    if (removedWorkspaces > 0 || removedContainers > 0) {
      log("warn", "backtest_runner_stale_resources_cleaned", {
        removedWorkspaces,
        removedContainers,
      });
    }
    connection = await connect({ servers: natsUrl, timeout: 5_000 });
    await ensureJetStream(connection);
    const js = connection.jetstream();
    const consumer = await js.consumers.get(STREAM, DURABLE);
    ready = true;
    log("info", "backtest_runner_ready", {
      runtime: "runsc",
      concurrency: 1,
      workerTimeoutMs: WORKER_TIMEOUT_MS,
    });
    healthTimer = setInterval(() => {
      if (checkingHealth || !connection || stopping || workerFailed) return;
      checkingHealth = true;
      void (async () => {
        try {
          await ensureRuntime(docker);
          await ensureImage(docker, image);
          await connection!.flush();
          if (!stopping && !workerFailed) ready = true;
          if (lastHealthFailure) {
            log("info", "backtest_runner_health_recovered");
            lastHealthFailure = "";
          }
        } catch (error) {
          ready = false;
          const details = errorFields(error);
          const failureKey = JSON.stringify(details);
          if (failureKey !== lastHealthFailure) {
            log("warn", "backtest_runner_health_check_failed", details);
            lastHealthFailure = failureKey;
          }
        }
      })().finally(() => {
        checkingHealth = false;
      });
    }, 15_000);
    workerLoop = (async () => {
      while (!stopping && !workerFailed) {
        if (!ready) {
          await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_000));
          continue;
        }
        const message = await consumer.next({ expires: 5_000 });
        if (message) {
          if (stopping || !ready) message.nak(RETRY_DELAY_MS);
          else await processMessage(message);
        }
      }
    })();
    void workerLoop.catch((error) => {
      workerFailed = true;
      ready = false;
      if (healthTimer) clearInterval(healthTimer);
      healthServer?.close();
      void connection?.close();
      process.exitCode = 1;
      log("error", "backtest_runner_loop_failed", errorFields(error));
    });
  }

  function listen(port = options.healthPort ?? Number(process.env.BACKTEST_RUNNER_HEALTH_PORT ?? 8789)): Server {
    const server = createServer((request, response) => {
      if (request.method !== "GET" || request.url !== "/health") {
        response.writeHead(404);
        response.end();
        return;
      }
      response.writeHead(ready ? 200 : 503, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify({ ready }));
    });
    server.listen(port, "127.0.0.1");
    healthServer = server;
    return server;
  }

  async function stop(): Promise<void> {
    stopping = true;
    ready = false;
    log("info", "backtest_runner_stopping");
    if (healthTimer) clearInterval(healthTimer);
    healthServer?.close();
    await connection?.drain().catch(() => {});
    await workerLoop?.catch(() => {});
  }

  return { start, listen, stop };
}

if (import.meta.main) {
  const runner = createRunner();
  runner.listen();
  runner.start().catch((error) => {
    log("error", "backtest_runner_start_failed", {
      error: safeErrorMessage(error),
      ...errorFields(error),
    });
    void runner.stop();
    process.exitCode = 1;
  });
  process.on("SIGINT", () => void runner.stop());
  process.on("SIGTERM", () => void runner.stop());
}
