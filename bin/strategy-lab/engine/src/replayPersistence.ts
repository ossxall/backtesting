import { Buffer } from "node:buffer";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  createReplayWriter,
  openReplay,
  type ReplayCursor,
  type ReplayFileInfo,
} from "../../../shared/replay-db/index.ts";
import type { ReplayFrame, ReplayMetadata } from "../../replay/types.ts";
import { valueAtIndex } from "./indicators.ts";
import { ENGINE_VERSION, PERSISTENCE_SCHEMA_VERSION } from "./constants.ts";
import {
  BASE_TIMEFRAME,
  TIMEFRAMES,
  TIMEFRAME_MS,
  type BacktestResult,
  type Candle,
  type PersistedDecision,
  type Timeframe,
} from "./types.ts";

export const DEFAULT_REPLAY_BATCH_BYTES = 1_073_741_824;

export interface PersistReplayOptions {
  replayBatchBytes?: number;
  replaceExisting?: boolean;
}

export interface PersistedBacktestSummary {
  id: string;
  createdAt: string;
  dataset: string;
  status: "complete";
  candleCount: number;
  indicatorCount: number;
  decisionCount: number;
}

export function resolveReplayBatchBytes(
  explicitValue?: number,
  environmentValue = process.env.BACKTEST_REPLAY_BATCH_BYTES,
): number {
  if (explicitValue !== undefined) {
    if (!Number.isSafeInteger(explicitValue) || explicitValue <= 0) {
      throw new RangeError("replayBatchBytes must be a positive safe integer.");
    }
    return explicitValue;
  }
  if (environmentValue === undefined) return DEFAULT_REPLAY_BATCH_BYTES;
  if (!/^[0-9]+$/.test(environmentValue)) {
    throw new RangeError("BACKTEST_REPLAY_BATCH_BYTES must be a positive safe integer.");
  }
  const parsed = Number(environmentValue);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new RangeError("BACKTEST_REPLAY_BATCH_BYTES must be a positive safe integer.");
  }
  return parsed;
}

export function resolveReplayDirectory(explicitDirectory?: string): string {
  const configured = explicitDirectory ?? process.env.BACKTEST_REPLAY_DIRECTORY;
  if (configured !== undefined) {
    if (configured.length === 0) {
      throw new TypeError("BACKTEST_REPLAY_DIRECTORY must not be empty.");
    }
    return resolve(configured);
  }
  return resolve(import.meta.dir, "../replays");
}

export function replayFilePath(directory: string, backtestId: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/.test(backtestId)) {
    throw new TypeError("Backtest id is not safe for a replay file path.");
  }
  return join(directory, backtestId, "replay.bin");
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function replayMetadata(result: BacktestResult): ReplayMetadata {
  const baseCandles = result.candles[BASE_TIMEFRAME] ?? [];
  const strategy = result.config.strategy;
  return {
    backtestId: result.id,
    dataset: typeof result.config.dataset === "string" ? result.config.dataset : null,
    datasetPath: result.datasetPath,
    datasetHash: result.datasetHash,
    granularity: BASE_TIMEFRAME,
    range: {
      startTime: baseCandles[0]?.time ?? null,
      endTime: baseCandles.length === 0
        ? null
        : baseCandles[baseCandles.length - 1]!.time + TIMEFRAME_MS[BASE_TIMEFRAME],
      candleCount: baseCandles.length,
    },
    strategy: strategy ? { id: strategy.id, version: strategy.version } : null,
    indicators: result.indicators
      .map((indicator) => ({
        id: indicator.id,
        timeframe: indicator.timeframe,
        version: indicator.version,
        schemaVersion: indicator.schemaVersion,
        ...(indicator.outputSchema !== undefined
          ? { outputSchema: indicator.outputSchema }
          : {}),
      }))
      .sort((left, right) =>
        TIMEFRAMES.indexOf(left.timeframe) - TIMEFRAMES.indexOf(right.timeframe) ||
        compareText(left.id, right.id)
      ),
    config: { ...result.config },
    engineVersion: ENGINE_VERSION,
    persistenceSchemaVersion: PERSISTENCE_SCHEMA_VERSION,
    decisionCount: result.decisions.length,
  };
}

function sortedDecisions(decisions: readonly PersistedDecision[]): PersistedDecision[] {
  return [...decisions].sort((left, right) =>
    left.index - right.index ||
    TIMEFRAMES.indexOf(left.timeframe) - TIMEFRAMES.indexOf(right.timeframe) ||
    compareText(left.strategyId, right.strategyId) ||
    compareText(left.strategyVersion, right.strategyVersion)
  );
}

function createFrameGenerator(result: BacktestResult): Iterable<ReplayFrame> {
  const baseCandles = result.candles[BASE_TIMEFRAME] ?? [];
  const timeframeCandles = Object.fromEntries(
    TIMEFRAMES.map((timeframe) => [timeframe, result.candles[timeframe] ?? []]),
  ) as Record<Timeframe, Candle[]>;
  const outputsByTimeframe = new Map(
    TIMEFRAMES.map((timeframe) => [
      timeframe,
      result.indicators.filter((indicator) => indicator.timeframe === timeframe),
    ]),
  );
  const nextCandleIndices = new Map(TIMEFRAMES.map((timeframe) => [timeframe, 0]));
  const decisions = sortedDecisions(result.decisions);
  let decisionIndex = 0;

  function* frames(): Generator<ReplayFrame> {
    for (const baseCandle of baseCandles) {
      const cutoff = baseCandle.time + TIMEFRAME_MS[BASE_TIMEFRAME];
      const outputs = Object.fromEntries(TIMEFRAMES.map((timeframe) => {
        const bars = timeframeCandles[timeframe];
        let nextIndex = nextCandleIndices.get(timeframe)!;
        while (
          nextIndex < bars.length &&
          bars[nextIndex]!.time + TIMEFRAME_MS[timeframe] <= cutoff
        ) {
          nextIndex += 1;
        }
        nextCandleIndices.set(timeframe, nextIndex);
        const closedIndex = nextIndex - 1;
        if (closedIndex < 0) return [timeframe, null];

        const candle = bars[closedIndex]!;
        const indicators = outputsByTimeframe.get(timeframe)!;
        return [
          timeframe,
          Object.fromEntries(indicators.map((indicator) => [
            indicator.id,
            valueAtIndex(indicator.outputs, candle.index, bars.length),
          ])),
        ];
      })) as Record<Timeframe, Record<string, unknown> | null>;

      while (
        decisionIndex < decisions.length &&
        decisions[decisionIndex]!.index < baseCandle.index
      ) {
        throw new TypeError("Replay decisions are not aligned with base candles.");
      }
      const frameDecisions: PersistedDecision[] = [];
      while (
        decisionIndex < decisions.length &&
        decisions[decisionIndex]!.index === baseCandle.index
      ) {
        frameDecisions.push(decisions[decisionIndex]!);
        decisionIndex += 1;
      }

      yield {
        index: baseCandle.index,
        time: baseCandle.time,
        candle: baseCandle,
        outputs,
        decisions: frameDecisions,
        state: {
          orders: [],
          executions: [],
          balance: null,
          positions: [],
          equity: null,
          costs: null,
        },
      };
    }
    if (decisionIndex !== decisions.length) {
      throw new TypeError("Replay contains decisions beyond the base candle range.");
    }
  }

  return { [Symbol.iterator]: frames };
}

export async function persistReplayFile(
  result: BacktestResult,
  path: string,
  options: PersistReplayOptions = {},
): Promise<ReplayFileInfo> {
  const replayBatchBytes = resolveReplayBatchBytes(options.replayBatchBytes);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const writer = await createReplayWriter(path, replayMetadata(result), {
    replaceExisting: options.replaceExisting ?? true,
  });
  let batch: ReplayFrame[] = [];
  let batchBytes = 0;
  try {
    for (const frame of createFrameGenerator(result)) {
      const serialized = JSON.stringify(frame);
      if (serialized === undefined) {
        throw new TypeError("Replay frame cannot be serialized as JSON.");
      }
      const frameBytes = Buffer.byteLength(serialized);
      if (batch.length > 0 && batchBytes + frameBytes > replayBatchBytes) {
        await writer.appendBatch(batch);
        batch = [];
        batchBytes = 0;
      }
      batch.push(frame);
      batchBytes += frameBytes;
      if (batchBytes >= replayBatchBytes) {
        await writer.appendBatch(batch);
        batch = [];
        batchBytes = 0;
      }
    }
    if (batch.length > 0) await writer.appendBatch(batch);
    return await writer.finalize();
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  }
}

function isNodeError(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    (error as NodeJS.ErrnoException).code === code;
}

export async function listReplayBacktests(
  directory: string,
): Promise<PersistedBacktestSummary[]> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return [];
    throw error;
  }

  const summaries: PersistedBacktestSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/.test(entry.name)) {
      continue;
    }
    const path = replayFilePath(directory, entry.name);
    let replay: ReplayCursor<ReplayFrame> | undefined;
    try {
      const fileStat = await lstat(path);
      if (!fileStat.isFile()) continue;
      replay = await openReplay<ReplayFrame>(path);
      const metadata = replay.metadata as ReplayMetadata;
      if (metadata.backtestId !== entry.name) continue;
      const decisionCount = Number.isSafeInteger(metadata.decisionCount) &&
          metadata.decisionCount >= 0
        ? metadata.decisionCount
        : await countReplayDecisions(replay);
      summaries.push({
        id: entry.name,
        createdAt: fileStat.mtime.toISOString(),
        dataset: typeof metadata.dataset === "string"
          ? metadata.dataset
          : "Unknown dataset",
        status: "complete",
        candleCount: replay.length,
        indicatorCount: Array.isArray(metadata.indicators)
          ? metadata.indicators.length
          : 0,
        decisionCount,
      });
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) {
        // Ignore invalid/incomplete entries; they are not published replay artifacts.
      }
    } finally {
      await replay?.close().catch(() => {});
    }
  }
  return summaries.sort((left, right) =>
    right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id)
  );
}

async function countReplayDecisions(replay: ReplayCursor<ReplayFrame>): Promise<number> {
  let count = 0;
  for (let frame = await replay.next(); frame !== null; frame = await replay.next()) {
    count += frame.decisions.length;
  }
  return count;
}
