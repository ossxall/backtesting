import { describe, expect, test } from "bun:test";
import { validateCandles } from "./dataset.ts";

const row = (timestamp: number, patch: Record<string, unknown> = {}) => ({
  timestamp,
  open: 100,
  high: 105,
  low: 95,
  close: 101,
  volume: 2,
  ...patch,
});

describe("input candle validation", () => {
  test("preserves chronological input and assigns consecutive indices", () => {
    const candles = validateCandles([
      row(Date.UTC(2024, 0, 1, 0, 0)),
      row(Date.UTC(2024, 0, 1, 0, 1)),
    ]);
    expect(candles.map(({ index }) => index)).toEqual([0, 1]);
  });

  test("rejects empty, unordered, duplicated, and unaligned input", () => {
    expect(() => validateCandles([])).toThrow("empty");
    expect(() => validateCandles([row(60_000), row(0)])).toThrow("chronological");
    expect(() => validateCandles([row(0), row(0)])).toThrow("chronological");
    expect(() => validateCandles([row(1)])).toThrow("align");
    expect(() => validateCandles([row(0), row(120_000)])).toThrow("consecutive one-minute");
  });

  test("rejects null prices and invalid OHLCV", () => {
    expect(() => validateCandles([row(0, { close: null })])).toThrow("close");
    expect(() => validateCandles([row(0, { high: 90 })])).toThrow("OHLC");
    expect(() => validateCandles([row(0, { volume: -1 })])).toThrow("non-negative");
    expect(() => validateCandles([row(0, { volume: Infinity })])).toThrow("finite");
  });
});
