/*
 * Binary OHLCV time-series reader and writer.
 * Copyright (C) 2026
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

import { constants as bufferConstants, Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import {
  link,
  lstat,
  open,
  rename,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { pid } from "node:process";
import {
  calculateLayout,
  DATA_OFFSET,
  DEFAULT_BATCH_ROWS,
  DEFAULT_INDEX_STRIDE,
  HEADER_SIZE,
  INDEX_ENTRY_SIZE,
  RECORD_SIZE,
} from "./layout.ts";

const MAGIC = Buffer.from("BTSD", "ascii");
const FORMAT_VERSION = 1;
const SCHEMA_OHLCV = 1;
const BLOCK_ROWS = 65_536;
const MIN_INT64 = -(1n << 63n);
const MAX_INT64 = (1n << 63n) - 1n;
const MAX_CACHE_BLOCKS = 16;

export interface TimeSeriesRow {
  time: bigint;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface TimeSeriesBatch {
  startIndex: number;
  time: BigInt64Array;
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
  volume: Float64Array;
}

export interface WriteTimeseriesOptions {
  overwrite?: boolean;
  indexStride?: number;
  batchRows?: number;
}

export interface OpenTimeseriesOptions {
  /** Number of decoded data blocks retained by the LRU cache. */
  cacheBlocks?: number;
}

export interface ReadBatchesOptions {
  /** Inclusive lower time bound. */
  fromTime?: bigint;
  /** Exclusive upper time bound. */
  toTime?: bigint;
  /** Inclusive lower row index. */
  startIndex?: number;
  /** Exclusive upper row index. */
  endIndex?: number;
  /** Maximum rows in each returned batch. */
  batchRows?: number;
}

export interface TimeSeriesMetadata {
  formatVersion: number;
  recordCount: number;
  firstTime: bigint;
  lastTime: bigint;
  fileSizeBytes: number;
  indexStride: number;
  indexCount: number;
}

export interface TimeSeriesReader {
  readonly length: number;
  readonly metadata: TimeSeriesMetadata;
  readAt(index: number): Promise<TimeSeriesRow | undefined>;
  readRange(start: number, count: number): Promise<TimeSeriesBatch>;
  lowerBoundTime(timeNs: bigint): Promise<number>;
  readBatches(options?: ReadBatchesOptions): AsyncIterable<TimeSeriesBatch>;
  close(): Promise<void>;
}

interface SparseIndex {
  readonly buffer: Buffer;
  readonly count: number;
}

interface DecodedBlock extends TimeSeriesBatch {
  readonly rowCount: number;
}

function fail(message: string): Error {
  return new Error(`Invalid timeseries: ${message}`);
}

function assertPositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive safe integer`);
  }
}

function assertRangeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
}

function safeNumber(value: bigint, label: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw fail(`${label} cannot be represented safely by this runtime`);
  }
  return Number(value);
}

function checkedPosition(offset: number, length: number): number {
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    length < 0 ||
    !Number.isSafeInteger(offset + length)
  ) {
    throw new RangeError("File position is outside the safe integer range");
  }
  return offset + length;
}

async function writeAll(
  handle: FileHandle,
  buffer: Buffer,
  position: number,
): Promise<void> {
  checkedPosition(position, buffer.length);
  let written = 0;
  while (written < buffer.length) {
    const result = await handle.write(
      buffer,
      written,
      buffer.length - written,
      position + written,
    );
    if (result.bytesWritten <= 0) {
      throw new Error("Unable to make progress while writing timeseries file");
    }
    written += result.bytesWritten;
  }
}

async function readAll(
  handle: FileHandle,
  buffer: Buffer,
  position: number,
): Promise<void> {
  checkedPosition(position, buffer.length);
  let received = 0;
  while (received < buffer.length) {
    const result = await handle.read(
      buffer,
      received,
      buffer.length - received,
      position + received,
    );
    if (result.bytesRead <= 0) {
      throw fail("unexpected end of file");
    }
    received += result.bytesRead;
  }
}

function validateWriteOptions(options: WriteTimeseriesOptions): {
  indexStride: number;
  batchRows: number;
  overwrite: boolean;
} {
  const indexStride = options.indexStride ?? DEFAULT_INDEX_STRIDE;
  const batchRows = options.batchRows ?? DEFAULT_BATCH_ROWS;
  const overwrite = options.overwrite ?? false;

  if (
    !Number.isSafeInteger(indexStride) ||
    indexStride <= 0 ||
    indexStride > 0xffff_ffff
  ) {
    throw new RangeError("indexStride must be an integer from 1 to 2^32 - 1");
  }
  assertPositiveSafeInteger(batchRows, "batchRows");
  if (batchRows > Math.floor(bufferConstants.MAX_LENGTH / RECORD_SIZE)) {
    throw new RangeError("batchRows exceeds the maximum supported buffer size");
  }
  if (typeof overwrite !== "boolean") {
    throw new TypeError("overwrite must be a boolean");
  }
  return { indexStride, batchRows, overwrite };
}

function makeHeader(
  recordCount: number,
  layout: ReturnType<typeof calculateLayout>,
): Buffer {
  const header = Buffer.alloc(HEADER_SIZE);
  MAGIC.copy(header, 0);
  header.writeUInt16LE(FORMAT_VERSION, 4);
  header.writeUInt16LE(HEADER_SIZE, 6);
  header.writeUInt32LE(SCHEMA_OHLCV, 8);
  header.writeUInt32LE(0, 12);
  header.writeBigUInt64LE(BigInt(recordCount), 16);
  header.writeBigUInt64LE(BigInt(DATA_OFFSET), 24);
  header.writeBigUInt64LE(BigInt(layout.indexOffset), 32);
  header.writeBigUInt64LE(BigInt(layout.indexCount), 40);
  header.writeUInt32LE(layout.indexStride, 48);
  header.writeUInt32LE(RECORD_SIZE, 52);
  header.writeBigUInt64LE(0n, 56);
  return header;
}

async function createTemporaryFile(destination: string): Promise<{
  handle: FileHandle;
  path: string;
}> {
  const directory = dirname(destination);
  const fileName = basename(destination);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const temporaryPath = resolve(
      directory,
      `.${fileName}.${pid}.${randomBytes(8).toString("hex")}.tmp`,
    );
    try {
      const handle = await open(temporaryPath, "wx", 0o600);
      return { handle, path: temporaryPath };
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") {
        throw error;
      }
    }
  }
  throw new Error("Unable to create a unique temporary timeseries file");
}

async function assertDestinationAvailable(path: string): Promise<void> {
  try {
    await lstat(path);
    throw new Error(`Destination already exists: ${path}`);
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") {
      throw error;
    }
  }
}

/**
 * Writes a v1 OHLCV timeseries atomically. Input rows are consumed once and
 * retained only in the current write buffer and sparse checkpoint list.
 */
export async function writeTimeseries(
  path: string,
  rows: Iterable<TimeSeriesRow> | AsyncIterable<TimeSeriesRow>,
  options: WriteTimeseriesOptions = {},
): Promise<TimeSeriesMetadata> {
  if (typeof path !== "string" || path.length === 0) {
    throw new TypeError("path must be a non-empty string");
  }
  const { indexStride, batchRows, overwrite } = validateWriteOptions(options);
  const destination = resolve(path);
  if (!overwrite) {
    await assertDestinationAvailable(destination);
  }

  let handle: FileHandle | undefined;
  let temporaryPath: string | undefined;
  const checkpointTimes: bigint[] = [];
  const dataBuffer = Buffer.allocUnsafe(batchRows * RECORD_SIZE);
  let pendingRows = 0;
  let recordCount = 0;
  let firstTime: bigint | undefined;
  let lastTime: bigint | undefined;

  let previousTime: bigint | undefined;
  const flushData = async (): Promise<void> => {
    if (pendingRows === 0) return;
    const bytes = pendingRows * RECORD_SIZE;
    const offset = DATA_OFFSET + (recordCount - pendingRows) * RECORD_SIZE;
    await writeAll(handle!, dataBuffer.subarray(0, bytes), offset);
    pendingRows = 0;
  };

  try {
    const created = await createTemporaryFile(destination);
    handle = created.handle;
    temporaryPath = created.path;
    await writeAll(handle, Buffer.alloc(HEADER_SIZE), 0);

    for await (const row of rows) {
      validateRowAgainstPrevious(row, recordCount, previousTime);
      if (recordCount >= Number.MAX_SAFE_INTEGER) {
        throw new RangeError("recordCount exceeds the safe integer range");
      }

      if (recordCount % indexStride === 0) {
        checkpointTimes.push(row.time);
      }
      if (firstTime === undefined) firstTime = row.time;
      lastTime = row.time;
      previousTime = row.time;

      const offset = pendingRows * RECORD_SIZE;
      dataBuffer.writeBigInt64LE(row.time, offset);
      dataBuffer.writeDoubleLE(row.open, offset + 8);
      dataBuffer.writeDoubleLE(row.high, offset + 16);
      dataBuffer.writeDoubleLE(row.low, offset + 24);
      dataBuffer.writeDoubleLE(row.close, offset + 32);
      dataBuffer.writeDoubleLE(row.volume, offset + 40);
      pendingRows += 1;
      recordCount += 1;
      if (pendingRows === batchRows) await flushData();
    }

    if (recordCount === 0 || firstTime === undefined || lastTime === undefined) {
      throw new Error("Cannot write an empty timeseries");
    }
    await flushData();

    const layout = calculateLayout(recordCount, indexStride);
    if (checkpointTimes.length !== layout.indexCount) {
      throw new Error("Internal error while constructing sparse index");
    }
    const entriesPerChunk = Math.max(
      1,
      Math.floor(bufferConstants.MAX_LENGTH / INDEX_ENTRY_SIZE),
    );
    let writtenEntries = 0;
    while (writtenEntries < checkpointTimes.length) {
      const count = Math.min(
        entriesPerChunk,
        checkpointTimes.length - writtenEntries,
      );
      const indexBuffer = Buffer.allocUnsafe(count * INDEX_ENTRY_SIZE);
      for (let entry = 0; entry < count; entry += 1) {
        const absoluteEntry = writtenEntries + entry;
        const rowIndex = absoluteEntry * indexStride;
        const offset = entry * INDEX_ENTRY_SIZE;
        indexBuffer.writeBigInt64LE(checkpointTimes[absoluteEntry]!, offset);
        indexBuffer.writeBigUInt64LE(BigInt(rowIndex), offset + 8);
      }
      await writeAll(
        handle,
        indexBuffer,
        layout.indexOffset + writtenEntries * INDEX_ENTRY_SIZE,
      );
      writtenEntries += count;
    }

    await writeAll(handle, makeHeader(recordCount, layout), 0);
    await handle.close();
    handle = undefined;

    const completedTemporaryPath = temporaryPath;
    if (completedTemporaryPath === undefined) {
      throw new Error("Internal error: temporary file path was lost");
    }
    if (overwrite) {
      await rename(completedTemporaryPath, destination);
      temporaryPath = undefined;
    } else {
      // link() is an atomic no-replace publish, unlike rename() on POSIX.
      await link(completedTemporaryPath, destination);
      try {
        await unlink(completedTemporaryPath);
        temporaryPath = undefined;
      } catch {
        // The destination is already complete. Best-effort temporary cleanup
        // must not turn a successful publication into a reported failure.
        await unlink(completedTemporaryPath).catch(() => undefined);
        temporaryPath = undefined;
      }
    }

    return {
      formatVersion: FORMAT_VERSION,
      recordCount,
      firstTime,
      lastTime,
      fileSizeBytes: layout.fileSizeBytes,
      indexStride,
      indexCount: layout.indexCount,
    };
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Preserve the original write/source error.
      }
    }
    if (temporaryPath) {
      try {
        await unlink(temporaryPath);
      } catch {
        // Best effort: temporary files may be left behind if cleanup fails.
      }
    }
    throw error;
  }
}

function validateRowAgainstPrevious(
  row: TimeSeriesRow,
  rowIndex: number,
  previousTime: bigint | undefined,
): void {
  if (row === null || typeof row !== "object") {
    throw new TypeError(`Row ${rowIndex} must be an object`);
  }
  if (typeof row.time !== "bigint") {
    throw new TypeError(`Row ${rowIndex} time must be a bigint`);
  }
  if (row.time < MIN_INT64 || row.time > MAX_INT64) {
    throw new RangeError(`Row ${rowIndex} time is outside the signed int64 range`);
  }
  if (previousTime !== undefined && row.time <= previousTime) {
    throw new RangeError(`Row ${rowIndex} time must be strictly increasing`);
  }
  const values = [row.open, row.high, row.low, row.close, row.volume];
  if (values.some((value) => typeof value !== "number" || !Number.isFinite(value))) {
    throw new TypeError(`Row ${rowIndex} OHLCV values must be finite numbers`);
  }
  if (
    row.volume < 0 ||
    row.low > row.open ||
    row.low > row.close ||
    row.high < row.open ||
    row.high < row.close ||
    row.low > row.high
  ) {
    throw new RangeError(`Row ${rowIndex} has invalid OHLCV values`);
  }
}

function validateOpenOptions(options: OpenTimeseriesOptions): number {
  const cacheBlocks = options.cacheBlocks ?? 2;
  if (
    !Number.isSafeInteger(cacheBlocks) ||
    cacheBlocks < 0 ||
    cacheBlocks > MAX_CACHE_BLOCKS
  ) {
    throw new RangeError("cacheBlocks must be an integer from 0 to 16");
  }
  return cacheBlocks;
}

function parseHeader(header: Buffer, fileSizeBytes: number): {
  recordCount: number;
  indexStride: number;
  indexCount: number;
  indexOffset: number;
} {
  if (header.length !== HEADER_SIZE || !header.subarray(0, 4).equals(MAGIC)) {
    throw fail("bad magic or header length");
  }
  if (header.readUInt16LE(4) !== FORMAT_VERSION) {
    throw fail(`unsupported format version ${header.readUInt16LE(4)}`);
  }
  if (header.readUInt16LE(6) !== HEADER_SIZE) {
    throw fail("unsupported header size");
  }
  if (header.readUInt32LE(8) !== SCHEMA_OHLCV) {
    throw fail("unsupported schema");
  }
  if (header.readUInt32LE(12) !== 0) {
    throw fail("reserved flags must be zero");
  }
  if (header.readBigUInt64LE(24) !== BigInt(DATA_OFFSET)) {
    throw fail("invalid data offset");
  }
  if (header.readUInt32LE(52) !== RECORD_SIZE) {
    throw fail("unsupported record size");
  }
  if (header.readBigUInt64LE(56) !== 0n) {
    throw fail("reserved header field must be zero");
  }

  const recordCount = safeNumber(header.readBigUInt64LE(16), "recordCount");
  const indexOffset = safeNumber(header.readBigUInt64LE(32), "indexOffset");
  const indexCount = safeNumber(header.readBigUInt64LE(40), "indexCount");
  const indexStride = header.readUInt32LE(48);
  if (recordCount === 0) throw fail("empty datasets are not supported");
  if (indexStride === 0) throw fail("indexStride must be greater than zero");

  let layout: ReturnType<typeof calculateLayout>;
  try {
    layout = calculateLayout(recordCount, indexStride);
  } catch (error) {
    throw fail(`inconsistent size fields (${(error as Error).message})`);
  }
  if (indexOffset !== layout.indexOffset) {
    throw fail("invalid index offset");
  }
  if (indexCount !== layout.indexCount) {
    throw fail("invalid index entry count");
  }
  if (fileSizeBytes !== layout.fileSizeBytes) {
    throw fail(
      `unexpected file size: expected ${layout.fileSizeBytes}, got ${fileSizeBytes}`,
    );
  }

  return { recordCount, indexStride, indexCount, indexOffset };
}

async function readTimestamp(
  handle: FileHandle,
  rowIndex: number,
): Promise<bigint> {
  const buffer = Buffer.allocUnsafe(8);
  await readAll(handle, buffer, DATA_OFFSET + rowIndex * RECORD_SIZE);
  return buffer.readBigInt64LE(0);
}

function emptyBatch(startIndex: number): TimeSeriesBatch {
  return {
    startIndex,
    time: new BigInt64Array(0),
    open: new Float64Array(0),
    high: new Float64Array(0),
    low: new Float64Array(0),
    close: new Float64Array(0),
    volume: new Float64Array(0),
  };
}

class FileTimeseriesReader implements TimeSeriesReader {
  readonly length: number;
  readonly metadata: TimeSeriesMetadata;

  private closed = false;
  private readonly cacheLimit: number;
  private readonly index: SparseIndex;
  private readonly blocks = new Map<number, DecodedBlock>();

  constructor(
    private readonly handle: FileHandle,
    metadata: TimeSeriesMetadata,
    index: SparseIndex,
    cacheLimit: number,
  ) {
    this.length = metadata.recordCount;
    this.metadata = Object.freeze(metadata);
    this.index = index;
    this.cacheLimit = cacheLimit;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("Timeseries reader is closed");
    }
  }

  private async getBlock(blockNumber: number): Promise<DecodedBlock> {
    this.assertOpen();
    const cached = this.blocks.get(blockNumber);
    if (cached) {
      this.blocks.delete(blockNumber);
      this.blocks.set(blockNumber, cached);
      return cached;
    }

    const startIndex = blockNumber * BLOCK_ROWS;
    if (!Number.isSafeInteger(startIndex) || startIndex >= this.length) {
      throw new RangeError("Block index is outside the timeseries");
    }
    const rowCount = Math.min(BLOCK_ROWS, this.length - startIndex);
    const raw = Buffer.allocUnsafe(rowCount * RECORD_SIZE);
    await readAll(this.handle, raw, DATA_OFFSET + startIndex * RECORD_SIZE);

    const block: DecodedBlock = {
      startIndex,
      rowCount,
      time: new BigInt64Array(rowCount),
      open: new Float64Array(rowCount),
      high: new Float64Array(rowCount),
      low: new Float64Array(rowCount),
      close: new Float64Array(rowCount),
      volume: new Float64Array(rowCount),
    };
    for (let row = 0; row < rowCount; row += 1) {
      const offset = row * RECORD_SIZE;
      block.time[row] = raw.readBigInt64LE(offset);
      block.open[row] = raw.readDoubleLE(offset + 8);
      block.high[row] = raw.readDoubleLE(offset + 16);
      block.low[row] = raw.readDoubleLE(offset + 24);
      block.close[row] = raw.readDoubleLE(offset + 32);
      block.volume[row] = raw.readDoubleLE(offset + 40);
    }

    if (this.cacheLimit > 0) {
      this.blocks.set(blockNumber, block);
      while (this.blocks.size > this.cacheLimit) {
        const oldest = this.blocks.keys().next().value as number | undefined;
        if (oldest === undefined) break;
        this.blocks.delete(oldest);
      }
    }
    return block;
  }

  async readAt(index: number): Promise<TimeSeriesRow | undefined> {
    this.assertOpen();
    assertRangeInteger(index, "index");
    if (index >= this.length) return undefined;
    const block = await this.getBlock(Math.floor(index / BLOCK_ROWS));
    const offset = index - block.startIndex;
    return {
      time: block.time[offset]!,
      open: block.open[offset]!,
      high: block.high[offset]!,
      low: block.low[offset]!,
      close: block.close[offset]!,
      volume: block.volume[offset]!,
    };
  }

  async readRange(start: number, count: number): Promise<TimeSeriesBatch> {
    this.assertOpen();
    assertRangeInteger(start, "start");
    assertRangeInteger(count, "count");
    if (start > this.length) {
      throw new RangeError(`start must be between 0 and ${this.length}`);
    }
    checkedPosition(start, count);
    const actualCount = Math.min(count, this.length - start);
    if (actualCount === 0) return emptyBatch(start);

    const result: TimeSeriesBatch = {
      startIndex: start,
      time: new BigInt64Array(actualCount),
      open: new Float64Array(actualCount),
      high: new Float64Array(actualCount),
      low: new Float64Array(actualCount),
      close: new Float64Array(actualCount),
      volume: new Float64Array(actualCount),
    };
    let copied = 0;
    while (copied < actualCount) {
      const absoluteIndex = start + copied;
      const block = await this.getBlock(Math.floor(absoluteIndex / BLOCK_ROWS));
      const offset = absoluteIndex - block.startIndex;
      const countFromBlock = Math.min(actualCount - copied, block.rowCount - offset);
      result.time.set(block.time.subarray(offset, offset + countFromBlock), copied);
      result.open.set(block.open.subarray(offset, offset + countFromBlock), copied);
      result.high.set(block.high.subarray(offset, offset + countFromBlock), copied);
      result.low.set(block.low.subarray(offset, offset + countFromBlock), copied);
      result.close.set(block.close.subarray(offset, offset + countFromBlock), copied);
      result.volume.set(block.volume.subarray(offset, offset + countFromBlock), copied);
      copied += countFromBlock;
    }
    return result;
  }

  async lowerBoundTime(timeNs: bigint): Promise<number> {
    this.assertOpen();
    if (typeof timeNs !== "bigint") {
      throw new TypeError("timeNs must be a bigint");
    }
    if (timeNs <= this.metadata.firstTime) return 0;
    if (timeNs > this.metadata.lastTime) return this.length;

    let low = 0;
    let high = this.index.count;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      const checkpointTime = this.index.buffer.readBigInt64LE(
        middle * INDEX_ENTRY_SIZE,
      );
      if (checkpointTime <= timeNs) low = middle + 1;
      else high = middle;
    }
    const checkpoint = Math.max(0, low - 1);
    const checkpointRow = this.index.buffer.readBigUInt64LE(
      checkpoint * INDEX_ENTRY_SIZE + 8,
    );
    let rowIndex = safeNumber(checkpointRow, "checkpoint row index");

    while (rowIndex < this.length) {
      const blockNumber = Math.floor(rowIndex / BLOCK_ROWS);
      const block = await this.getBlock(blockNumber);
      const offset = rowIndex - block.startIndex;
      const endOffset = Math.min(
        block.rowCount,
        offset + Math.min(this.length - rowIndex, BLOCK_ROWS - offset),
      );
      for (let row = offset; row < endOffset; row += 1) {
        if (block.time[row]! >= timeNs) {
          return block.startIndex + row;
        }
      }
      rowIndex = block.startIndex + endOffset;
    }
    return this.length;
  }

  async *readBatches(
    options: ReadBatchesOptions = {},
  ): AsyncIterable<TimeSeriesBatch> {
    this.assertOpen();
    const hasTimeBounds =
      options.fromTime !== undefined || options.toTime !== undefined;
    const hasIndexBounds =
      options.startIndex !== undefined || options.endIndex !== undefined;
    if (hasTimeBounds && hasIndexBounds) {
      throw new TypeError("Time bounds and index bounds cannot be combined");
    }
    const batchRows = options.batchRows ?? DEFAULT_BATCH_ROWS;
    assertPositiveSafeInteger(batchRows, "batchRows");

    let start: number;
    let end: number;
    if (hasTimeBounds) {
      if (
        (options.fromTime !== undefined &&
          typeof options.fromTime !== "bigint") ||
        (options.toTime !== undefined && typeof options.toTime !== "bigint")
      ) {
        throw new TypeError("fromTime and toTime must be bigints");
      }
      start =
        options.fromTime === undefined
          ? 0
          : await this.lowerBoundTime(options.fromTime);
      end =
        options.toTime === undefined
          ? this.length
          : await this.lowerBoundTime(options.toTime);
    } else {
      start = options.startIndex ?? 0;
      end = options.endIndex ?? this.length;
      assertRangeInteger(start, "startIndex");
      assertRangeInteger(end, "endIndex");
      if (start > this.length || end > this.length) {
        throw new RangeError(`Index bounds must be between 0 and ${this.length}`);
      }
      if (start > end) {
        throw new RangeError("startIndex must not be greater than endIndex");
      }
    }

    for (let index = start; index < end; ) {
      const count = Math.min(batchRows, end - index);
      yield await this.readRange(index, count);
      index += count;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.blocks.clear();
    await this.handle.close();
  }
}

/**
 * Opens a v1 OHLCV timeseries and validates its header and sparse index.
 */
export async function openTimeseries(
  path: string,
  options: OpenTimeseriesOptions = {},
): Promise<TimeSeriesReader> {
  if (typeof path !== "string" || path.length === 0) {
    throw new TypeError("path must be a non-empty string");
  }
  const cacheBlocks = validateOpenOptions(options);
  const handle = await open(path, "r");
  try {
    const stat = await handle.stat();
    if (!Number.isSafeInteger(stat.size) || stat.size < HEADER_SIZE) {
      throw fail("file size is not safely representable or is truncated");
    }
    const header = Buffer.alloc(HEADER_SIZE);
    await readAll(handle, header, 0);
    const parsed = parseHeader(header, stat.size);
    const indexBytes = parsed.indexCount * INDEX_ENTRY_SIZE;
    if (
      !Number.isSafeInteger(indexBytes) ||
      indexBytes > bufferConstants.MAX_LENGTH
    ) {
      throw fail("sparse index is too large to load in this runtime");
    }
    const indexBuffer = Buffer.allocUnsafe(indexBytes);
    await readAll(handle, indexBuffer, parsed.indexOffset);

    let previousCheckpointTime: bigint | undefined;
    for (let entry = 0; entry < parsed.indexCount; entry += 1) {
      const offset = entry * INDEX_ENTRY_SIZE;
      const checkpointTime = indexBuffer.readBigInt64LE(offset);
      const checkpointRow = indexBuffer.readBigUInt64LE(offset + 8);
      const expectedRow = BigInt(entry) * BigInt(parsed.indexStride);
      if (checkpointRow !== expectedRow || checkpointRow >= BigInt(parsed.recordCount)) {
        throw fail(`invalid checkpoint row at index entry ${entry}`);
      }
      if (
        previousCheckpointTime !== undefined &&
        checkpointTime <= previousCheckpointTime
      ) {
        throw fail("checkpoint timestamps must be strictly increasing");
      }
      previousCheckpointTime = checkpointTime;
    }

    // The format does not store endpoint timestamps in the header. Read only
    // the two edge timestamps needed for metadata, never every checkpoint row.
    const firstTime = await readTimestamp(handle, 0);
    const lastTime = await readTimestamp(handle, parsed.recordCount - 1);
    if (firstTime !== indexBuffer.readBigInt64LE(0)) {
      throw fail("first index timestamp does not match the first data row");
    }
    if (parsed.recordCount > 1) {
      const lastRowIsCheckpoint =
        (parsed.recordCount - 1) % parsed.indexStride === 0;
      if (
        lastRowIsCheckpoint
          ? lastTime !== previousCheckpointTime
          : lastTime <= previousCheckpointTime!
      ) {
        throw fail("last data timestamp is inconsistent with the final checkpoint");
      }
    }
    if (
      parsed.recordCount === 1 &&
      lastTime !== firstTime
    ) {
      throw fail("single-row endpoint timestamps do not match");
    }

    const metadata: TimeSeriesMetadata = {
      formatVersion: FORMAT_VERSION,
      recordCount: parsed.recordCount,
      firstTime,
      lastTime,
      fileSizeBytes: stat.size,
      indexStride: parsed.indexStride,
      indexCount: parsed.indexCount,
    };
    return new FileTimeseriesReader(
      handle,
      metadata,
      {
        buffer: indexBuffer,
        count: parsed.indexCount,
      },
      cacheBlocks,
    );
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}
