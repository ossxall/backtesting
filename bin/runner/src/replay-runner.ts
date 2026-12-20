import { setTimeout as delay } from "node:timers/promises";

import type { Candle } from "../../engine/src/aggregator/candle-aggregator.js";
import { createOnEventHandler } from "../../engine/src/pipeline/on-event.js";
import type { OnEventResult } from "../../engine/src/pipeline/on-event.js";
import type { EngineState } from "../../engine/src/state/engine-state.js";
import { loadUserRuntime } from "../../engine/src/workspace/runtime.js";
import { openDataset } from "./dataset.js";
import {
  makeAdvanceEvent,
  nextRunnerBatchSize,
  RUNNER_PROCESSING_BATCH_SIZE,
} from "./runner.js";

const MASTER_REPLAY_RUNNER_URL = (
  process.env.MASTER_REPLAY_RUNNER_URL ??
  process.env.MASTER_RUNNER_URL ??
  "http://127.0.0.1:3001"
).replace(/\/$/, "");
const POLL_INTERVAL_MS = Number(process.env.REPLAY_RUNNER_POLL_INTERVAL_MS ?? 300);
const RUNNER_HEARTBEAT_INTERVAL_MS = 15_000;
const DATASET_PAGE_SIZE = 32_768;

interface ReplayJob {
  replay_id: string;
  claim_token: string;
  target_index: number;
  backtest_id: string;
  revision_id: string;
  symbol: string;
  dataset_sha256: string;
  size: number;
  cursor_index: number | null;
  engine_state: EngineState;
}

interface ChunkAcknowledgement {
  continue: boolean;
}

class MasterHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "MasterHttpError";
  }
}

export async function runCursorReplayRunner(): Promise<void> {
  console.info(
    `Cursor Replay Runner polling Master at ${MASTER_REPLAY_RUNNER_URL}`,
  );
  for (;;) {
    try {
      const job = await claimJob();
      if (job === null) {
        await delay(POLL_INTERVAL_MS);
        continue;
      }
      await processJob(job);
    } catch (error) {
      console.error("Cursor Replay Runner polling failed:", error);
      await delay(POLL_INTERVAL_MS);
    }
  }
}

export function replayChunkThrough(
  fromIndex: number,
  targetIndex: number,
): number {
  if (
    !Number.isSafeInteger(fromIndex) ||
    !Number.isSafeInteger(targetIndex) ||
    fromIndex < 0 ||
    targetIndex < fromIndex
  ) {
    throw new RangeError("Invalid cursor replay range");
  }
  return (
    fromIndex +
    Math.min(RUNNER_PROCESSING_BATCH_SIZE - 1, targetIndex - fromIndex)
  );
}

async function claimJob(): Promise<ReplayJob | null> {
  const response = await fetch(
    `${MASTER_REPLAY_RUNNER_URL}/runner/replay-job`,
    { signal: AbortSignal.timeout(10_000) },
  );
  if (response.status === 204) return null;
  if (!response.ok) {
    throw new Error(
      `Replay job request failed with HTTP ${response.status}`,
    );
  }
  return parseJob(await response.json());
}

async function processJob(job: ReplayJob): Promise<void> {
  console.info(
    `Replaying ${job.replay_id} for ${job.symbol} through index ${job.target_index}`,
  );
  const stopHeartbeat = startHeartbeat("/runner/replay-heartbeat", {
    replay_id: job.replay_id,
    claim_token: job.claim_token,
  });
  try {
    const dataset = await openDataset(job.symbol, job.size, job.dataset_sha256);
    const runtime = await loadUserRuntime(job.revision_id);
    const onEvent = createOnEventHandler(runtime);
    let engineState = job.engine_state;
    let from = (job.cursor_index ?? -1) + 1;
    if (from > job.target_index) {
      throw new Error("Replay job is already beyond its target");
    }

    while (from <= job.target_index) {
      const pageCount = Math.min(
        DATASET_PAGE_SIZE,
        job.target_index - from + 1,
      );
      const page = await dataset.read(from, pageCount);
      if (page.length !== pageCount) {
        throw new Error("Dataset ended before the replay target");
      }

      for (let pageOffset = 0; pageOffset < page.length; ) {
        const fromIndex = from + pageOffset;
        const maxThrough = replayChunkThrough(fromIndex, job.target_index);
        let chunkLength = maxThrough - fromIndex + 1;
        let candles: Array<{ index: number; candle: Candle }>;
        let result: OnEventResult;
        for (;;) {
          candles = page
            .slice(pageOffset, pageOffset + chunkLength)
            .map((candle, offset) => ({
              index: fromIndex + offset,
              candle,
            }));
          const last = candles[candles.length - 1]!;
          const event = makeAdvanceEvent(job, engineState, candles, last.index);
          result = await onEvent.processSequentially(event);
          const smallerChunkLength = nextRunnerBatchSize(chunkLength, result);
          if (smallerChunkLength === chunkLength) break;
          onEvent.rewindSequential(engineState);
          chunkLength = smallerChunkLength;
        }

        const last = candles[candles.length - 1]!;
        engineState = result.engine_state;
        const acknowledgement = await postJsonWithRetry<ChunkAcknowledgement>(
          "/runner/replay-progress",
          {
            replay_id: job.replay_id,
            claim_token: job.claim_token,
            from_index: candles[0]!.index,
            through_index: last.index,
            engine_state: result.engine_state,
            indicator_values: result.indicatorValues,
            indicator_markers: result.indicatorMarkers,
            strategy_signals: result.strategySignals,
            execution_intents: result.executionIntents,
            portfolio_snapshots: result.portfolioSnapshots,
          },
        );
        if (!acknowledgement.continue) {
          if (last.index !== job.target_index) {
            console.info(
              `Replay ${job.replay_id} stopped by Master at index ${last.index}`,
            );
          } else {
            console.info(`Replay ${job.replay_id} reached its target`);
          }
          return;
        }
        if (last.index === job.target_index) {
          throw new Error("Master requested more replay data past the target");
        }
        pageOffset += candles.length;
      }
      from += page.length;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Replay Runner failed";
    console.error(`Replay ${job.replay_id} failed:`, error);
    await postJson("/runner/replay-fail", {
      replay_id: job.replay_id,
      claim_token: job.claim_token,
      error: message.slice(0, 1_000),
    }).catch((reportError: unknown) => {
      console.error("Could not report Replay Runner failure:", reportError);
    });
  } finally {
    stopHeartbeat();
  }
}

async function postJson<T = unknown>(
  path: string,
  value: unknown,
  timeoutMs = 60_000,
): Promise<T> {
  const response = await fetch(`${MASTER_REPLAY_RUNNER_URL}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(value),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      isRecord(body) && typeof body.error === "string"
        ? body.error
        : `Master request failed with HTTP ${response.status}`;
    throw new MasterHttpError(message, response.status);
  }
  return body as T;
}

async function postJsonWithRetry<T>(path: string, value: unknown): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await postJson<T>(path, value);
    } catch (error) {
      if (
        (error instanceof MasterHttpError && error.status < 500) ||
        attempt >= 3
      ) {
        throw error;
      }
      await delay(250 * 2 ** attempt);
    }
  }
}

function startHeartbeat(path: string, value: unknown): () => void {
  let pending = false;
  const timer = setInterval(() => {
    if (pending) return;
    pending = true;
    void postJson(path, value, 5_000)
      .catch((error: unknown) => {
        console.warn("Replay Runner heartbeat failed:", error);
      })
      .finally(() => {
        pending = false;
      });
  }, RUNNER_HEARTBEAT_INTERVAL_MS);
  return () => clearInterval(timer);
}

function parseJob(value: unknown): ReplayJob {
  if (
    !isRecord(value) ||
    typeof value.replay_id !== "string" ||
    typeof value.claim_token !== "string" ||
    !Number.isSafeInteger(value.target_index) ||
    typeof value.target_index !== "number" ||
    typeof value.backtest_id !== "string" ||
    typeof value.revision_id !== "string" ||
    typeof value.symbol !== "string" ||
    typeof value.dataset_sha256 !== "string" ||
    !Number.isSafeInteger(value.size) ||
    typeof value.size !== "number" ||
    (value.cursor_index !== null &&
      (!Number.isSafeInteger(value.cursor_index) ||
        typeof value.cursor_index !== "number")) ||
    !isRecord(value.engine_state) ||
    value.target_index < 0 ||
    value.target_index >= value.size
  ) {
    throw new Error("Master returned an invalid cursor replay job");
  }
  return value as unknown as ReplayJob;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
