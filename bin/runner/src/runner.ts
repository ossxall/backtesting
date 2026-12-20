import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import type { Candle } from "../../engine/src/aggregator/candle-aggregator.js";
import type { CursorEvent } from "../../engine/src/events/cursor-event.js";
import { createOnEventHandler } from "../../engine/src/pipeline/on-event.js";
import type { OnEventResult } from "../../engine/src/pipeline/on-event.js";
import type { EngineState } from "../../engine/src/state/engine-state.js";
import { loadUserRuntime } from "../../engine/src/workspace/runtime.js";
import { openDataset } from "./dataset.js";

const MASTER_RUNNER_URL = (
  process.env.MASTER_RUNNER_URL ?? "http://127.0.0.1:3001"
).replace(/\/$/, "");
const POLL_INTERVAL_MS = Number(process.env.RUNNER_POLL_INTERVAL_MS ?? 500);
const RUNNER_HEARTBEAT_INTERVAL_MS = 15_000;
const DATASET_PAGE_SIZE = 32_768;
export const RUNNER_PROCESSING_BATCH_SIZE = 5_000;
const MAX_CHUNK_INDICATOR_VALUES = RUNNER_PROCESSING_BATCH_SIZE * 24;
const MAX_CHUNK_INDICATOR_MARKERS = MAX_CHUNK_INDICATOR_VALUES * 16;
const MAX_CHUNK_STRATEGY_SIGNALS = RUNNER_PROCESSING_BATCH_SIZE * 4;
const MAX_CHUNK_EXECUTION_INTENTS = RUNNER_PROCESSING_BATCH_SIZE * 5;
const MAX_CHUNK_PORTFOLIO_SNAPSHOT_BYTES = 8 * 1024 * 1024;

interface FinishJob {
  finish_id: string;
  claim_token: string;
  backtest_id: string;
  revision_id: string;
  symbol: string;
  dataset_sha256: string;
  size: number;
  cursor_index: number | null;
  engine_state: EngineState;
}

interface AdvanceJobContext {
  backtest_id: string;
  revision_id: string;
  symbol: string;
  dataset_sha256: string;
  size: number;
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

export async function runFinishRunner(): Promise<void> {
  console.info(`Backtest Runner polling Master at ${MASTER_RUNNER_URL}`);
  for (;;) {
    try {
      const job = await claimJob();
      if (job === null) {
        await delay(POLL_INTERVAL_MS);
        continue;
      }
      await processJob(job);
    } catch (error) {
      console.error("Runner polling failed:", error);
      await delay(POLL_INTERVAL_MS);
    }
  }
}

async function claimJob(): Promise<FinishJob | null> {
  const response = await fetch(`${MASTER_RUNNER_URL}/runner/job`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 204) return null;
  if (!response.ok) {
    throw new Error(`Master job request failed with HTTP ${response.status}`);
  }
  return parseJob(await response.json());
}

async function processJob(job: FinishJob): Promise<void> {
  console.info(
    `Running finish ${job.finish_id} for ${job.symbol} from ${job.cursor_index ?? "start"}`,
  );
  const stopHeartbeat = startHeartbeat("/runner/heartbeat", {
    finish_id: job.finish_id,
    claim_token: job.claim_token,
  });
  try {
    const dataset = await openDataset(job.symbol, job.size, job.dataset_sha256);
    const runtime = await loadUserRuntime(job.revision_id);
    const onEvent = createOnEventHandler(runtime);
    let engineState = job.engine_state;
    let from = (job.cursor_index ?? -1) + 1;

    while (from < dataset.size) {
      const pageCount = Math.min(DATASET_PAGE_SIZE, dataset.size - from);
      const page = await dataset.read(from, pageCount);
      for (let pageOffset = 0; pageOffset < page.length; ) {
        let chunkLength = Math.min(
          RUNNER_PROCESSING_BATCH_SIZE,
          page.length - pageOffset,
        );
        let candles: Array<{ index: number; candle: Candle }>;
        let result: OnEventResult;
        for (;;) {
          candles = page
            .slice(pageOffset, pageOffset + chunkLength)
            .map((candle, offset) => ({
              index: from + pageOffset + offset,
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
          "/runner/progress",
          {
            finish_id: job.finish_id,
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
          console.info(
            last.index + 1 === dataset.size
              ? `Finish ${job.finish_id} completed`
              : `Finish ${job.finish_id} stopped at index ${last.index}`,
          );
          return;
        }
        pageOffset += candles.length;
      }
      from += page.length;
    }

    await postJson("/runner/complete", {
      finish_id: job.finish_id,
      claim_token: job.claim_token,
    });
    console.info(`Finish ${job.finish_id} completed`);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Runner failed";
    console.error(`Finish ${job.finish_id} failed:`, error);
    await postJson("/runner/fail", {
      finish_id: job.finish_id,
      claim_token: job.claim_token,
      error: message.slice(0, 1_000),
    }).catch((reportError: unknown) => {
      console.error("Could not report Runner failure:", reportError);
    });
  } finally {
    stopHeartbeat();
  }
}

export function makeAdvanceEvent(
  job: AdvanceJobContext,
  baseState: EngineState,
  candles: Array<{ index: number; candle: Candle }>,
  targetIndex: number,
): CursorEvent {
  const finalCandle = candles[candles.length - 1]!.candle;
  return {
    schema_version: 3,
    event_id: randomUUID(),
    op_seq: null,
    event_type: "cursor.changed",
    operation: "advance",
    candles,
    base_engine_state: baseState,
    state: {
      status: "ready",
      backtest_id: job.backtest_id,
      revision_id: job.revision_id,
      symbol: job.symbol,
      dataset_sha256: job.dataset_sha256,
      index: targetIndex,
      size: job.size,
      can_prev: targetIndex > 0,
      can_next: targetIndex + 1 < job.size,
      candle: finalCandle,
    },
  };
}

export function nextRunnerBatchSize(
  batchSize: number,
  result: Pick<
    OnEventResult,
    | "indicatorValues"
    | "indicatorMarkers"
    | "strategySignals"
    | "executionIntents"
    | "portfolioSnapshots"
  >,
): number {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new RangeError("Runner batch size must be a positive integer");
  }
  const portfolioSnapshotsJson = JSON.stringify(result.portfolioSnapshots);
  const fitsMasterLimits =
    result.indicatorValues.length <= MAX_CHUNK_INDICATOR_VALUES &&
    result.indicatorMarkers.length <= MAX_CHUNK_INDICATOR_MARKERS &&
    result.strategySignals.length <= MAX_CHUNK_STRATEGY_SIGNALS &&
    result.executionIntents.length <= MAX_CHUNK_EXECUTION_INTENTS &&
    result.portfolioSnapshots.length <= batchSize &&
    Buffer.byteLength(portfolioSnapshotsJson, "utf8") <=
      MAX_CHUNK_PORTFOLIO_SNAPSHOT_BYTES;
  if (fitsMasterLimits) return batchSize;
  if (batchSize === 1) {
    throw new Error(
      "A single candle exceeds Master Runner output limits; reduce the strategy or indicator output for that candle",
    );
  }
  return Math.max(1, Math.floor(batchSize / 2));
}

async function postJson<T = unknown>(
  path: string,
  value: unknown,
  timeoutMs = 60_000,
): Promise<T> {
  const response = await fetch(`${MASTER_RUNNER_URL}${path}`, {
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
        console.warn("Runner heartbeat failed:", error);
      })
      .finally(() => {
        pending = false;
      });
  }, RUNNER_HEARTBEAT_INTERVAL_MS);
  return () => clearInterval(timer);
}

function parseJob(value: unknown): FinishJob {
  if (
    !isRecord(value) ||
    typeof value.finish_id !== "string" ||
    typeof value.claim_token !== "string" ||
    typeof value.backtest_id !== "string" ||
    typeof value.revision_id !== "string" ||
    typeof value.symbol !== "string" ||
    typeof value.dataset_sha256 !== "string" ||
    !Number.isSafeInteger(value.size) ||
    (value.cursor_index !== null && !Number.isSafeInteger(value.cursor_index)) ||
    !isRecord(value.engine_state)
  ) {
    throw new Error("Master returned an invalid finish job");
  }
  return value as unknown as FinishJob;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
