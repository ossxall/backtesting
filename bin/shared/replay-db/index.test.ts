import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createReplayWriter,
  openReplay,
  type ReplayFrame,
  type ReplayMetadata,
} from "./index.ts";

const temporaryDirectories: string[] = [];

async function temporaryPath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "replay-db-"));
  temporaryDirectories.push(directory);
  return join(directory, "replay.bin");
}

function frame(index: number, extra: object = {}): ReplayFrame {
  const price = 100 + index;
  return {
    index,
    time: index * 60_000,
    candle: {
      index,
      time: index * 60_000,
      open: price,
      high: price + 2,
      low: price - 1,
      close: price + 1,
      volume: index + 10,
    },
    outputs: { "1m": { sma: [price, null] } },
    decisions: [{ index, value: { action: "HOLD" } }],
    state: { orders: [], balance: null },
    ...extra,
  };
}

const metadata: ReplayMetadata = {
  backtestId: "test-backtest",
  dataset: "BTCUSDT",
  config: { nested: ["small", 2] },
};

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("replay writer and cursor", () => {
  test("round-trips metadata and frames over multiple batches", async () => {
    const path = await temporaryPath();
    const writer = await createReplayWriter(path, metadata, {
      indexStride: 3,
      bufferSizeBytes: 37,
    });
    await expect(readFile(path)).rejects.toThrow();
    await writer.appendBatch([frame(0), frame(1)]);
    await writer.appendBatch([frame(2), frame(3), frame(4), frame(5), frame(6)]);
    const info = await writer.finalize();
    expect(info.frameCount).toBe(7);
    expect(info.indexCount).toBe(3);

    const replay = await openReplay<ReplayFrame>(path);
    try {
      expect(replay.length).toBe(7);
      expect(replay.metadata).toEqual(metadata);
      const read: ReplayFrame[] = [];
      for (let value = await replay.next(); value; value = await replay.next()) {
        read.push(value);
      }
      expect(read).toEqual(Array.from({ length: 7 }, (_, index) => frame(index)));
    } finally {
      await replay.close();
    }
  });

  test("implements cursor boundary behavior and sparse checkpoint seeks", async () => {
    const path = await temporaryPath();
    const writer = await createReplayWriter(path, metadata, { indexStride: 4 });
    await writer.appendBatch(Array.from({ length: 10 }, (_, index) => frame(index)));
    await writer.finalize();

    const replay = await openReplay<ReplayFrame>(path);
    try {
      expect(await replay.current()).toBeNull();
      expect(await replay.prev()).toBeNull();
      expect((await replay.next())?.index).toBe(0);
      expect((await replay.seek(3))?.index).toBe(3);
      expect((await replay.seek(4))?.index).toBe(4);
      expect((await replay.seek(7))?.index).toBe(7);
      expect((await replay.current())?.index).toBe(7);
      expect((await replay.next())?.index).toBe(8);
      expect((await replay.prev())?.index).toBe(7);
      expect(await replay.seek(10)).toBeNull();
      expect(await replay.current()).toBeNull();
      expect((await replay.prev())?.index).toBe(9);
      expect((await replay.seek(0))?.index).toBe(0);
      expect(await replay.prev()).toBeNull();
      expect(await replay.prev()).toBeNull();
      await expect(replay.seek(11)).rejects.toBeInstanceOf(RangeError);
      await expect(replay.seek(-1)).rejects.toBeInstanceOf(RangeError);
      await expect(replay.seek(1.5)).rejects.toBeInstanceOf(RangeError);
      await expect(replay.seek(Number.MAX_SAFE_INTEGER + 1)).rejects.toBeInstanceOf(RangeError);
    } finally {
      await replay.close();
    }
    await expect(replay.next()).rejects.toThrow("closed");
    await expect(replay.seek(-1)).rejects.toThrow("closed");
  });

  test("supports an empty replay", async () => {
    const path = await temporaryPath();
    const writer = await createReplayWriter(path, metadata);
    const info = await writer.finalize();
    expect(info.frameCount).toBe(0);
    expect(info.indexCount).toBe(0);

    const replay = await openReplay(path);
    expect(replay.length).toBe(0);
    expect(await replay.current()).toBeNull();
    expect(await replay.next()).toBeNull();
    expect(await replay.prev()).toBeNull();
    expect(await replay.seek(0)).toBeNull();
    await replay.close();
  });

  test("preserves invocation order for concurrent append calls", async () => {
    const path = await temporaryPath();
    const writer = await createReplayWriter(path, metadata);
    await Promise.all([writer.append(frame(0)), writer.append(frame(1)), writer.append(frame(2))]);
    await writer.finalize();
    const replay = await openReplay<ReplayFrame>(path);
    try {
      expect((await replay.next())?.index).toBe(0);
      expect((await replay.next())?.index).toBe(1);
      expect((await replay.next())?.index).toBe(2);
    } finally {
      await replay.close();
    }
  });
});

describe("writer validation and atomic publication", () => {
  test("rejects malformed, non-sequential, or lossy JSON frames", async () => {
    const badValues: unknown[] = [
      { ...frame(0), index: 1 },
      { ...frame(0), candle: { ...frame(0).candle, time: 1 } },
      { ...frame(0), candle: { ...frame(0).candle, close: Number.NaN } },
      { ...frame(0), bad: undefined },
      { ...frame(0), bad: 1n },
      { ...frame(0), bad: () => undefined },
      { ...frame(0), bad: Number.POSITIVE_INFINITY },
      { ...frame(0), bad: -0 },
      { ...frame(0), bad: new Array(2) },
    ];
    for (const value of badValues) {
      const path = await temporaryPath();
      const writer = await createReplayWriter(path, metadata);
      await expect(writer.append(value as ReplayFrame)).rejects.toThrow();
      await expect(readFile(path)).rejects.toThrow();
      expect(await readdir(join(path, ".."))).toEqual([]);
      await writer.abort();
    }

    const circular = frame(0) as ReplayFrame & { circular?: unknown };
    circular.circular = circular;
    const path = await temporaryPath();
    const writer = await createReplayWriter(path, metadata);
    await expect(writer.append(circular)).rejects.toThrow("circular");
  });

  test("rejects invalid metadata before creating a temporary file", async () => {
    const path = await temporaryPath();
    await expect(createReplayWriter(path, { bad: undefined })).rejects.toThrow("not representable");
    expect(await readdir(join(path, ".."))).toEqual([]);
  });

  test("cleans up after an iterable throws and after abort", async () => {
    const path = await temporaryPath();
    const writer = await createReplayWriter(path, metadata);
    function* brokenBatch(): Iterable<ReplayFrame> {
      yield frame(0);
      throw new Error("source failed");
    }
    await expect(writer.appendBatch(brokenBatch())).rejects.toThrow("source failed");
    await writer.abort();
    await expect(readFile(path)).rejects.toThrow();
    expect(await readdir(join(path, ".."))).toEqual([]);
    await writer.abort();
  });

  test("does not overwrite unless replacement is explicitly enabled", async () => {
    const path = await temporaryPath();
    const first = await createReplayWriter(path, metadata);
    await first.append(frame(0));
    await first.finalize();

    const second = await createReplayWriter(path, metadata);
    await second.append(frame(0, { extra: "new" }));
    await expect(second.finalize()).rejects.toThrow("already exists");
    expect(await readdir(join(path, ".."))).toEqual(["replay.bin"]);

    const replacement = await createReplayWriter(path, metadata, { replaceExisting: true });
    await replacement.append(frame(0, { extra: "replacement" }));
    await replacement.finalize();
    const replay = await openReplay<ReplayFrame>(path);
    try {
      const read = await replay.next() as (ReplayFrame & { extra?: string }) | null;
      expect(read?.extra).toBe("replacement");
    } finally {
      await replay.close();
    }
  });

  test("rejects operations after finalize and makes cursor close idempotent", async () => {
    const path = await temporaryPath();
    const writer = await createReplayWriter(path, metadata);
    await writer.append(frame(0));
    await writer.finalize();
    await expect(writer.append(frame(1))).rejects.toThrow("finalized");
    await expect(writer.abort()).rejects.toThrow("finalized");

    const replay = await openReplay(path);
    await replay.close();
    await replay.close();
    await expect(replay.current()).rejects.toThrow("closed");
  });
});

describe("format validation", () => {
  test("rejects corrupt headers, indexes, truncation, and record markers", async () => {
    const originalPath = await temporaryPath();
    const writer = await createReplayWriter(originalPath, metadata, { indexStride: 1 });
    await writer.appendBatch([frame(0), frame(1), frame(2)]);
    await writer.finalize();
    const original = await readFile(originalPath);
    const directory = join(originalPath, "..");

    const badMagicPath = join(directory, "bad-magic.bin");
    const badMagic = Buffer.from(original);
    badMagic[0] = 0;
    await writeFile(badMagicPath, badMagic);
    await expect(openReplay(badMagicPath)).rejects.toThrow("magic");

    const badVersionPath = join(directory, "bad-version.bin");
    const badVersion = Buffer.from(original);
    badVersion.writeUInt16LE(2, 4);
    await writeFile(badVersionPath, badVersion);
    await expect(openReplay(badVersionPath)).rejects.toThrow("version");

    const badIndexPath = join(directory, "bad-index.bin");
    const badIndex = Buffer.from(original);
    const indexOffset = Number(badIndex.readBigUInt64LE(48));
    badIndex.writeBigUInt64LE(2n, indexOffset);
    await writeFile(badIndexPath, badIndex);
    await expect(openReplay(badIndexPath)).rejects.toThrow("frame index");

    const badIndexOffsetPath = join(directory, "bad-index-offset.bin");
    const badIndexOffset = Buffer.from(original);
    badIndexOffset.writeBigUInt64LE(BigInt(indexOffset), indexOffset + 8);
    await writeFile(badIndexOffsetPath, badIndexOffset);
    await expect(openReplay(badIndexOffsetPath)).rejects.toThrow("record offset");

    const truncatedPath = join(directory, "truncated.bin");
    await writeFile(truncatedPath, original.subarray(0, original.byteLength - 1));
    await expect(openReplay(truncatedPath)).rejects.toThrow("file length");

    const badSuffixPath = join(directory, "bad-suffix.bin");
    const badSuffix = Buffer.from(original);
    const metadataLength = Number(badSuffix.readBigUInt64LE(32));
    const firstPayloadLength = Number(badSuffix.readBigUInt64LE(64 + metadataLength));
    const suffixOffset = 64 + metadataLength + 8 + firstPayloadLength;
    badSuffix.writeBigUInt64LE(BigInt(firstPayloadLength + 1), suffixOffset);
    await writeFile(badSuffixPath, badSuffix);
    const replay = await openReplay(badSuffixPath);
    await expect(replay.next()).rejects.toThrow("prefix and suffix");
    await replay.close();
  });

  test("checks prefix lengths and JSON only when the corresponding frame is read", async () => {
    const path = await temporaryPath();
    const writer = await createReplayWriter(path, metadata, { indexStride: 2 });
    await writer.appendBatch([frame(0), frame(1), frame(2)]);
    await writer.finalize();
    const bytes = await readFile(path);
    const metadataLength = Number(bytes.readBigUInt64LE(32));
    const firstOffset = 64 + metadataLength;
    const firstPayloadLength = Number(bytes.readBigUInt64LE(firstOffset));
    const secondOffset = firstOffset + firstPayloadLength + 16;
    bytes.writeBigUInt64LE(999_999n, secondOffset);
    await writeFile(path, bytes);

    const replay = await openReplay<ReplayFrame>(path);
    try {
      expect((await replay.next())?.index).toBe(0);
      await expect(replay.next()).rejects.toThrow("exceeds the frame section");
    } finally {
      await replay.close();
    }
  });
});
