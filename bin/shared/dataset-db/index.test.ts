import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openTimeseries,
  writeTimeseries,
  type TimeSeriesRow,
} from "./index.ts";
import { calculateLayout, recordOffset } from "./layout.ts";

const temporaryDirectories: string[] = [];

async function temporaryPath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "backtest-db-"));
  temporaryDirectories.push(directory);
  return join(directory, "series.bin");
}

async function drain(iterable: AsyncIterable<unknown>): Promise<void> {
  for await (const _value of iterable) {
    // Consume the iterable to trigger validation performed by the generator.
  }
}

function row(time: bigint, base = 1): TimeSeriesRow {
  return {
    time,
    open: base,
    high: base + 2,
    low: base - 1,
    close: base + 1,
    volume: base + 3,
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("timeseries round-trip and querying", () => {
  test("preserves int64 nanosecond timestamps and handles async input", async () => {
    const path = await temporaryPath();
    const start = 1_793_491_200_016_000_000n;
    const input = [
      row(start),
      row(start + 1n, 2),
      row(start + 1_000_000_000n, 3),
      row(start + 86_400_000_000_000n, 4),
      row(start + 86_400_000_000_007n, 5),
    ];
    async function* source() {
      for (const value of input) yield value;
    }

    const written = await writeTimeseries(path, source(), {
      indexStride: 2,
      batchRows: 2,
    });
    expect(written.recordCount).toBe(input.length);
    expect(written.firstTime).toBe(input[0]!.time);
    expect(written.lastTime).toBe(input.at(-1)!.time);
    expect(written.indexCount).toBe(3);

    const reader = await openTimeseries(path);
    try {
      expect(reader.length).toBe(input.length);
      expect(reader.metadata.firstTime).toBe(input[0]!.time);
      expect(reader.metadata.lastTime).toBe(input.at(-1)!.time);
      expect(await reader.readAt(1)).toEqual(input[1]);
      expect(await reader.readAt(input.length)).toBeUndefined();
      expect(await reader.lowerBoundTime(start - 1n)).toBe(0);
      expect(await reader.lowerBoundTime(start + 1n)).toBe(1);
      expect(await reader.lowerBoundTime(start + 2n)).toBe(2);
      expect(await reader.lowerBoundTime(start + 100_000_000_000_000n)).toBe(
        input.length,
      );

      const range = await reader.readRange(1, 8);
      expect(range.startIndex).toBe(1);
      expect(Array.from(range.time)).toEqual(input.slice(1).map((value) => value.time));
      expect(Array.from(range.close)).toEqual(input.slice(1).map((value) => value.close));

      const batches = [];
      for await (const batch of reader.readBatches({
        fromTime: start + 1n,
        toTime: start + 86_400_000_000_001n,
        batchRows: 2,
      })) {
        batches.push(batch);
      }
      expect(batches.map((batch) => batch.startIndex)).toEqual([1, 3]);
      expect(batches.map((batch) => Array.from(batch.time))).toEqual([
        [start + 1n, start + 1_000_000_000n],
        [start + 86_400_000_000_000n],
      ]);
    } finally {
      await reader.close();
    }
    await expect(reader.readAt(0)).rejects.toThrow("closed");
  });

  test("reads across decoded-block and sparse-index boundaries", async () => {
    const path = await temporaryPath();
    const count = 65_540;
    async function* rows() {
      for (let index = 0; index < count; index += 1) {
        yield row(BigInt(index) * 3n, (index % 10) + 1);
      }
    }
    await writeTimeseries(path, rows(), {
      indexStride: 1_000,
      batchRows: 4_096,
    });
    const reader = await openTimeseries(path, { cacheBlocks: 1 });
    try {
      const crossing = await reader.readRange(65_534, 5);
      expect(Array.from(crossing.time)).toEqual([
        65_534n * 3n,
        65_535n * 3n,
        65_536n * 3n,
        65_537n * 3n,
        65_538n * 3n,
      ]);
      expect(await reader.lowerBoundTime(65_537n * 3n + 1n)).toBe(65_538);
      const batchStarts: number[] = [];
      for await (const batch of reader.readBatches({
        startIndex: 65_534,
        endIndex: 65_540,
        batchRows: 3,
      })) {
        batchStarts.push(batch.startIndex);
      }
      expect(batchStarts).toEqual([65_534, 65_537]);
    } finally {
      await reader.close();
    }
  });

  test("validates ranges and mutually exclusive batch filters", async () => {
    const path = await temporaryPath();
    await writeTimeseries(path, [row(1n), row(2n)]);
    const reader = await openTimeseries(path, { cacheBlocks: 0 });
    try {
      await expect(reader.readAt(-1)).rejects.toThrow("index");
      await expect(reader.readRange(-1, 1)).rejects.toThrow("start");
      await expect(reader.readRange(3, 0)).rejects.toThrow("start");
      await expect(
        drain(reader.readBatches({ startIndex: 0, fromTime: 1n })),
      ).rejects.toThrow("cannot be combined");
      await expect(
        drain(reader.readBatches({ startIndex: 2, endIndex: 1 })),
      ).rejects.toThrow("greater");
      await expect(drain(reader.readBatches({ batchRows: 0 }))).rejects.toThrow(
        "batchRows",
      );
    } finally {
      await reader.close();
    }
  });
});

describe("writer validation and atomicity", () => {
  test("rejects malformed rows and empty input without publishing a file", async () => {
    const cases: Array<{
      rows: Iterable<TimeSeriesRow>;
      message: string;
    }> = [
      { rows: [], message: "empty" },
      { rows: [row(1n), row(1n)], message: "strictly increasing" },
      { rows: [row(2n), row(1n)], message: "strictly increasing" },
      { rows: [row(1n << 63n)], message: "int64" },
      { rows: [{ ...row(1n), volume: -1 }], message: "invalid OHLCV" },
      { rows: [{ ...row(1n), high: Number.NaN }], message: "finite" },
      { rows: [{ ...row(1n), low: 10 }], message: "invalid OHLCV" },
    ];
    for (const item of cases) {
      const path = await temporaryPath();
      await expect(writeTimeseries(path, item.rows)).rejects.toThrow(item.message);
      await expect(readFile(path)).rejects.toThrow();
    }
  });

  test("cleans up temporary output when the async source fails", async () => {
    const path = await temporaryPath();
    async function* brokenSource() {
      yield row(1n);
      throw new Error("source failed");
    }
    await expect(writeTimeseries(path, brokenSource())).rejects.toThrow("source failed");
    await expect(readFile(path)).rejects.toThrow();
    expect(await readdir(join(path, ".."))).toEqual([]);
  });

  test("does not overwrite unless requested", async () => {
    const path = await temporaryPath();
    await writeTimeseries(path, [row(1n)]);
    await expect(writeTimeseries(path, [row(2n)])).rejects.toThrow("already exists");
    await writeTimeseries(path, [row(2n)], { overwrite: true });
    const reader = await openTimeseries(path);
    try {
      expect(await reader.readAt(0)).toEqual(row(2n));
    } finally {
      await reader.close();
    }
  });
});

describe("format validation and large-file arithmetic", () => {
  test("rejects damaged header, index and unexpected file size", async () => {
    const originalPath = await temporaryPath();
    await writeTimeseries(originalPath, [row(1n), row(2n), row(3n)], {
      indexStride: 1,
    });
    const original = await readFile(originalPath);
    const directory = join(originalPath, "..");

    const badMagicPath = join(directory, "bad-magic.bin");
    const badMagic = Buffer.from(original);
    badMagic[0] = 0;
    await writeFile(badMagicPath, badMagic);
    await expect(openTimeseries(badMagicPath)).rejects.toThrow("magic");

    const badOffsetPath = join(directory, "bad-offset.bin");
    const badOffset = Buffer.from(original);
    badOffset.writeBigUInt64LE(65n, 24);
    await writeFile(badOffsetPath, badOffset);
    await expect(openTimeseries(badOffsetPath)).rejects.toThrow("data offset");

    const badVersionPath = join(directory, "bad-version.bin");
    const badVersion = Buffer.from(original);
    badVersion.writeUInt16LE(2, 4);
    await writeFile(badVersionPath, badVersion);
    await expect(openTimeseries(badVersionPath)).rejects.toThrow("version");

    const badFlagsPath = join(directory, "bad-flags.bin");
    const badFlags = Buffer.from(original);
    badFlags.writeUInt32LE(1, 12);
    await writeFile(badFlagsPath, badFlags);
    await expect(openTimeseries(badFlagsPath)).rejects.toThrow("flags");

    const badIndexPath = join(directory, "bad-index.bin");
    const badIndex = Buffer.from(original);
    const indexOffset = Number(badIndex.readBigUInt64LE(32));
    badIndex.writeBigUInt64LE(1n, indexOffset + 8);
    await writeFile(badIndexPath, badIndex);
    await expect(openTimeseries(badIndexPath)).rejects.toThrow("checkpoint row");

    const unsortedIndexPath = join(directory, "unsorted-index.bin");
    const unsortedIndex = Buffer.from(original);
    unsortedIndex.writeBigInt64LE(1n, indexOffset + 16);
    await writeFile(unsortedIndexPath, unsortedIndex);
    await expect(openTimeseries(unsortedIndexPath)).rejects.toThrow(
      "strictly increasing",
    );

    const extendedPath = join(directory, "extended.bin");
    await writeFile(extendedPath, Buffer.concat([original, Buffer.from([0])]));
    await expect(openTimeseries(extendedPath)).rejects.toThrow("file size");

    const truncatedPath = join(directory, "truncated.bin");
    await writeFile(truncatedPath, original.subarray(0, original.length - 1));
    await expect(openTimeseries(truncatedPath)).rejects.toThrow();
  });

  test("computes hundreds-of-gigabytes layouts without creating the file", () => {
    const layout = calculateLayout(6_250_000_000, 16_384);
    expect(layout.indexCount).toBe(Math.ceil(6_250_000_000 / 16_384));
    expect(layout.dataOffset).toBe(64);
    expect(layout.indexOffset).toBe(64 + 6_250_000_000 * 48);
    expect(layout.fileSizeBytes).toBe(
      layout.indexOffset + layout.indexCount * 16,
    );
    expect(recordOffset(6_249_999_999)).toBe(
      64 + 6_249_999_999 * 48,
    );
    expect(() => recordOffset(Number.MAX_SAFE_INTEGER)).toThrow("safe integer");
    expect(() => calculateLayout(Number.MAX_SAFE_INTEGER, 1)).toThrow(
      "safe integer",
    );
  });
});
