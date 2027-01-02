import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFile,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createBacktestDb,
  openBacktestDb,
  type BacktestRecord,
} from "./index.ts";

const temporaryDirectories: string[] = [];

async function temporaryPath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "backtest-db-"));
  temporaryDirectories.push(directory);
  return join(directory, "backtest.bin");
}

function record(timeNs: bigint, payload: string): BacktestRecord {
  return { timeNs, payload: Buffer.from(payload) };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("backtest database records and cursors", () => {
  test("close waits for appends that were already queued", async () => {
    const path = await temporaryPath();
    const db = await createBacktestDb(path);

    const firstAppend = db.appendBatch([record(1n, "one")]);
    const secondAppend = db.appendBatch([record(2n, "two")]);
    const closing = db.close();
    const closingAgain = db.close();
    await expect(db.appendBatch([record(3n, "three")])).rejects.toThrow(
      "Backtest database is closed",
    );

    await Promise.all([firstAppend, secondAppend, closing, closingAgain]);

    const reopened = await openBacktestDb(path);
    try {
      expect(reopened.length).toBe(2n);
      expect((await reopened.last())?.record).toEqual(record(2n, "two"));
    } finally {
      await reopened.close();
    }
  });

  test("appends batches and supports exact, sequential, and bounded reads", async () => {
    const path = await temporaryPath();
    const db = await createBacktestDb(path);
    try {
      expect(db.length).toBe(0n);
      expect(await db.first()).toBeNull();
      await db.appendBatch([]);
      await db.appendBatch([
        record(10n, "a"),
        record(20n, ""),
      ]);
      await db.appendBatch([record(35n, "payload")]);

      expect(db.length).toBe(3n);
      const first = await db.first();
      const last = await db.last();
      expect(first?.record).toEqual(record(10n, "a"));
      expect(last?.record).toEqual(record(35n, "payload"));
      expect(await db.findExact(20n)).toMatchObject({
        record: record(20n, ""),
        cursor: { ordinal: 1n },
      });
      expect(await db.findExact(21n)).toBeNull();
      expect((await db.next(first!.cursor))?.record).toEqual(record(20n, ""));
      expect((await db.prev(last!.cursor))?.record).toEqual(record(20n, ""));
      expect(await db.prev(first!.cursor)).toBeNull();
      expect(await db.next(last!.cursor)).toBeNull();

      const page = await db.readBatch(first!.cursor, 10, 41);
      expect(page.records.map(({ record: value }) => value)).toEqual([
        record(10n, "a"),
        record(20n, ""),
      ]);
      expect(page.records.map(({ cursor }) => cursor.ordinal)).toEqual([0n, 1n]);
      expect(page.nextCursor?.ordinal).toBe(2n);
      const finalPage = await db.readBatch(page.nextCursor, 1, 1);
      expect(finalPage.records).toHaveLength(1);
      expect(finalPage.nextCursor).toBeNull();

      const oversizedFirst = await db.readBatch(last!.cursor, 1, 1);
      expect(oversizedFirst.records).toHaveLength(1);
      expect(oversizedFirst.records[0]?.record).toEqual(record(35n, "payload"));
      await expect(db.readBatch(first!.cursor, 0, 10)).rejects.toThrow("maxRecords");
      await expect(db.readBatch(first!.cursor, 1, 0)).rejects.toThrow("maxBytes");
    } finally {
      await db.close();
    }
  });

  test("rejects invalid batches atomically and rejects cursors from another file", async () => {
    const path = await temporaryPath();
    const db = await createBacktestDb(path);
    const other = await createBacktestDb(join(path, "..", "other.bin"));
    try {
      await db.appendBatch([record(1n, "committed")]);
      await other.appendBatch([record(1n, "other")]);
      const rejectedBatches = [
        [record(2n, "a"), record(2n, "b")],
        [record(3n, "a"), record(2n, "b")],
        [record(1n, "too old")],
        [{ timeNs: 2n, payload: new Uint8Array(16 * 1024 * 1024 + 1) }],
      ];
      for (const batch of rejectedBatches) {
        await expect(db.appendBatch(batch)).rejects.toThrow();
        expect(db.length).toBe(1n);
      }

      const foreign = await other.first();
      await expect(db.next(foreign!.cursor)).rejects.toThrow("Invalid cursor");
      await expect(db.readBatch(foreign!.cursor, 1, 100)).rejects.toThrow(
        "Invalid cursor",
      );
    } finally {
      await Promise.all([db.close(), other.close()]);
    }
  });

  test("preserves stable file cursors after reopening", async () => {
    const path = await temporaryPath();
    const db = await createBacktestDb(path);
    await db.appendBatch([record(4n, "four"), record(9n, "nine")]);
    const cursor = (await db.findExact(9n))!.cursor;
    await db.close();

    const reopened = await openBacktestDb(path);
    try {
      expect(reopened.fileId).toBe(db.fileId);
      expect((await reopened.next((await reopened.first())!.cursor))?.cursor).toEqual(
        cursor,
      );
      expect((await reopened.findExact(9n))?.record).toEqual(record(9n, "nine"));
    } finally {
      await reopened.close();
    }
  });
});

describe("recovery and index rebuild", () => {
  test("truncates an incomplete trailing batch and keeps earlier commits", async () => {
    const path = await temporaryPath();
    const db = await createBacktestDb(path);
    await db.appendBatch([record(1n, "one"), record(2n, "two")]);
    await db.close();
    const committedSize = (await stat(path)).size;
    await appendFile(path, Buffer.from("BTBS\x01\x00\x00", "ascii"));

    const recovered = await openBacktestDb(path);
    try {
      expect(recovered.length).toBe(2n);
      expect((await recovered.last())?.record).toEqual(record(2n, "two"));
      expect((await stat(path)).size).toBe(committedSize);
      await recovered.appendBatch([record(3n, "three")]);
      expect(recovered.length).toBe(3n);
      expect((await stat(path)).size).toBe(committedSize + 20 + 25 + 28);
    } finally {
      await recovered.close();
    }
  });

  test("rebuilds missing and damaged indexes from committed data", async () => {
    const path = await temporaryPath();
    const indexPath = path.replace(/\.bin$/, ".idx");
    const db = await createBacktestDb(path);
    await db.appendBatch([record(1n, "one"), record(2n, "two")]);
    await db.close();

    await rm(indexPath);
    let reopened = await openBacktestDb(path);
    try {
      expect((await reopened.findExact(2n))?.record).toEqual(record(2n, "two"));
    } finally {
      await reopened.close();
    }

    const index = await readFile(indexPath);
    index[index.length - 1] ^= 0xff;
    await writeFile(indexPath, index);
    reopened = await openBacktestDb(path);
    try {
      expect((await reopened.first())?.record).toEqual(record(1n, "one"));
      expect((await stat(indexPath)).size).toBe(index.length);
    } finally {
      await reopened.close();
    }
  });

  test("does not truncate a writer's in-progress tail when opening concurrently", async () => {
    const path = await temporaryPath();
    const db = await createBacktestDb(path);
    await db.appendBatch([record(1n, "one")]);
    await db.close();
    const committedSize = (await stat(path)).size;
    await appendFile(path, Buffer.from("BTBS\x01\x00\x00", "ascii"));
    const lockPath = `${path}.lock`;
    await writeFile(lockPath, `${process.pid}\n`);

    const concurrentReader = await openBacktestDb(path);
    try {
      expect(concurrentReader.length).toBe(1n);
      expect((await stat(path)).size).toBeGreaterThan(committedSize);
      await expect(
        concurrentReader.appendBatch([record(2n, "two")]),
      ).rejects.toThrow("writer is active");
    } finally {
      await concurrentReader.close();
      await rm(lockPath);
    }

    const recovered = await openBacktestDb(path);
    try {
      expect((await stat(path)).size).toBe(committedSize);
      expect(recovered.length).toBe(1n);
    } finally {
      await recovered.close();
    }
  });

  test("does not automatically remove an abandoned writer lock", async () => {
    const path = await temporaryPath();
    const db = await createBacktestDb(path);
    await db.appendBatch([record(1n, "one")]);
    await db.close();

    const lockPath = `${path}.lock`;
    await writeFile(lockPath, "999999999\n");

    const reader = await openBacktestDb(path);
    try {
      expect((await reader.first())?.record).toEqual(record(1n, "one"));
      await expect(reader.appendBatch([record(2n, "two")])).rejects.toThrow(
        "stale lock requires manual recovery",
      );
      expect(await readFile(lockPath, "utf8")).toBe("999999999\n");
    } finally {
      await reader.close();
      await rm(lockPath);
    }

    const recovered = await openBacktestDb(path);
    try {
      await recovered.appendBatch([record(2n, "two")]);
      expect(recovered.length).toBe(2n);
    } finally {
      await recovered.close();
    }
  });

  test("rejects a corrupt committed record checksum", async () => {
    const path = await temporaryPath();
    const db = await createBacktestDb(path);
    await db.appendBatch([record(1n, "one")]);
    await db.close();

    const data = await readFile(path);
    // Header (32), batch header (20), frame length (4), timestamp (8),
    // payload length (4), then the first payload byte.
    data[68] ^= 0xff;
    await writeFile(path, data);
    await expect(openBacktestDb(path)).rejects.toThrow(/checksum|commit/i);
  });
});
