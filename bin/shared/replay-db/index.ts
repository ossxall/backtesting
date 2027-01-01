/*
 * Incremental replay frame storage.
 * Copyright (C) 2027
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

import { constants as bufferConstants, Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import {
  link,
  open,
  rename,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";

const MAGIC = Buffer.from("RPDB", "ascii");
const FORMAT_VERSION = 1;
const HEADER_SIZE = 64;
const INDEX_ENTRY_SIZE = 16;
const RECORD_MARKER_SIZE = 8;
const DEFAULT_INDEX_STRIDE = 256;
const DEFAULT_BUFFER_SIZE = 64 * 1024;
const INDEX_READ_BUFFER_SIZE = 64 * 1024;
const UINT32_MAX = 0xffff_ffff;

export interface ReplayCandle {
  index: number;
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** The stable fields common to ReplayFrames produced by strategy-lab. */
export interface ReplayFrame {
  index: number;
  time: number;
  candle: ReplayCandle;
  outputs: object;
  decisions: unknown[];
  state: object;
}

/** Replay metadata is owned by the producer and stored as a JSON object. */
export type ReplayMetadata = object;

export interface CreateReplayWriterOptions {
  /** Number of frames between sparse-index checkpoints. Defaults to 256. */
  indexStride?: number;
  /** Maximum buffered file-write bytes. Defaults to 64 KiB. */
  bufferSizeBytes?: number;
  /** Atomically replace an existing destination when finalizing. */
  replaceExisting?: boolean;
}

/** Reserved for forward-compatible reader options. */
export interface OpenReplayOptions {}

export interface ReplayFileInfo {
  path: string;
  frameCount: number;
  indexCount: number;
  indexStride: number;
  indexOffset: number;
  fileSizeBytes: number;
}

export interface ReplayWriter<TFrame extends ReplayFrame = ReplayFrame> {
  append(frame: TFrame): Promise<void>;
  appendBatch(frames: Iterable<TFrame>): Promise<void>;
  finalize(): Promise<ReplayFileInfo>;
  abort(): Promise<void>;
}

export interface ReplayCursor<TFrame extends ReplayFrame = ReplayFrame> {
  readonly length: number;
  readonly metadata: ReplayMetadata;
  current(): Promise<TFrame | null>;
  next(): Promise<TFrame | null>;
  prev(): Promise<TFrame | null>;
  seek(index: number): Promise<TFrame | null>;
  close(): Promise<void>;
}

interface Header {
  indexStride: number;
  frameCount: number;
  metadataLength: number;
  framesOffset: number;
  indexOffset: number;
}

interface ReadFrameResult<TFrame extends ReplayFrame> {
  frame: TFrame;
  nextOffset: number;
}

function invalid(message: string): Error {
  return new Error(`Invalid replay: ${message}`);
}

function assertPositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive safe integer.`);
  }
}

function assertSafeAdd(left: number, right: number, label: string): number {
  const result = left + right;
  if (!Number.isSafeInteger(result)) {
    throw new RangeError(`${label} exceeds the safe file-offset range.`);
  }
  return result;
}

function safeU64(value: bigint, label: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw invalid(`${label} cannot be represented safely by this runtime.`);
  }
  return Number(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * JSON.stringify silently omits or changes several JavaScript values. Reject
 * those cases before serialization rather than writing a lossy replay.
 */
function validateJsonValue(value: unknown, path = "$", ancestors = new Set<object>()): void {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0)) {
      throw new TypeError(`${path} contains a non-finite number or negative zero.`);
    }
    return;
  }
  if (
    typeof value === "undefined" ||
    typeof value === "bigint" ||
    typeof value === "function" ||
    typeof value === "symbol"
  ) {
    throw new TypeError(`${path} is not representable in replay JSON.`);
  }
  if (typeof value !== "object") {
    throw new TypeError(`${path} is not representable in replay JSON.`);
  }

  if (ancestors.has(value)) {
    throw new TypeError(`${path} contains a circular reference.`);
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) {
        throw new TypeError(`${path} must be a regular JSON array.`);
      }
      const ownKeys = Reflect.ownKeys(value);
      if (ownKeys.some((key) => key !== "length" && (
        typeof key !== "string" ||
        !/^(0|[1-9]\d*)$/.test(key) ||
        Number(key) >= value.length
      ))) {
        throw new TypeError(`${path} has non-JSON array properties.`);
      }
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) {
          throw new TypeError(`${path}[${index}] is a sparse array entry.`);
        }
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
          throw new TypeError(`${path}[${index}] is not a JSON data property.`);
        }
        validateJsonValue(descriptor.value, `${path}[${index}]`, ancestors);
      }
      return;
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`${path} must be a plain JSON object.`);
    }
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") {
        throw new TypeError(`${path} contains a symbol property.`);
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
        throw new TypeError(`${path}.${key} is not a JSON data property.`);
      }
      validateJsonValue(descriptor.value, `${path}.${key}`, ancestors);
    }
  } finally {
    ancestors.delete(value);
  }
}

function serializeJsonObject(value: unknown, label: string): Buffer {
  if (!isRecord(value)) {
    throw new TypeError(`${label} must be a JSON object.`);
  }
  validateJsonValue(value, label);
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new TypeError(`${label} cannot be serialized as JSON.`);
  }
  return Buffer.from(serialized, "utf8");
}

function assertReplayFrame(frame: unknown, expectedIndex: number): asserts frame is ReplayFrame {
  if (!isRecord(frame)) {
    throw new TypeError("Replay frame must be a JSON object.");
  }
  validateJsonValue(frame, "frame");
  if (!Number.isSafeInteger(frame.index) || frame.index !== expectedIndex) {
    throw new RangeError(`Replay frame index must be ${expectedIndex}.`);
  }
  if (typeof frame.time !== "number" || !Number.isFinite(frame.time)) {
    throw new TypeError("Replay frame time must be finite.");
  }
  if (!isRecord(frame.candle)) {
    throw new TypeError("Replay frame candle must be an object.");
  }
  if (
    frame.candle.index !== frame.index ||
    frame.candle.time !== frame.time
  ) {
    throw new TypeError("Replay frame candle index and time must match its frame.");
  }
  if (!isRecord(frame.outputs)) {
    throw new TypeError("Replay frame outputs must be an object.");
  }
  if (!Array.isArray(frame.decisions)) {
    throw new TypeError("Replay frame decisions must be an array.");
  }
  if (!isRecord(frame.state)) {
    throw new TypeError("Replay frame state must be an object.");
  }
  for (const field of ["index", "time", "open", "high", "low", "close", "volume"]) {
    const value = frame.candle[field];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new TypeError(`Replay candle ${field} must be finite.`);
    }
  }
  if (!Number.isSafeInteger(frame.candle.index)) {
    throw new TypeError("Replay candle index must be a safe integer.");
  }
}

async function writeFully(handle: FileHandle, buffer: Buffer, position: number): Promise<void> {
  let written = 0;
  while (written < buffer.byteLength) {
    const result = await handle.write(
      buffer,
      written,
      buffer.byteLength - written,
      position + written,
    );
    if (result.bytesWritten <= 0) {
      throw new Error("Unable to make progress while writing replay data.");
    }
    written += result.bytesWritten;
  }
}

async function readFully(handle: FileHandle, buffer: Buffer, position: number): Promise<void> {
  let read = 0;
  while (read < buffer.byteLength) {
    const result = await handle.read(
      buffer,
      read,
      buffer.byteLength - read,
      position + read,
    );
    if (result.bytesRead <= 0) {
      throw invalid("unexpected end of file.");
    }
    read += result.bytesRead;
  }
}

class BufferedFileWriter {
  readonly buffer: Buffer;
  position: number;
  private bufferedBytes = 0;

  constructor(
    private readonly handle: FileHandle,
    startPosition: number,
    bufferSize: number,
  ) {
    this.position = startPosition;
    this.buffer = Buffer.allocUnsafe(bufferSize);
  }

  async write(source: Buffer): Promise<void> {
    let sourceOffset = 0;
    while (sourceOffset < source.byteLength) {
      const remaining = source.byteLength - sourceOffset;
      if (this.bufferedBytes === 0 && remaining >= this.buffer.byteLength) {
        const part = source.subarray(sourceOffset);
        await writeFully(this.handle, part, this.position);
        this.position = assertSafeAdd(this.position, part.byteLength, "Replay file");
        sourceOffset = source.byteLength;
        continue;
      }
      if (this.bufferedBytes === this.buffer.byteLength) {
        await this.flush();
      }
      const count = Math.min(
        this.buffer.byteLength - this.bufferedBytes,
        remaining,
      );
      source.copy(this.buffer, this.bufferedBytes, sourceOffset, sourceOffset + count);
      this.bufferedBytes += count;
      this.position = assertSafeAdd(this.position, count, "Replay file");
      sourceOffset += count;
    }
  }

  async flush(): Promise<void> {
    if (this.bufferedBytes === 0) return;
    const bytes = this.buffer.subarray(0, this.bufferedBytes);
    await writeFully(this.handle, bytes, this.position - this.bufferedBytes);
    this.bufferedBytes = 0;
  }
}

type WriterState = "open" | "finalized" | "aborted";

class ReplayWriterImpl<TFrame extends ReplayFrame> implements ReplayWriter<TFrame> {
  private state: WriterState = "open";
  private operationQueue: Promise<void> = Promise.resolve();
  private handle: FileHandle | undefined;
  private frameCount = 0;
  private readonly checkpointOffsets: number[] = [];
  private readonly io: BufferedFileWriter;
  private readonly prefix = Buffer.allocUnsafe(RECORD_MARKER_SIZE);
  private readonly suffix = Buffer.allocUnsafe(RECORD_MARKER_SIZE);
  private readonly indexEntry = Buffer.allocUnsafe(INDEX_ENTRY_SIZE);

  constructor(
    private readonly destinationPath: string,
    private temporaryPath: string,
    handle: FileHandle,
    private readonly metadataLength: number,
    readonly indexStride: number,
    private readonly replaceExisting: boolean,
    bufferSize: number,
    framesOffset: number,
  ) {
    this.handle = handle;
    this.io = new BufferedFileWriter(handle, framesOffset, bufferSize);
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationQueue.then(operation);
    this.operationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private assertOpen(): void {
    if (this.state !== "open") {
      throw new Error(`Replay writer is ${this.state}.`);
    }
  }

  private async cleanup(): Promise<void> {
    const handle = this.handle;
    this.handle = undefined;
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Preserve the original writer error.
      }
    }
    if (this.temporaryPath) {
      try {
        await unlink(this.temporaryPath);
      } catch (error) {
        if (!isNodeError(error, "ENOENT")) throw error;
      }
      this.temporaryPath = "";
    }
  }

  private async failAndCleanup(): Promise<void> {
    this.state = "aborted";
    try {
      await this.cleanup();
    } catch {
      // The write/serialization error is more useful to the caller.
    }
  }

  private async appendFrame(frame: TFrame): Promise<void> {
    assertReplayFrame(frame, this.frameCount);
    const serialized = JSON.stringify(frame);
    if (serialized === undefined) {
      throw new TypeError("Replay frame cannot be serialized as JSON.");
    }
    const payload = Buffer.from(serialized, "utf8");
    const recordOffset = this.io.position;
    if (this.frameCount % this.indexStride === 0) {
      this.checkpointOffsets.push(recordOffset);
    }

    this.prefix.writeBigUInt64LE(BigInt(payload.byteLength), 0);
    this.suffix.writeBigUInt64LE(BigInt(payload.byteLength), 0);
    await this.io.write(this.prefix);
    await this.io.write(payload);
    await this.io.write(this.suffix);
    this.frameCount = assertSafeAdd(this.frameCount, 1, "Replay frame count");
  }

  append(frame: TFrame): Promise<void> {
    return this.enqueue(async () => {
      this.assertOpen();
      try {
        await this.appendFrame(frame);
      } catch (error) {
        await this.failAndCleanup();
        throw error;
      }
    });
  }

  appendBatch(frames: Iterable<TFrame>): Promise<void> {
    return this.enqueue(async () => {
      this.assertOpen();
      try {
        if (frames === null || typeof frames !== "object" && typeof frames !== "function") {
          throw new TypeError("Replay frame batch must be iterable.");
        }
        const iterator = (frames as Iterable<TFrame>)[Symbol.iterator];
        if (typeof iterator !== "function") {
          throw new TypeError("Replay frame batch must be iterable.");
        }
        for (const frame of frames) {
          await this.appendFrame(frame);
        }
      } catch (error) {
        await this.failAndCleanup();
        throw error;
      }
    });
  }

  finalize(): Promise<ReplayFileInfo> {
    return this.enqueue(async () => {
      this.assertOpen();
      try {
        await this.io.flush();
        const indexOffset = this.io.position;
        for (let entry = 0; entry < this.checkpointOffsets.length; entry += 1) {
          this.indexEntry.writeBigUInt64LE(BigInt(entry * this.indexStride), 0);
          this.indexEntry.writeBigUInt64LE(BigInt(this.checkpointOffsets[entry]!), 8);
          await this.io.write(this.indexEntry);
        }
        await this.io.flush();
        const fileSizeBytes = this.io.position;

        const header = Buffer.alloc(HEADER_SIZE);
        MAGIC.copy(header, 0);
        header.writeUInt16LE(FORMAT_VERSION, 4);
        header.writeUInt16LE(HEADER_SIZE, 6);
        header.writeUInt32LE(0, 8);
        header.writeUInt32LE(this.indexStride, 12);
        header.writeBigUInt64LE(BigInt(this.frameCount), 16);
        header.writeBigUInt64LE(BigInt(HEADER_SIZE), 24);
        header.writeBigUInt64LE(BigInt(this.metadataLength), 32);
        header.writeBigUInt64LE(BigInt(HEADER_SIZE + this.metadataLength), 40);
        header.writeBigUInt64LE(BigInt(indexOffset), 48);
        header.writeUInt32LE(INDEX_ENTRY_SIZE, 56);
        header.writeUInt32LE(0, 60);
        await writeFully(this.handle!, header, 0);
        await this.handle!.sync();
        await this.handle!.close();
        this.handle = undefined;

        if (this.replaceExisting) {
          await rename(this.temporaryPath, this.destinationPath);
          this.temporaryPath = "";
        } else {
          try {
            await link(this.temporaryPath, this.destinationPath);
          } catch (error) {
            if (isNodeError(error, "EEXIST")) {
              throw new Error(`Replay destination already exists: ${this.destinationPath}`);
            }
            throw error;
          }
          try {
            await unlink(this.temporaryPath);
          } catch {
            // The final hard link is already complete and published.
          }
          this.temporaryPath = "";
        }
        this.state = "finalized";
        return {
          path: this.destinationPath,
          frameCount: this.frameCount,
          indexCount: this.checkpointOffsets.length,
          indexStride: this.indexStride,
          indexOffset,
          fileSizeBytes,
        };
      } catch (error) {
        await this.failAndCleanup();
        throw error;
      }
    });
  }

  abort(): Promise<void> {
    return this.enqueue(async () => {
      if (this.state === "aborted") return;
      if (this.state === "finalized") {
        throw new Error("Replay writer is finalized.");
      }
      this.state = "aborted";
      await this.cleanup();
    });
  }
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error &&
    (error as NodeJS.ErrnoException).code === code;
}

export async function createReplayWriter<TFrame extends ReplayFrame = ReplayFrame>(
  path: string,
  metadata: ReplayMetadata,
  options: CreateReplayWriterOptions = {},
): Promise<ReplayWriter<TFrame>> {
  if (typeof path !== "string" || path.length === 0) {
    throw new TypeError("Replay path must be a non-empty string.");
  }
  const indexStride = options.indexStride ?? DEFAULT_INDEX_STRIDE;
  assertPositiveSafeInteger(indexStride, "indexStride");
  if (indexStride > UINT32_MAX) {
    throw new RangeError(`indexStride must not exceed ${UINT32_MAX}.`);
  }
  const bufferSizeBytes = options.bufferSizeBytes ?? DEFAULT_BUFFER_SIZE;
  assertPositiveSafeInteger(bufferSizeBytes, "bufferSizeBytes");
  if (bufferSizeBytes > bufferConstants.MAX_LENGTH) {
    throw new RangeError("bufferSizeBytes exceeds the runtime buffer limit.");
  }
  if (
    options.replaceExisting !== undefined &&
    typeof options.replaceExisting !== "boolean"
  ) {
    throw new TypeError("replaceExisting must be a boolean.");
  }
  const metadataBytes = serializeJsonObject(metadata, "Replay metadata");
  const framesOffset = assertSafeAdd(HEADER_SIZE, metadataBytes.byteLength, "Replay metadata");
  const destinationPath = path;
  const parent = dirname(destinationPath);
  const temporaryPath = join(
    parent,
    `.${basename(destinationPath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  const handle = await open(temporaryPath, "wx", 0o600);
  try {
    await writeFully(handle, Buffer.alloc(HEADER_SIZE), 0);
    await writeFully(handle, metadataBytes, HEADER_SIZE);
    return new ReplayWriterImpl<TFrame>(
      destinationPath,
      temporaryPath,
      handle,
      metadataBytes.byteLength,
      indexStride,
      options.replaceExisting ?? false,
      bufferSizeBytes,
      framesOffset,
    );
  } catch (error) {
    try {
      await handle.close();
    } catch {
      // Keep the initialization error.
    }
    try {
      await unlink(temporaryPath);
    } catch {
      // Keep the initialization error.
    }
    throw error;
  }
}

function readHeader(buffer: Buffer, fileSize: number): Header {
  if (!buffer.subarray(0, 4).equals(MAGIC)) throw invalid("bad magic.");
  if (buffer.readUInt16LE(4) !== FORMAT_VERSION) {
    throw invalid(`unsupported format version ${buffer.readUInt16LE(4)}.`);
  }
  if (buffer.readUInt16LE(6) !== HEADER_SIZE) throw invalid("invalid header size.");
  if (buffer.readUInt32LE(8) !== 0) throw invalid("reserved flags are non-zero.");
  const indexStride = buffer.readUInt32LE(12);
  if (indexStride === 0) throw invalid("indexStride must be greater than zero.");
  const frameCount = safeU64(buffer.readBigUInt64LE(16), "frameCount");
  const metadataOffset = safeU64(buffer.readBigUInt64LE(24), "metadataOffset");
  const metadataLength = safeU64(buffer.readBigUInt64LE(32), "metadataLength");
  const framesOffset = safeU64(buffer.readBigUInt64LE(40), "framesOffset");
  const indexOffset = safeU64(buffer.readBigUInt64LE(48), "indexOffset");
  if (metadataOffset !== HEADER_SIZE) throw invalid("metadata offset must be 64.");
  if (buffer.readUInt32LE(56) !== INDEX_ENTRY_SIZE) {
    throw invalid("invalid index entry size.");
  }
  if (buffer.readUInt32LE(60) !== 0) throw invalid("reserved header field is non-zero.");
  const expectedFramesOffset = assertSafeAdd(HEADER_SIZE, metadataLength, "framesOffset");
  if (framesOffset !== expectedFramesOffset) {
    throw invalid("framesOffset does not follow metadata.");
  }
  if (framesOffset > fileSize || indexOffset < framesOffset || indexOffset > fileSize) {
    throw invalid("section offsets are outside the file.");
  }
  return { indexStride, frameCount, metadataLength, framesOffset, indexOffset };
}

async function readJsonObject(
  handle: FileHandle,
  offset: number,
  length: number,
  label: string,
): Promise<Record<string, unknown>> {
  if (length > bufferConstants.MAX_LENGTH) {
    throw invalid(`${label} is too large for this runtime.`);
  }
  const bytes = Buffer.alloc(length);
  if (length > 0) await readFully(handle, bytes, offset);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw invalid(`${label} is not valid UTF-8.`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw invalid(`${label} is not valid JSON.`);
  }
  if (!isRecord(value)) throw invalid(`${label} must be a JSON object.`);
  return value;
}

async function readIndex(
  handle: FileHandle,
  header: Header,
  fileSize: number,
): Promise<number[]> {
  const indexCount = Math.ceil(header.frameCount / header.indexStride);
  const expectedIndexBytes = indexCount * INDEX_ENTRY_SIZE;
  const expectedFileSize = assertSafeAdd(
    header.indexOffset,
    expectedIndexBytes,
    "Replay file size",
  );
  if (expectedFileSize !== fileSize) {
    throw invalid("file length does not match the sparse index.");
  }
  if (header.frameCount === 0 && header.indexOffset !== header.framesOffset) {
    throw invalid("an empty replay must have no frame section.");
  }

  const offsets: number[] = [];
  const chunk = Buffer.allocUnsafe(INDEX_READ_BUFFER_SIZE);
  let entryIndex = 0;
  let position = header.indexOffset;
  while (entryIndex < indexCount) {
    const entriesInChunk = Math.min(
      Math.floor(chunk.byteLength / INDEX_ENTRY_SIZE),
      indexCount - entryIndex,
    );
    const chunkBytes = entriesInChunk * INDEX_ENTRY_SIZE;
    await readFully(handle, chunk.subarray(0, chunkBytes), position);
    for (let local = 0; local < entriesInChunk; local += 1) {
      const start = local * INDEX_ENTRY_SIZE;
      const frameIndex = safeU64(
        chunk.readBigUInt64LE(start),
        `index entry ${entryIndex} frameIndex`,
      );
      const recordOffset = safeU64(
        chunk.readBigUInt64LE(start + 8),
        `index entry ${entryIndex} recordOffset`,
      );
      const expectedIndex = entryIndex * header.indexStride;
      if (frameIndex !== expectedIndex) {
        throw invalid(`index entry ${entryIndex} has an unexpected frame index.`);
      }
      if (
        recordOffset < header.framesOffset ||
        recordOffset > header.indexOffset - RECORD_MARKER_SIZE * 2 ||
        (entryIndex === 0 && recordOffset !== header.framesOffset) ||
        (offsets.length > 0 && recordOffset <= offsets[offsets.length - 1]!)
      ) {
        throw invalid(`index entry ${entryIndex} has an invalid record offset.`);
      }
      offsets.push(recordOffset);
      entryIndex += 1;
    }
    position += chunkBytes;
  }
  return offsets;
}

class ReplayCursorImpl<TFrame extends ReplayFrame> implements ReplayCursor<TFrame> {
  private position = -1;
  private cursorOffset: number;
  private nextOffset: number;
  private closed = false;

  constructor(
    private readonly handle: FileHandle,
    private readonly header: Header,
    private readonly indexOffsets: number[],
    readonly metadata: ReplayMetadata,
  ) {
    this.cursorOffset = header.framesOffset;
    this.nextOffset = header.framesOffset;
  }

  get length(): number {
    return this.header.frameCount;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Replay cursor is closed.");
  }

  private async readFrameAt(offset: number, expectedIndex: number): Promise<ReadFrameResult<TFrame>> {
    if (
      offset < this.header.framesOffset ||
      offset > this.header.indexOffset - RECORD_MARKER_SIZE * 2
    ) {
      throw invalid(`record ${expectedIndex} starts outside the frame section.`);
    }
    const prefix = Buffer.allocUnsafe(RECORD_MARKER_SIZE);
    await readFully(this.handle, prefix, offset);
    const payloadLength = safeU64(prefix.readBigUInt64LE(0), `record ${expectedIndex} length`);
    const payloadOffset = assertSafeAdd(offset, RECORD_MARKER_SIZE, "Record payload offset");
    const suffixOffset = assertSafeAdd(payloadOffset, payloadLength, "Record suffix offset");
    const nextOffset = assertSafeAdd(suffixOffset, RECORD_MARKER_SIZE, "Next record offset");
    if (nextOffset > this.header.indexOffset || payloadLength > bufferConstants.MAX_LENGTH) {
      throw invalid(`record ${expectedIndex} exceeds the frame section or runtime limits.`);
    }
    const payload = Buffer.alloc(payloadLength);
    if (payloadLength > 0) await readFully(this.handle, payload, payloadOffset);
    const suffix = Buffer.allocUnsafe(RECORD_MARKER_SIZE);
    await readFully(this.handle, suffix, suffixOffset);
    if (suffix.readBigUInt64LE(0) !== BigInt(payloadLength)) {
      throw invalid(`record ${expectedIndex} prefix and suffix lengths differ.`);
    }

    let frame: unknown;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
      frame = JSON.parse(text) as unknown;
    } catch {
      throw invalid(`record ${expectedIndex} payload is not valid UTF-8 JSON.`);
    }
    try {
      assertReplayFrame(frame, expectedIndex);
    } catch (error) {
      throw invalid(
        `record ${expectedIndex} is not a valid ReplayFrame: ${
          error instanceof Error ? error.message : "invalid frame"
        }`,
      );
    }
    return { frame: frame as TFrame, nextOffset };
  }

  /** Move over an unselected record without decoding its JSON payload. */
  private async skipRecord(offset: number, expectedIndex: number): Promise<number> {
    if (
      offset < this.header.framesOffset ||
      offset > this.header.indexOffset - RECORD_MARKER_SIZE * 2
    ) {
      throw invalid(`record ${expectedIndex} starts outside the frame section.`);
    }
    const marker = Buffer.allocUnsafe(RECORD_MARKER_SIZE);
    await readFully(this.handle, marker, offset);
    const payloadLength = safeU64(marker.readBigUInt64LE(0), `record ${expectedIndex} length`);
    const suffixOffset = assertSafeAdd(
      assertSafeAdd(offset, RECORD_MARKER_SIZE, "Record payload offset"),
      payloadLength,
      "Record suffix offset",
    );
    const nextOffset = assertSafeAdd(suffixOffset, RECORD_MARKER_SIZE, "Next record offset");
    if (nextOffset > this.header.indexOffset) {
      throw invalid(`record ${expectedIndex} exceeds the frame section.`);
    }
    await readFully(this.handle, marker, suffixOffset);
    if (marker.readBigUInt64LE(0) !== BigInt(payloadLength)) {
      throw invalid(`record ${expectedIndex} prefix and suffix lengths differ.`);
    }
    return nextOffset;
  }

  async current(): Promise<TFrame | null> {
    this.assertOpen();
    if (this.position < 0 || this.position >= this.header.frameCount) return null;
    return (await this.readFrameAt(this.cursorOffset, this.position)).frame;
  }

  async next(): Promise<TFrame | null> {
    this.assertOpen();
    if (this.position >= this.header.frameCount) return null;
    const target = this.position + 1;
    if (target >= this.header.frameCount) {
      this.position = this.header.frameCount;
      this.cursorOffset = this.header.indexOffset;
      this.nextOffset = this.header.indexOffset;
      return null;
    }
    const result = await this.readFrameAt(this.nextOffset, target);
    this.position = target;
    this.cursorOffset = this.nextOffset;
    this.nextOffset = result.nextOffset;
    return result.frame;
  }

  async prev(): Promise<TFrame | null> {
    this.assertOpen();
    if (this.position < 0) return null;
    if (this.position === 0) {
      this.position = -1;
      this.cursorOffset = this.header.framesOffset;
      this.nextOffset = this.header.framesOffset;
      return null;
    }
    const target = this.position === this.header.frameCount
      ? this.header.frameCount - 1
      : this.position - 1;
    const suffixOffset = this.cursorOffset - RECORD_MARKER_SIZE;
    if (suffixOffset < this.header.framesOffset) {
      throw invalid(`record ${target} has no trailing length marker.`);
    }
    const suffix = Buffer.allocUnsafe(RECORD_MARKER_SIZE);
    await readFully(this.handle, suffix, suffixOffset);
    const payloadLength = safeU64(suffix.readBigUInt64LE(0), `record ${target} length`);
    const recordOffset = this.cursorOffset - payloadLength - RECORD_MARKER_SIZE * 2;
    if (recordOffset < this.header.framesOffset) {
      throw invalid(`record ${target} starts outside the frame section.`);
    }
    const result = await this.readFrameAt(recordOffset, target);
    this.position = target;
    this.cursorOffset = recordOffset;
    this.nextOffset = result.nextOffset;
    return result.frame;
  }

  async seek(index: number): Promise<TFrame | null> {
    this.assertOpen();
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index > this.header.frameCount
    ) {
      throw new RangeError(`Replay index must be an integer in [0, ${this.header.frameCount}].`);
    }
    if (index === this.header.frameCount) {
      this.position = index;
      this.cursorOffset = this.header.indexOffset;
      this.nextOffset = this.header.indexOffset;
      return null;
    }

    const checkpointNumber = Math.floor(index / this.header.indexStride);
    let offset = this.indexOffsets[checkpointNumber];
    if (offset === undefined) throw invalid(`missing checkpoint for frame ${index}.`);
    const checkpointIndex = checkpointNumber * this.header.indexStride;
    for (let current = checkpointIndex; current < index; current += 1) {
      offset = await this.skipRecord(offset, current);
    }
    const result = await this.readFrameAt(offset, index);
    this.position = index;
    this.cursorOffset = offset;
    this.nextOffset = result.nextOffset;
    return result.frame;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.handle.close();
  }
}

export async function openReplay<TFrame extends ReplayFrame = ReplayFrame>(
  path: string,
  _options: OpenReplayOptions = {},
): Promise<ReplayCursor<TFrame>> {
  if (typeof path !== "string" || path.length === 0) {
    throw new TypeError("Replay path must be a non-empty string.");
  }
  const handle = await open(path, "r");
  try {
    const stat = await handle.stat();
    if (!Number.isSafeInteger(stat.size) || stat.size < HEADER_SIZE) {
      throw invalid("file is too small or its size cannot be represented safely.");
    }
    const headerBytes = Buffer.alloc(HEADER_SIZE);
    await readFully(handle, headerBytes, 0);
    const header = readHeader(headerBytes, stat.size);
    const metadata = await readJsonObject(
      handle,
      HEADER_SIZE,
      header.metadataLength,
      "metadata",
    );
    const indexOffsets = await readIndex(handle, header, stat.size);
    return new ReplayCursorImpl<TFrame>(handle, header, indexOffsets, metadata);
  } catch (error) {
    await handle.close();
    throw error;
  }
}
