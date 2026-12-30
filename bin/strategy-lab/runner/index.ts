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

class WorkerExecutionError extends Error {
  constructor(readonly reason: "timeout" | "oom" | "worker_error") {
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
  options: { timeoutMs?: number } = {},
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
      if (stdoutBytes <= 16_384) stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= 16_384) stderr.push(chunk);
    });
    child.once("error", (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      if (timer) clearTimeout(timer);
      if (timedOut) return reject(new Error("Command timed out."));
      if (code !== 0) return reject(new Error(`Command exited with status ${code}.`));
      resolvePromise({
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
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
  const message = error.message.replace(
    /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi,
    "[redacted-url]",
  );
  return (message || error.name).slice(0, 300);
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

async function prepareDatasetPath(datasetDirectory: string, dataset: string): Promise<string> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(dataset)) {
    throw new TypeError("Invalid dataset identifier.");
  }
  const root = await realpath(datasetDirectory);
  const candidate = join(root, `${dataset}.parquet`);
  const stat = await lstat(candidate);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new TypeError("Dataset must be a regular file.");
  const actual = await realpath(candidate);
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
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--memory=1g",
    "--memory-swap=1g",
    "--cpus=1",
    "--pids-limit=64",
    "--ulimit", "nofile=256:256",
    "--tmpfs", `/tmp:rw,noexec,nosuid,nodev,size=64m,uid=${uid},gid=${gid}`,
    "--tmpfs", `/output:rw,noexec,nosuid,nodev,size=64m,uid=${uid},gid=${gid}`,
    "--mount", `type=bind,src=${inputPath},dst=/input/job.json,readonly`,
    "--mount", `type=bind,src=${datasetPath},dst=/data/dataset.parquet,readonly`,
    image,
  ];
  try {
    try {
      await command(docker, args, { timeoutMs: WORKER_TIMEOUT_MS });
    } catch (error) {
      const oom = await command(docker, [
        "inspect",
        containerName,
        "--format",
        "{{.State.OOMKilled}}",
      ], { timeoutMs: 5_000 })
        .then(({ stdout }) => stdout.trim() === "true")
        .catch(() => false);
      const reason = error instanceof Error && error.message === "Command timed out."
        ? "timeout"
        : oom
        ? "oom"
        : "worker_error";
      throw new WorkerExecutionError(reason);
    }
    await command(docker, [
      "cp",
      `${containerName}:/output/result.json.gz`,
      outputPath,
    ], { timeoutMs: 30_000 });
    const stat = await lstat(outputPath);
    if (!stat.isFile() || stat.size > MAX_JOB_RESULT_BYTES) {
      throw new RangeError("Worker artifact is missing or exceeds the size limit.");
    }
    return await readFile(outputPath);
  } finally {
    await command(docker, ["rm", "--force", containerName], { timeoutMs: 10_000 }).catch(() => {});
    await rm(jobDirectory, { recursive: true, force: true });
  }
}

async function cleanAbandonedContainers(docker: string): Promise<void> {
  const { stdout } = await command(docker, [
    "ps", "-aq", "--filter", "label=backtest-job=true",
  ], { timeoutMs: 10_000 });
  for (const id of stdout.split(/\s+/).filter((value) => /^[a-f0-9]{12,64}$/i.test(value))) {
    await command(docker, ["rm", "--force", id], { timeoutMs: 10_000 }).catch(() => {});
  }
}

async function cleanAbandonedWorkspaces(workDirectory: string): Promise<void> {
  const entries = await readdir(workDirectory, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory() && JOB_ID_PATTERN.test(entry.name)) {
      await rm(join(workDirectory, entry.name), { recursive: true, force: true });
    }
  }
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

  async function processMessage(message: JsMsg | null) {
    if (!message) return;
    const jobId = StringCodec().decode(message.data).trim();
    if (!JOB_ID_PATTERN.test(jobId)) {
      message.ack();
      return;
    }
    try {
      const claimResponse = await postInternal(internalUrl, jobId, "claim");
      if (claimResponse.status === 409 || claimResponse.status === 404) {
        message.ack();
        return;
      }
      if (!claimResponse.ok) {
        if (claimResponse.status >= 400 && claimResponse.status < 500) {
          await failMessage(message, jobId, "Queued backtest job input is invalid.");
          return;
        }
        throw new Error("Engine did not provide the queued job.");
      }
      const claim: unknown = await claimResponse.json();
      if (!isRecord(claim) || !isRecord(claim.input)) throw new TypeError("Invalid job claim response.");
      const input = claim.input as unknown as JobInput;
      console.info(JSON.stringify({ event: "backtest_job_started", jobId }));
      const datasetPath = await prepareDatasetPath(datasetDirectory, input.dataset);
      let artifact: Uint8Array;
      try {
        artifact = await runWorker(docker, image, datasetPath, input, jobId, workDirectory);
      } catch (error) {
        const reason = error instanceof WorkerExecutionError ? error.reason : "worker_error";
        const messageText = reason === "timeout"
          ? "Backtest exceeded the worker time limit."
          : reason === "oom"
          ? "Backtest exceeded the worker memory limit."
          : "Isolated worker execution failed.";
        await failMessage(message, jobId, messageText);
        return;
      }
      if (artifact.byteLength > MAX_JOB_RESULT_BYTES) {
        throw new RangeError("Worker artifact exceeds the result size limit.");
      }
      const resultResponse = await postInternal(
        internalUrl,
        jobId,
        "result",
        copyArrayBuffer(artifact),
        "application/gzip",
      );
      if (!resultResponse.ok) {
        if (resultResponse.status >= 400 && resultResponse.status < 500) {
          await failMessage(message, jobId, "Worker returned an invalid result artifact.");
          return;
        }
        throw new Error("Engine did not accept the worker artifact.");
      }
      message.ack();
      console.info(JSON.stringify({ event: "backtest_job_completed", jobId }));
    } catch (error) {
      const deliveryCount = message.info.deliveryCount;
      const publicError = error instanceof RangeError || error instanceof TypeError
        ? error.message.slice(0, 300)
        : "Isolated worker failed.";
      if (error instanceof RangeError || error instanceof TypeError) {
        await failMessage(message, jobId, publicError, deliveryCount);
      } else {
        console.warn(JSON.stringify({ event: "backtest_job_retry", jobId, deliveryCount }));
        message.nak(RETRY_DELAY_MS);
      }
    }
  }

  async function failMessage(
    message: JsMsg,
    jobId: string,
    error: string,
    deliveryCount = message.info.deliveryCount,
  ): Promise<void> {
    const failureResponse = await postInternal(
      internalUrl,
      jobId,
      "fail",
      JSON.stringify({ error }),
    ).catch(() => null);
    if (
      !failureResponse ||
      (!failureResponse.ok && failureResponse.status !== 404 && failureResponse.status !== 409)
    ) {
      message.nak(RETRY_DELAY_MS);
      return;
    }
    message.ack();
    console.error(JSON.stringify({ event: "backtest_job_failed", jobId, deliveryCount }));
  }

  function copyArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    return buffer;
  }

  async function start(): Promise<void> {
    await mkdir(workDirectory, { recursive: true, mode: 0o700 });
    await chmod(workDirectory, 0o700);
    await cleanAbandonedWorkspaces(workDirectory);
    await ensureRuntime(docker);
    await ensureImage(docker, image);
    await cleanAbandonedContainers(docker);
    connection = await connect({ servers: natsUrl, timeout: 5_000 });
    await ensureJetStream(connection);
    const js = connection.jetstream();
    const consumer = await js.consumers.get(STREAM, DURABLE);
    ready = true;
    healthTimer = setInterval(() => {
      if (checkingHealth || !connection || stopping || workerFailed) return;
      checkingHealth = true;
      void (async () => {
        await ensureRuntime(docker);
        await ensureImage(docker, image);
        await connection!.flush();
        if (!stopping && !workerFailed) ready = true;
      })().catch(() => {
        ready = false;
      }).finally(() => {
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
    void workerLoop.catch(() => {
      workerFailed = true;
      ready = false;
      if (healthTimer) clearInterval(healthTimer);
      healthServer?.close();
      void connection?.close();
      process.exitCode = 1;
      console.error(JSON.stringify({ event: "backtest_runner_loop_failed" }));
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
    console.error(JSON.stringify({
      event: "backtest_runner_start_failed",
      error: safeErrorMessage(error),
    }));
    void runner.stop();
    process.exitCode = 1;
  });
  process.on("SIGINT", () => void runner.stop());
  process.on("SIGTERM", () => void runner.stop());
}
