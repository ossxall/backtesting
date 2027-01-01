/*
 * Binary OHLCV time-series layout helpers.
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

export const HEADER_SIZE = 64;
export const RECORD_SIZE = 48;
export const INDEX_ENTRY_SIZE = 16;
export const DEFAULT_INDEX_STRIDE = 16_384;
export const DEFAULT_BATCH_ROWS = 65_536;
export const DATA_OFFSET = HEADER_SIZE;

export interface TimeseriesLayout {
  recordCount: number;
  indexStride: number;
  indexCount: number;
  dataOffset: number;
  indexOffset: number;
  fileSizeBytes: number;
}

function assertSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${label} must be a safe integer`);
  }
}

function multiplySafe(a: number, b: number, label: string): number {
  const result = a * b;
  assertSafeInteger(result, label);
  return result;
}

function addSafe(a: number, b: number, label: string): number {
  const result = a + b;
  assertSafeInteger(result, label);
  return result;
}

export function calculateLayout(
  recordCount: number,
  indexStride: number,
): TimeseriesLayout {
  assertSafeInteger(recordCount, "recordCount");
  assertSafeInteger(indexStride, "indexStride");
  if (recordCount <= 0) {
    throw new RangeError("recordCount must be greater than zero");
  }
  if (indexStride <= 0 || indexStride > 0xffff_ffff) {
    throw new RangeError("indexStride must be an integer from 1 to 2^32 - 1");
  }

  const indexCount = Number(
    (BigInt(recordCount) + BigInt(indexStride) - 1n) / BigInt(indexStride),
  );
  assertSafeInteger(indexCount, "indexCount");
  const dataBytes = multiplySafe(recordCount, RECORD_SIZE, "data section size");
  const indexOffset = addSafe(DATA_OFFSET, dataBytes, "indexOffset");
  const indexBytes = multiplySafe(indexCount, INDEX_ENTRY_SIZE, "index size");
  const fileSizeBytes = addSafe(indexOffset, indexBytes, "file size");

  return {
    recordCount,
    indexStride,
    indexCount,
    dataOffset: DATA_OFFSET,
    indexOffset,
    fileSizeBytes,
  };
}

export function recordOffset(index: number): number {
  assertSafeInteger(index, "index");
  if (index < 0) {
    throw new RangeError("index must not be negative");
  }
  return addSafe(
    DATA_OFFSET,
    multiplySafe(index, RECORD_SIZE, "record offset"),
    "record offset",
  );
}
