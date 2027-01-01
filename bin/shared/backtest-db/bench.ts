/*
 * Small, opt-in performance and memory benchmark for the v1 timeseries store.
 * Run with: bun run bench.ts [record-count]
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { openTimeseries, writeTimeseries, type TimeSeriesRow } from "./index.ts";

function secondsSince(start: number): number {
  return (performance.now() - start) / 1_000;
}

function percentile(samples: number[], fraction: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))]!;
}

async function* generatedRows(count: number): AsyncIterable<TimeSeriesRow> {
  const startTime = 1_700_000_000_000_000_000n;
  for (let index = 0; index < count; index += 1) {
    const price = 100 + (index % 1_000) / 100;
    yield {
      time: startTime + BigInt(index),
      open: price,
      high: price + 1,
      low: price - 1,
      close: price + 0.25,
      volume: index % 100,
    };
  }
}

async function run(): Promise<void> {
  const parsedCount = Number(Bun.argv[2] ?? 100_000);
  if (!Number.isSafeInteger(parsedCount) || parsedCount <= 0) {
    throw new RangeError("record-count must be a positive safe integer");
  }

  const directory = await mkdtemp(join(tmpdir(), "backtest-db-bench-"));
  const path = join(directory, "bench.bin");
  let reader: Awaited<ReturnType<typeof openTimeseries>> | undefined;
  try {
    const writeStart = performance.now();
    const metadata = await writeTimeseries(path, generatedRows(parsedCount));
    const writeSeconds = secondsSince(writeStart);

    const openStart = performance.now();
    reader = await openTimeseries(path);
    const openMilliseconds = (performance.now() - openStart);

    const readStart = performance.now();
    let rowsRead = 0;
    for await (const batch of reader.readBatches()) {
      rowsRead += batch.time.length;
    }
    const readSeconds = secondsSince(readStart);

    const queryCount = Math.min(1_000, parsedCount);
    const lookupLatenciesMs: number[] = [];
    for (let query = 0; query < queryCount; query += 1) {
      const rowIndex = Math.floor((query * parsedCount) / queryCount);
      const target = 1_700_000_000_000_000_000n + BigInt(rowIndex);
      const start = performance.now();
      const found = await reader.lowerBoundTime(target);
      lookupLatenciesMs.push(performance.now() - start);
      if (found !== rowIndex) {
        throw new Error(`Index lookup returned ${found}; expected ${rowIndex}`);
      }
    }

    const rssBytes = process.memoryUsage().rss;
    const resourceUsage = process.resourceUsage();
    const rowBytes = parsedCount * 48;
    console.log(
      JSON.stringify(
        {
          recordCount: parsedCount,
          fileSizeBytes: metadata.fileSizeBytes,
          write: {
            rowsPerSecond: Math.round(parsedCount / writeSeconds),
            mebibytesPerSecond: Number(
              (rowBytes / 1_048_576 / writeSeconds).toFixed(2),
            ),
            seconds: Number(writeSeconds.toFixed(3)),
          },
          open: { milliseconds: Number(openMilliseconds.toFixed(3)) },
          sequentialRead: {
            rowsRead,
            rowsPerSecond: Math.round(rowsRead / readSeconds),
            mebibytesPerSecond: Number(
              (rowBytes / 1_048_576 / readSeconds).toFixed(2),
            ),
            seconds: Number(readSeconds.toFixed(3)),
          },
          indexLookup: {
            count: queryCount,
            p50Milliseconds: Number(percentile(lookupLatenciesMs, 0.5).toFixed(4)),
            p95Milliseconds: Number(percentile(lookupLatenciesMs, 0.95).toFixed(4)),
          },
          memory: {
            rssBytesAtEnd: rssBytes,
            maxRssPlatformUnits: resourceUsage.maxRSS,
            platform: process.platform,
          },
        },
        null,
        2,
      ),
    );
  } finally {
    await reader?.close();
    await rm(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await run();
}
