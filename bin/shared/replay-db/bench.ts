/*
 * Opt-in performance and memory benchmark for replay-db.
 * Run with: bun run bench.ts [frame-count] [index-stride] [buffer-size-bytes]
 */

import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import {
  createReplayWriter,
  openReplay,
  type ReplayFrame,
} from "./index.ts";

function positiveArgument(value: string | undefined, fallback: number, label: string): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new RangeError(`${label} must be a positive safe integer.`);
  }
  return parsed;
}

function secondsSince(start: number): number {
  return (performance.now() - start) / 1_000;
}

function percentile(values: number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))]!;
}

function makeFrame(index: number): ReplayFrame {
  const price = 100 + (index % 10_000) / 100;
  return {
    index,
    time: 1_700_000_000_000 + index * 60_000,
    candle: {
      index,
      time: 1_700_000_000_000 + index * 60_000,
      open: price,
      high: price + 1,
      low: price - 1,
      close: price + 0.25,
      volume: index % 1_000,
    },
    outputs: {
      "1m": {
        fast: [price, price + 0.1],
        slow: [price - 0.4, price - 0.3],
      },
    },
    decisions: [{ index, value: { action: index % 2 === 0 ? "BUY" : "HOLD" } }],
    state: { orders: [], executions: [], balance: 10_000 + index / 10 },
  };
}

function* frameBatches(frameCount: number, batchSize: number) {
  for (let first = 0; first < frameCount; first += batchSize) {
    const end = Math.min(first + batchSize, frameCount);
    for (let index = first; index < end; index += 1) {
      yield makeFrame(index);
    }
  }
}

async function run(): Promise<void> {
  const frameCount = positiveArgument(Bun.argv[2], 100_000, "frame-count");
  const indexStride = positiveArgument(Bun.argv[3], 256, "index-stride");
  const bufferSizeBytes = positiveArgument(Bun.argv[4], 64 * 1024, "buffer-size-bytes");
  const directory = await mkdtemp(join(tmpdir(), "replay-db-bench-"));
  const path = join(directory, "replay.bin");
  let replay: Awaited<ReturnType<typeof openReplay<ReplayFrame>>> | undefined;

  try {
    const writer = await createReplayWriter(path, {
      benchmark: true,
      frameCount,
    }, { indexStride, bufferSizeBytes });
    const writeStart = performance.now();
    await writer.appendBatch(frameBatches(frameCount, 1_024));
    const fileInfo = await writer.finalize();
    const writeSeconds = secondsSince(writeStart);

    const openStart = performance.now();
    replay = await openReplay<ReplayFrame>(path);
    const openMilliseconds = performance.now() - openStart;

    const sequentialStart = performance.now();
    let framesRead = 0;
    for (let value = await replay.next(); value !== null; value = await replay.next()) {
      framesRead += 1;
    }
    const sequentialReadSeconds = secondsSince(sequentialStart);

    const sampleCount = Math.min(1_000, frameCount);
    const seekLatencies: number[] = [];
    const prevLatencies: number[] = [];
    const nextLatencies: number[] = [];
    for (let sample = 0; sample < sampleCount; sample += 1) {
      const index = Math.floor(((sample * 7_919) % frameCount));
      const seekStart = performance.now();
      await replay.seek(index);
      seekLatencies.push(performance.now() - seekStart);

      const prevStart = performance.now();
      await replay.prev();
      prevLatencies.push(performance.now() - prevStart);

      const nextStart = performance.now();
      await replay.next();
      nextLatencies.push(performance.now() - nextStart);
    }

    const resourceUsage = process.resourceUsage();
    const rssBytes = process.memoryUsage().rss;
    const actualFileSize = (await stat(path)).size;
    console.log(JSON.stringify({
      frameCount,
      fileSizeBytes: fileInfo.fileSizeBytes,
      actualFileSizeBytes: actualFileSize,
      indexStride,
      indexCount: fileInfo.indexCount,
      bufferSizeBytes,
      write: {
        framesPerSecond: Math.round(frameCount / writeSeconds),
        mebibytesPerSecond: Number((actualFileSize / 1_048_576 / writeSeconds).toFixed(2)),
        seconds: Number(writeSeconds.toFixed(3)),
      },
      open: { milliseconds: Number(openMilliseconds.toFixed(3)) },
      sequentialRead: {
        framesRead,
        framesPerSecond: Math.round(framesRead / sequentialReadSeconds),
        mebibytesPerSecond: Number(
          (actualFileSize / 1_048_576 / sequentialReadSeconds).toFixed(2),
        ),
        seconds: Number(sequentialReadSeconds.toFixed(3)),
      },
      cursorLatencyMilliseconds: {
        sampleCount,
        seekP50: Number(percentile(seekLatencies, 0.5).toFixed(4)),
        seekP95: Number(percentile(seekLatencies, 0.95).toFixed(4)),
        prevP50: Number(percentile(prevLatencies, 0.5).toFixed(4)),
        prevP95: Number(percentile(prevLatencies, 0.95).toFixed(4)),
        nextP50: Number(percentile(nextLatencies, 0.5).toFixed(4)),
        nextP95: Number(percentile(nextLatencies, 0.95).toFixed(4)),
      },
      memory: {
        rssBytesAtEnd: rssBytes,
        maxRssPlatformUnits: resourceUsage.maxRSS,
        platform: process.platform,
      },
    }, null, 2));
  } finally {
    await replay?.close();
    await rm(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await run();
}
