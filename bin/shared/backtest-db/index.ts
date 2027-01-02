/*
 * Append-only timestamped backtest records.
 * Copyright (C) 2027
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 */

import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import {
  mkdir,
  open,
  readFile,
  rename,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { kill, pid } from "node:process";

const DATA_MAGIC = Buffer.from("BTDB", "ascii");
const INDEX_MAGIC = Buffer.from("BTIX", "ascii");
const BATCH_START_MAGIC = Buffer.from("BTBS", "ascii");
const BATCH_COMMIT_MAGIC = Buffer.from("BTBC", "ascii");
const FORMAT_VERSION = 1;
const DATA_HEADER_SIZE = 32;
const INDEX_HEADER_SIZE = 32;
const INDEX_ENTRY_SIZE = 24;
const BATCH_START_SIZE = 20;
const BATCH_COMMIT_SIZE = 28;
const MIN_FRAME_LENGTH = 16;
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_FRAME_LENGTH = MIN_FRAME_LENGTH + MAX_PAYLOAD_BYTES;
const MIN_INT64 = -(1n << 63n);
const MAX_INT64 = (1n << 63n) - 1n;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

const CRC32C_TABLE = new Uint32Array(256);
for (let value = 0; value < CRC32C_TABLE.length; value += 1) {
  let remainder = value;
  for (let bit = 0; bit < 8; bit += 1) {
    remainder = (remainder & 1) === 1
      ? (remainder >>> 1) ^ 0x82f63b78
      : remainder >>> 1;
  }
  CRC32C_TABLE[value] = remainder >>> 0;
}

export interface BacktestRecord {
  timeNs: bigint;
  payload: Uint8Array;
}

export interface BacktestCursor {
  /** Identifies the data file that created this cursor. */
  readonly fileId: string;
  /** Zero-based record position in that file. */
  readonly ordinal: bigint;
}

export interface LocatedBacktestRecord {
  record: BacktestRecord;
  cursor: BacktestCursor;
}

export interface ReadBatchResult {
  records: LocatedBacktestRecord[];
  /** The first record not returned, or `null` at EOF. */
  nextCursor: BacktestCursor | null;
}

export interface BacktestDatabase {
  readonly path: string;
  readonly fileId: string;
  readonly length: bigint;
  appendBatch(records: readonly BacktestRecord[]): Promise<void>;
  readBatch(
    cursor: BacktestCursor | null,
    maxRecords: number,
    maxBytes: number,
  ): Promise<ReadBatchResult>;
  findExact(timeNs: bigint): Promise<LocatedBacktestRecord | null>;
  first(): Promise<LocatedBacktestRecord | null>;
  last(): Promise<LocatedBacktestRecord | null>;
  next(cursor: BacktestCursor): Promise<LocatedBacktestRecord | null>;
  prev(cursor: BacktestCursor): Promise<LocatedBacktestRecord | null>;
  close(): Promise<void>;
}

interface IndexEntry {
  timeNs: bigint;
  recordOffset: number;
  ordinal: bigint;
}

class IncompleteBatchError extends Error {}

function invalid(message: string): Error {
  return new Error(`Invalid backtest database: ${message}`);
}

function isNodeError(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    (error as NodeJS.ErrnoException).code === code;
}

function checkedPosition(position: number, length: number): number {
  if (
    !Number.isSafeInteger(position) ||
    !Number.isSafeInteger(length) ||
    position < 0 ||
    length < 0 ||
    !Number.isSafeInteger(position + length)
  ) {
    throw new RangeError("File position exceeds the runtime's safe integer range");
  }
  return position + length;
}

function safeNumber(value: bigint, label: string): number {
  if (value < 0n || value > MAX_SAFE_BIGINT) {
    throw new RangeError(`${label} exceeds the runtime's safe integer range`);
  }
  return Number(value);
}

function assertTimeNs(timeNs: unknown): asserts timeNs is bigint {
  if (typeof timeNs !== "bigint" || timeNs < MIN_INT64 || timeNs > MAX_INT64) {
    throw new RangeError("timeNs must be a signed 64-bit integer");
  }
}

function assertPositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive safe integer`);
  }
}

class Crc32c {
  private remainder = 0xffff_ffff;

  update(bytes: Uint8Array): void {
    for (const byte of bytes) {
      this.remainder = CRC32C_TABLE[(this.remainder ^ byte) & 0xff]! ^
        (this.remainder >>> 8);
    }
  }

  digest(): number {
    return (this.remainder ^ 0xffff_ffff) >>> 0;
  }
}

function crc32c(...parts: Uint8Array[]): number {
  const checksum = new Crc32c();
  for (const part of parts) checksum.update(part);
  return checksum.digest();
}

async function writeAll(
  handle: FileHandle,
  bytes: Buffer,
  position: number,
): Promise<void> {
  checkedPosition(position, bytes.length);
  let written = 0;
  while (written < bytes.length) {
    const result = await handle.write(
      bytes,
      written,
      bytes.length - written,
      position + written,
    );
    if (result.bytesWritten <= 0) {
      throw new Error("Unable to make progress while writing backtest database");
    }
    written += result.bytesWritten;
  }
}

async function readAtMost(
  handle: FileHandle,
  length: number,
  position: number,
): Promise<Buffer> {
  checkedPosition(position, length);
  const bytes = Buffer.allocUnsafe(length);
  let received = 0;
  while (received < length) {
    const result = await handle.read(
      bytes,
      received,
      length - received,
      position + received,
    );
    if (result.bytesRead <= 0) break;
    received += result.bytesRead;
  }
  return bytes.subarray(0, received);
}

async function readAll(
  handle: FileHandle,
  length: number,
  position: number,
): Promise<Buffer> {
  const bytes = await readAtMost(handle, length, position);
  if (bytes.length !== length) throw invalid("unexpected end of file");
  return bytes;
}

function dataHeader(fileId: Buffer): Buffer {
  const header = Buffer.alloc(DATA_HEADER_SIZE);
  DATA_MAGIC.copy(header, 0);
  header.writeUInt16LE(FORMAT_VERSION, 4);
  header.writeUInt16LE(DATA_HEADER_SIZE, 6);
  fileId.copy(header, 8);
  return header;
}

function indexHeader(fileId: Buffer, count: bigint): Buffer {
  const header = Buffer.alloc(INDEX_HEADER_SIZE);
  INDEX_MAGIC.copy(header, 0);
  header.writeUInt16LE(FORMAT_VERSION, 4);
  header.writeUInt16LE(INDEX_HEADER_SIZE, 6);
  fileId.copy(header, 8);
  header.writeBigUInt64LE(count, 24);
  return header;
}

function serializeIndexEntry(entry: IndexEntry): Buffer {
  const bytes = Buffer.allocUnsafe(INDEX_ENTRY_SIZE);
  bytes.writeBigInt64LE(entry.timeNs, 0);
  bytes.writeBigUInt64LE(BigInt(entry.recordOffset), 8);
  bytes.writeBigUInt64LE(entry.ordinal, 16);
  return bytes;
}

function indexOffset(ordinal: bigint): number {
  return checkedPosition(
    INDEX_HEADER_SIZE,
    safeNumber(ordinal, "Index ordinal") * INDEX_ENTRY_SIZE,
  );
}

function sidecarPath(dataPath: string): string {
  return dataPath.endsWith(".bin")
    ? `${dataPath.slice(0, -4)}.idx`
    : `${dataPath}.idx`;
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function lockPathFor(dataPath: string): string {
  return `${dataPath}.lock`;
}

async function lockOwnerIsAlive(path: string): Promise<boolean> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return false;
    throw error;
  }
  const ownerPid = Number(contents.trim());
  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) return true;
  try {
    kill(ownerPid, 0);
    return true;
  } catch (error) {
    if (isNodeError(error, "ESRCH")) return false;
    // EPERM means that the process exists but is owned by another user.
    if (isNodeError(error, "EPERM")) return true;
    throw error;
  }
}

async function tryAcquireFileLock(path: string): Promise<FileHandle | null> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const handle = await open(path, "wx", 0o600);
      try {
        await handle.writeFile(`${pid}\n`);
        await handle.sync();
        return handle;
      } catch (error) {
        await handle.close().catch(() => {});
        await unlink(path).catch(() => {});
        throw error;
      }
    } catch (error) {
      if (!isNodeError(error, "EEXIST")) throw error;
      if (await lockOwnerIsAlive(path)) return null;
      await unlink(path).catch((unlinkError) => {
        if (!isNodeError(unlinkError, "ENOENT")) throw unlinkError;
      });
    }
  }
  return null;
}

async function acquireFileLock(path: string): Promise<FileHandle> {
  const handle = await tryAcquireFileLock(path);
  if (handle === null) {
    throw new Error("Another writer is active for this backtest database");
  }
  return handle;
}

async function releaseFileLock(path: string, handle: FileHandle): Promise<void> {
  let releaseError: unknown;
  try {
    await handle.close();
  } catch (error) {
    releaseError = error;
  }
  try {
    await unlink(path);
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) releaseError ??= error;
  }
  if (releaseError !== undefined) {
    throw new Error("Unable to release backtest database lock", {
      cause: releaseError,
    });
  }
}

class IndexRebuilder {
  private readonly tempPath: string;
  private readonly tempHandlePromise: Promise<FileHandle>;
  private existingHandle: FileHandle | undefined;
  private existingCount: bigint | undefined;
  private existingFileSize: number | undefined;
  private firstMismatch: bigint | undefined;
  private staged = Buffer.alloc(INDEX_ENTRY_SIZE * 4_096);
  private stagedEntries = 0;
  private writtenEntries = 0n;
  private committedEntries = 0n;

  private constructor(
    private readonly path: string,
    private readonly fileIdBytes: Buffer,
    tempPath: string,
    tempHandle: FileHandle,
  ) {
    this.tempPath = tempPath;
    this.tempHandlePromise = Promise.resolve(tempHandle);
  }

  static async create(
    path: string,
    fileIdBytes: Buffer,
  ): Promise<IndexRebuilder> {
    const directory = dirname(path);
    const name = basename(path);
    let tempPath = "";
    let tempHandle: FileHandle | undefined;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      tempPath = resolve(
        directory,
        `.${name}.${pid}.${randomBytes(8).toString("hex")}.tmp`,
      );
      try {
        tempHandle = await open(tempPath, "wx", 0o600);
        break;
      } catch (error) {
        if (!isNodeError(error, "EEXIST")) throw error;
      }
    }
    if (tempHandle === undefined) {
      throw new Error("Unable to create a temporary backtest index");
    }

    const rebuilder = new IndexRebuilder(
      path,
      fileIdBytes,
      tempPath,
      tempHandle,
    );
    try {
      await writeAll(
        tempHandle,
        indexHeader(fileIdBytes, 0n),
        0,
      );
      try {
        const existing = await open(path, "r");
        rebuilder.existingHandle = existing;
        const header = await readAtMost(existing, INDEX_HEADER_SIZE, 0);
        if (
          header.length !== INDEX_HEADER_SIZE ||
          !header.subarray(0, 4).equals(INDEX_MAGIC) ||
          header.readUInt16LE(4) !== FORMAT_VERSION ||
          header.readUInt16LE(6) !== INDEX_HEADER_SIZE ||
          !header.subarray(8, 24).equals(fileIdBytes)
        ) {
          rebuilder.firstMismatch = 0n;
        } else {
          rebuilder.existingCount = header.readBigUInt64LE(24);
          const stat = await existing.stat();
          rebuilder.existingFileSize = stat.size;
          if (!Number.isSafeInteger(stat.size)) {
            rebuilder.firstMismatch = 0n;
          }
        }
      } catch (error) {
        if (!isNodeError(error, "ENOENT")) throw error;
        rebuilder.firstMismatch = 0n;
      }
      return rebuilder;
    } catch (error) {
      await rebuilder.abort().catch(() => {});
      throw error;
    }
  }

  async add(entry: IndexEntry): Promise<void> {
    const bytes = serializeIndexEntry(entry);
    bytes.copy(this.staged, this.stagedEntries * INDEX_ENTRY_SIZE);
    this.stagedEntries += 1;
    if (this.stagedEntries === this.staged.length / INDEX_ENTRY_SIZE) {
      await this.flush();
    }
  }

  async commit(): Promise<void> {
    await this.flush();
    this.committedEntries = this.writtenEntries;
  }

  async rollback(): Promise<void> {
    this.stagedEntries = 0;
    this.writtenEntries = this.committedEntries;
    const handle = await this.tempHandlePromise;
    await handle.truncate(this.expectedIndexSize(this.committedEntries));
  }

  async finish(count: bigint, repairAllowed: boolean): Promise<FileHandle> {
    await this.flush();
    if (this.writtenEntries !== count || this.committedEntries !== count) {
      throw invalid("internal index record count mismatch");
    }

    const tempHandle = await this.tempHandlePromise;
    await writeAll(tempHandle, indexHeader(this.fileIdBytes, count), 0);
    const expectedSize = this.expectedIndexSize(count);
    await tempHandle.truncate(expectedSize);
    await tempHandle.sync();

    const existingIsExact = this.existingHandle !== undefined &&
      this.firstMismatch === undefined &&
      this.existingCount === count &&
      this.existingFileSize === expectedSize;
    const existingHasConfirmedPrefix = !repairAllowed &&
      this.existingHandle !== undefined &&
      (this.firstMismatch === undefined || this.firstMismatch >= count) &&
      this.existingFileSize !== undefined &&
      this.existingFileSize >= expectedSize;
    if (!repairAllowed && !existingHasConfirmedPrefix) {
      await tempHandle.close();
      await this.existingHandle?.close().catch(() => {});
      this.existingHandle = undefined;
      await unlink(this.tempPath).catch(() => {});
      throw invalid("cannot validate the index while a writer is active");
    }

    await tempHandle.close();
    if (this.existingHandle !== undefined) {
      await this.existingHandle.close();
      this.existingHandle = undefined;
    }

    if (existingIsExact || existingHasConfirmedPrefix) {
      await unlink(this.tempPath);
      return await open(this.path, "r+");
    }

    await rename(this.tempPath, this.path);
    await syncDirectory(dirname(this.path));
    return await open(this.path, "r+");
  }

  async abort(): Promise<void> {
    const handle = await this.tempHandlePromise.catch(() => undefined);
    await handle?.close().catch(() => {});
    await this.existingHandle?.close().catch(() => {});
    this.existingHandle = undefined;
    await unlink(this.tempPath).catch(() => {});
  }

  private async flush(): Promise<void> {
    if (this.stagedEntries === 0) return;
    const handle = await this.tempHandlePromise;
    const byteLength = this.stagedEntries * INDEX_ENTRY_SIZE;
    const bytes = this.staged.subarray(0, byteLength);
    const position = indexOffset(this.writtenEntries);
    await writeAll(handle, bytes, position);

    if (this.firstMismatch === undefined && this.existingHandle !== undefined) {
      const availableBytes = (this.existingFileSize ?? 0) - position;
      if (availableBytes < byteLength) {
        this.firstMismatch = this.writtenEntries +
          BigInt(Math.max(0, Math.floor(availableBytes / INDEX_ENTRY_SIZE)));
      } else {
        const oldBytes = await readAtMost(this.existingHandle, byteLength, position);
        if (oldBytes.length !== byteLength || !oldBytes.equals(bytes)) {
          this.firstMismatch = this.firstDifferentEntry(bytes, oldBytes);
        }
      }
    }
    this.writtenEntries += BigInt(this.stagedEntries);
    this.stagedEntries = 0;
  }

  private firstDifferentEntry(expected: Buffer, actual: Buffer): bigint {
    const entries = Math.ceil(Math.max(expected.length, actual.length) / INDEX_ENTRY_SIZE);
    for (let index = 0; index < entries; index += 1) {
      const start = index * INDEX_ENTRY_SIZE;
      const end = start + INDEX_ENTRY_SIZE;
      if (!expected.subarray(start, end).equals(actual.subarray(start, end))) {
        return this.writtenEntries + BigInt(index);
      }
    }
    return this.writtenEntries;
  }

  private expectedIndexSize(count: bigint): number {
    const entriesBytes = safeNumber(count, "Index record count") * INDEX_ENTRY_SIZE;
    return checkedPosition(INDEX_HEADER_SIZE, entriesBytes);
  }
}

interface ScanResult {
  fileIdBytes: Buffer;
  fileId: string;
  count: bigint;
  batchCount: bigint;
  lastTimeNs: bigint | null;
  dataEnd: number;
  dataFileSize: number;
  indexHandle: FileHandle;
}

async function scanAndRepair(
  indexPath: string,
  dataHandle: FileHandle,
  repairAllowed: boolean,
): Promise<ScanResult> {
  const stat = await dataHandle.stat();
  if (!Number.isSafeInteger(stat.size)) {
    throw invalid("data file exceeds the runtime's safe file-position range");
  }
  const fileSize = stat.size;
  if (fileSize < DATA_HEADER_SIZE) throw invalid("truncated file header");

  const header = await readAll(dataHandle, DATA_HEADER_SIZE, 0);
  if (!header.subarray(0, 4).equals(DATA_MAGIC)) {
    throw invalid("unrecognized data file magic");
  }
  if (header.readUInt16LE(4) !== FORMAT_VERSION) {
    throw invalid(`unsupported format version ${header.readUInt16LE(4)}`);
  }
  if (header.readUInt16LE(6) !== DATA_HEADER_SIZE) {
    throw invalid("invalid data header size");
  }
  if (!header.subarray(24, 32).equals(Buffer.alloc(8))) {
    throw invalid("non-zero reserved header bytes");
  }
  const fileIdBytes = Buffer.from(header.subarray(8, 24));
  const fileId = fileIdBytes.toString("hex");
  const rebuilder = await IndexRebuilder.create(indexPath, fileIdBytes);
  let count = 0n;
  let lastTimeNs: bigint | null = null;
  let position = DATA_HEADER_SIZE;
  let nextBatchId = 0n;

  try {
    while (position < fileSize) {
      const batchStartOffset = position;
      const batchHeader = await readAtMost(dataHandle, BATCH_START_SIZE, position);
      if (batchHeader.length < BATCH_START_SIZE) {
        await rebuilder.rollback();
        if (repairAllowed) {
          await dataHandle.truncate(batchStartOffset);
          await dataHandle.sync();
        }
        position = batchStartOffset;
        break;
      }
      if (!batchHeader.subarray(0, 4).equals(BATCH_START_MAGIC)) {
        throw invalid(`unexpected data at offset ${position}; expected a batch marker`);
      }
      const batchId = batchHeader.readBigUInt64LE(4);
      const expectedCount = batchHeader.readUInt32LE(12);
      const reserved = batchHeader.readUInt32LE(16);
      if (batchId !== nextBatchId) {
        throw invalid(`unexpected batch id ${batchId}; expected ${nextBatchId}`);
      }
      if (expectedCount === 0) throw invalid("empty batch marker");
      if (reserved !== 0) throw invalid("non-zero reserved batch bytes");

      const batchCrc = new Crc32c();
      batchCrc.update(batchHeader);
      let batchLength = 0n;
      let localLastTime: bigint | null = lastTimeNs;
      let recordsValid = true;
      position += BATCH_START_SIZE;

      try {
        for (let recordIndex = 0; recordIndex < expectedCount; recordIndex += 1) {
          const recordOffset = position;
          const framePrefix = await readAtMost(dataHandle, 4, position);
          if (framePrefix.length < 4) {
            throw new IncompleteBatchError("truncated record frame");
          }
          const frameLength = framePrefix.readUInt32LE(0);
          if (frameLength < MIN_FRAME_LENGTH || frameLength > MAX_FRAME_LENGTH) {
            throw invalid(`invalid record frame length at offset ${position}`);
          }
          const frame = await readAtMost(dataHandle, frameLength + 4, position);
          if (frame.length !== frameLength + 4) {
            throw new IncompleteBatchError("truncated record frame");
          }

          const payloadLength = frame.readUInt32LE(12);
          if (
            payloadLength > MAX_PAYLOAD_BYTES ||
            frameLength !== MIN_FRAME_LENGTH + payloadLength
          ) {
            throw invalid(`invalid record payload length at offset ${position}`);
          }
          const timeNs = frame.readBigInt64LE(4);
          const recordChecksum = crc32c(
            frame.subarray(4, 16 + payloadLength),
          );
          if (recordChecksum !== frame.readUInt32LE(16 + payloadLength)) {
            recordsValid = false;
          }
          if (localLastTime !== null && timeNs <= localLastTime) {
            recordsValid = false;
          }
          localLastTime = timeNs;

          batchCrc.update(frame);
          batchLength += BigInt(frame.length);
          await rebuilder.add({
            timeNs,
            recordOffset,
            ordinal: count + BigInt(recordIndex),
          });
          position += frame.length;
        }

        const commit = await readAtMost(dataHandle, BATCH_COMMIT_SIZE, position);
        if (commit.length < BATCH_COMMIT_SIZE) {
          throw new IncompleteBatchError("truncated batch commit");
        }
        if (!commit.subarray(0, 4).equals(BATCH_COMMIT_MAGIC)) {
          throw invalid(`invalid batch commit marker at offset ${position}`);
        }
        const commitId = commit.readBigUInt64LE(4);
        const commitCount = commit.readUInt32LE(12);
        const commitLength = commit.readBigUInt64LE(16);
        const storedBatchChecksum = commit.readUInt32LE(24);
        if (
          commitId !== batchId ||
          commitCount !== expectedCount ||
          commitLength !== batchLength ||
          storedBatchChecksum !== batchCrc.digest()
        ) {
          throw invalid(`batch ${batchId} commit metadata or checksum is invalid`);
        }
        if (!recordsValid) {
          throw invalid(`batch ${batchId} contains a corrupt or unordered record`);
        }

        await rebuilder.commit();
        count += BigInt(expectedCount);
        lastTimeNs = localLastTime;
        nextBatchId += 1n;
        position += BATCH_COMMIT_SIZE;
      } catch (error) {
        if (!(error instanceof IncompleteBatchError)) throw error;
        await rebuilder.rollback();
        if (repairAllowed) {
          await dataHandle.truncate(batchStartOffset);
          await dataHandle.sync();
        }
        position = batchStartOffset;
        break;
      }
    }

    const indexHandle = await rebuilder.finish(count, repairAllowed);
    return {
      fileIdBytes,
      fileId,
      count,
      batchCount: nextBatchId,
      lastTimeNs,
      dataEnd: position,
      dataFileSize: repairAllowed ? position : fileSize,
      indexHandle,
    };
  } catch (error) {
    await rebuilder.abort().catch(() => {});
    throw error;
  }
}

function makeBatchStart(batchId: bigint, count: number): Buffer {
  const header = Buffer.alloc(BATCH_START_SIZE);
  BATCH_START_MAGIC.copy(header, 0);
  header.writeBigUInt64LE(batchId, 4);
  header.writeUInt32LE(count, 12);
  return header;
}

function serializeFrame(record: BacktestRecord): Buffer {
  assertTimeNs(record.timeNs);
  if (!(record.payload instanceof Uint8Array)) {
    throw new TypeError("payload must be a Uint8Array");
  }
  if (record.payload.byteLength > MAX_PAYLOAD_BYTES) {
    throw new RangeError(`payload exceeds the ${MAX_PAYLOAD_BYTES}-byte limit`);
  }
  const payload = Buffer.from(record.payload);
  const frameLength = MIN_FRAME_LENGTH + payload.length;
  const frame = Buffer.allocUnsafe(frameLength + 4);
  frame.writeUInt32LE(frameLength, 0);
  frame.writeBigInt64LE(record.timeNs, 4);
  frame.writeUInt32LE(payload.length, 12);
  payload.copy(frame, 16);
  frame.writeUInt32LE(crc32c(frame.subarray(4, 16 + payload.length)), 16 + payload.length);
  return frame;
}

function makeBatchCommit(
  batchId: bigint,
  count: number,
  batchLength: bigint,
  checksum: number,
): Buffer {
  const commit = Buffer.alloc(BATCH_COMMIT_SIZE);
  BATCH_COMMIT_MAGIC.copy(commit, 0);
  commit.writeBigUInt64LE(batchId, 4);
  commit.writeUInt32LE(count, 12);
  commit.writeBigUInt64LE(batchLength, 16);
  commit.writeUInt32LE(checksum, 24);
  return commit;
}

class BacktestDatabaseImpl implements BacktestDatabase {
  readonly path: string;
  readonly fileId: string;
  private count: bigint;
  private batchCount: bigint;
  private lastTimeNs: bigint | null;
  private dataEnd: number;
  private dataFileSize: number;
  private dataHandle: FileHandle;
  private indexHandle: FileHandle;
  private readonly fileIdBytes: Buffer;
  private operationTail: Promise<void> = Promise.resolve();
  private closing = false;
  private closed = false;

  constructor(
    path: string,
    dataHandle: FileHandle,
    indexHandle: FileHandle,
    scan: ScanResult,
  ) {
    this.path = path;
    this.fileId = scan.fileId;
    this.fileIdBytes = scan.fileIdBytes;
    this.count = scan.count;
    this.batchCount = scan.batchCount;
    this.lastTimeNs = scan.lastTimeNs;
    this.dataEnd = scan.dataEnd;
    this.dataFileSize = scan.dataFileSize;
    this.dataHandle = dataHandle;
    this.indexHandle = indexHandle;
  }

  get length(): bigint {
    return this.count;
  }

  appendBatch(records: readonly BacktestRecord[]): Promise<void> {
    return this.enqueue(async () => {
      this.ensureOpen();
      if (!Array.isArray(records)) {
        throw new TypeError("records must be an array");
      }
      if (records.length === 0) return;
      if (records.length > 0xffff_ffff) {
        throw new RangeError("A batch cannot contain more than 2^32 - 1 records");
      }

      let previousTime = this.lastTimeNs;
      for (let index = 0; index < records.length; index += 1) {
        const record = records[index];
        if (record === undefined || typeof record !== "object" || record === null) {
          throw new TypeError(`record ${index} must be an object`);
        }
        assertTimeNs(record.timeNs);
        if (previousTime !== null && record.timeNs <= previousTime) {
          throw new RangeError(
            "record timestamps must be strictly increasing and greater than the last committed timestamp",
          );
        }
        if (!(record.payload instanceof Uint8Array)) {
          throw new TypeError(`record ${index} payload must be a Uint8Array`);
        }
        if (record.payload.byteLength > MAX_PAYLOAD_BYTES) {
          throw new RangeError(
            `record ${index} payload exceeds the ${MAX_PAYLOAD_BYTES}-byte limit`,
          );
        }
        previousTime = record.timeNs;
      }

      const lockPath = lockPathFor(this.path);
      const lock = await acquireFileLock(lockPath);
      try {
        const currentSize = (await this.dataHandle.stat()).size;
        if (currentSize !== this.dataFileSize) {
          throw new Error(
            "Backtest database changed since it was opened; reopen it before appending",
          );
        }
        const oldDataEnd = this.dataEnd;
        const oldCount = this.count;
        const oldIndexSize = checkedPosition(
          INDEX_HEADER_SIZE,
          safeNumber(oldCount, "Record count") * INDEX_ENTRY_SIZE,
        );
        const batchId = this.batchCount;
        const batchHeader = makeBatchStart(batchId, records.length);
        const batchChecksum = new Crc32c();
        batchChecksum.update(batchHeader);
        let dataPosition = oldDataEnd;
        let batchLength = 0n;
        let nextTime = this.lastTimeNs;
        let dataSynced = false;

        try {
          await this.dataHandle.truncate(oldDataEnd);
          await this.indexHandle.truncate(oldIndexSize);
          await writeAll(this.indexHandle, indexHeader(this.fileIdBytes, oldCount), 0);
          await this.indexHandle.sync();
          await writeAll(this.dataHandle, batchHeader, dataPosition);
          dataPosition += batchHeader.length;
          for (let index = 0; index < records.length; index += 1) {
            const record = records[index]!;
            if (nextTime !== null && record.timeNs <= nextTime) {
              throw new RangeError(
                "record timestamps must remain strictly increasing during append",
              );
            }
            const frame = serializeFrame(record);
            batchChecksum.update(frame);
            await writeAll(this.dataHandle, frame, dataPosition);
            await writeAll(
              this.indexHandle,
              serializeIndexEntry({
                timeNs: record.timeNs,
                recordOffset: dataPosition,
                ordinal: oldCount + BigInt(index),
              }),
              indexOffset(oldCount + BigInt(index)),
            );
            dataPosition += frame.length;
            batchLength += BigInt(frame.length);
            nextTime = record.timeNs;
          }
          await this.dataHandle.sync();
          dataSynced = true;

          const newCount = oldCount + BigInt(records.length);
          await writeAll(this.indexHandle, indexHeader(this.fileIdBytes, newCount), 0);
          await this.indexHandle.sync();

          const commit = makeBatchCommit(
            batchId,
            records.length,
            batchLength,
            batchChecksum.digest(),
          );
          await writeAll(this.dataHandle, commit, dataPosition);
          dataPosition += commit.length;
          await this.dataHandle.sync();

          this.count = newCount;
          this.batchCount += 1n;
          this.lastTimeNs = nextTime;
          this.dataEnd = dataPosition;
          this.dataFileSize = dataPosition;
        } catch (error) {
          let rollbackError: unknown;
          try {
            await this.dataHandle.truncate(oldDataEnd);
            await this.dataHandle.sync();
            this.dataFileSize = oldDataEnd;
          } catch (rollback) {
            rollbackError = rollback;
          }
          try {
            await this.indexHandle.truncate(oldIndexSize);
            await writeAll(this.indexHandle, indexHeader(this.fileIdBytes, oldCount), 0);
            await this.indexHandle.sync();
          } catch (rollback) {
            rollbackError ??= rollback;
          }
          if (rollbackError !== undefined) {
            this.closing = true;
            throw new AggregateError(
              [error, rollbackError],
              "Batch append failed and rollback could not be completed",
            );
          }
          if (!dataSynced) {
            throw new Error(`Batch append failed before data sync: ${String(error)}`, {
              cause: error,
            });
          }
          throw error;
        }
      } finally {
        await releaseFileLock(lockPath, lock);
      }
    });
  }

  async readBatch(
    cursor: BacktestCursor | null,
    maxRecords: number,
    maxBytes: number,
  ): Promise<ReadBatchResult> {
    this.ensureOpen();
    assertPositiveSafeInteger(maxRecords, "maxRecords");
    assertPositiveSafeInteger(maxBytes, "maxBytes");
    if (cursor === null) return { records: [], nextCursor: null };
    const firstOrdinal = this.validateCursor(cursor);
    const result: LocatedBacktestRecord[] = [];
    let totalBytes = 0;
    let ordinal = firstOrdinal;

    while (ordinal < this.count && result.length < maxRecords) {
      const entry = await this.readIndexEntry(ordinal);
      const frameLengthBytes = await readAll(this.dataHandle, 4, entry.recordOffset);
      const frameLength = frameLengthBytes.readUInt32LE(0);
      if (frameLength < MIN_FRAME_LENGTH || frameLength > MAX_FRAME_LENGTH) {
        throw invalid(`invalid frame at offset ${entry.recordOffset}`);
      }
      const frameSize = frameLength + 4;
      if (result.length > 0 && totalBytes + frameSize > maxBytes) break;
      const record = await this.readRecord(entry);
      result.push({ record, cursor: this.makeCursor(ordinal) });
      totalBytes += frameSize;
      ordinal += 1n;
    }

    return {
      records: result,
      nextCursor: ordinal < this.count ? this.makeCursor(ordinal) : null,
    };
  }

  async findExact(timeNs: bigint): Promise<LocatedBacktestRecord | null> {
    this.ensureOpen();
    assertTimeNs(timeNs);
    let low = 0n;
    let high = this.count;
    while (low < high) {
      const middle = (low + high) >> 1n;
      const entry = await this.readIndexEntry(middle);
      if (entry.timeNs < timeNs) low = middle + 1n;
      else high = middle;
    }
    if (low >= this.count) return null;
    const entry = await this.readIndexEntry(low);
    if (entry.timeNs !== timeNs) return null;
    return {
      record: await this.readRecord(entry),
      cursor: this.makeCursor(low),
    };
  }

  async first(): Promise<LocatedBacktestRecord | null> {
    this.ensureOpen();
    if (this.count === 0n) return null;
    return this.locate(0n);
  }

  async last(): Promise<LocatedBacktestRecord | null> {
    this.ensureOpen();
    if (this.count === 0n) return null;
    return this.locate(this.count - 1n);
  }

  async next(cursor: BacktestCursor): Promise<LocatedBacktestRecord | null> {
    this.ensureOpen();
    const ordinal = this.validateCursor(cursor) + 1n;
    return ordinal >= this.count ? null : this.locate(ordinal);
  }

  async prev(cursor: BacktestCursor): Promise<LocatedBacktestRecord | null> {
    this.ensureOpen();
    const ordinal = this.validateCursor(cursor) - 1n;
    return ordinal < 0n ? null : this.locate(ordinal);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closing = true;
    await this.operationTail;
    this.closed = true;
    await Promise.all([this.dataHandle.close(), this.indexHandle.close()]);
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.operationTail.then(operation);
    this.operationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private ensureOpen(): void {
    if (this.closed || this.closing) {
      throw new Error("Backtest database is closed");
    }
  }

  private validateCursor(cursor: BacktestCursor): bigint {
    if (
      typeof cursor !== "object" ||
      cursor === null ||
      cursor.fileId !== this.fileId ||
      typeof cursor.ordinal !== "bigint" ||
      cursor.ordinal < 0n ||
      cursor.ordinal >= this.count
    ) {
      throw new TypeError("Invalid cursor or cursor belongs to another file");
    }
    return cursor.ordinal;
  }

  private makeCursor(ordinal: bigint): BacktestCursor {
    return { fileId: this.fileId, ordinal };
  }

  private async locate(ordinal: bigint): Promise<LocatedBacktestRecord> {
    const entry = await this.readIndexEntry(ordinal);
    return {
      record: await this.readRecord(entry),
      cursor: this.makeCursor(ordinal),
    };
  }

  private async readIndexEntry(ordinal: bigint): Promise<IndexEntry> {
    if (ordinal < 0n || ordinal >= this.count) {
      throw new RangeError("Index ordinal is out of range");
    }
    const offset = indexOffset(ordinal);
    const bytes = await readAll(this.indexHandle, INDEX_ENTRY_SIZE, offset);
    const recordOffset = safeNumber(bytes.readBigUInt64LE(8), "Record offset");
    const storedOrdinal = bytes.readBigUInt64LE(16);
    if (storedOrdinal !== ordinal) throw invalid("index ordinal does not match");
    return {
      timeNs: bytes.readBigInt64LE(0),
      recordOffset,
      ordinal: storedOrdinal,
    };
  }

  private async readRecord(entry: IndexEntry): Promise<BacktestRecord> {
    const prefix = await readAll(this.dataHandle, 4, entry.recordOffset);
    const frameLength = prefix.readUInt32LE(0);
    if (frameLength < MIN_FRAME_LENGTH || frameLength > MAX_FRAME_LENGTH) {
      throw invalid(`invalid record frame at offset ${entry.recordOffset}`);
    }
    const frame = await readAll(this.dataHandle, frameLength + 4, entry.recordOffset);
    const payloadLength = frame.readUInt32LE(12);
    if (
      payloadLength > MAX_PAYLOAD_BYTES ||
      frameLength !== MIN_FRAME_LENGTH + payloadLength
    ) {
      throw invalid(`invalid payload length at offset ${entry.recordOffset}`);
    }
    const timeNs = frame.readBigInt64LE(4);
    if (timeNs !== entry.timeNs) {
      throw invalid(`index timestamp mismatch at offset ${entry.recordOffset}`);
    }
    if (
      crc32c(frame.subarray(4, 16 + payloadLength)) !==
      frame.readUInt32LE(16 + payloadLength)
    ) {
      throw invalid(`record checksum mismatch at offset ${entry.recordOffset}`);
    }
    return {
      timeNs,
      payload: Buffer.from(frame.subarray(16, 16 + payloadLength)),
    };
  }
}

/**
 * Create a new, empty database. Existing data files are never overwritten.
 */
export async function createBacktestDb(path: string): Promise<BacktestDatabase> {
  const dataPath = resolve(path);
  await mkdir(dirname(dataPath), { recursive: true, mode: 0o700 });
  const fileIdBytes = randomBytes(16);
  const handle = await open(dataPath, "wx+", 0o600);
  try {
    await writeAll(handle, dataHeader(fileIdBytes), 0);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(dataPath).catch(() => {});
    throw error;
  }
  await handle.close();
  await syncDirectory(dirname(dataPath));
  return await openBacktestDb(dataPath);
}

/**
 * Open an existing database, discard any incomplete trailing batch, and rebuild
 * its derived index if necessary.
 */
export async function openBacktestDb(path: string): Promise<BacktestDatabase> {
  const dataPath = resolve(path);
  const handle = await open(dataPath, "r+");
  let recoveryLock: FileHandle | null = null;
  try {
    recoveryLock = await tryAcquireFileLock(lockPathFor(dataPath));
    const indexPath = sidecarPath(dataPath);
    const scan = await scanAndRepair(
      indexPath,
      handle,
      recoveryLock !== null,
    );
    return new BacktestDatabaseImpl(dataPath, handle, scan.indexHandle, scan);
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  } finally {
    if (recoveryLock !== null) {
      await releaseFileLock(lockPathFor(dataPath), recoveryLock);
    }
  }
}
