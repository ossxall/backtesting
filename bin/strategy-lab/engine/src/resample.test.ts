import { describe, expect, test } from "bun:test";
import { resampleCandles } from "./resample.ts";
import { TIMEFRAMES, TIMEFRAME_MS, type Candle } from "./types.ts";

function minuteCandles(count: number, start = 0): Candle[] {
  return Array.from({ length: count }, (_, index) => {
    const value = index + 1;
    return {
      index,
      time: start + index * 60_000,
      open: value,
      high: value + 2,
      low: value - 2,
      close: value + 1,
      volume: 0.5,
    };
  });
}

describe("deterministic resampling", () => {
  test("aggregates full UTC-aligned candles with OHLCV rules", () => {
    const bars = resampleCandles(minuteCandles(60), "30m");
    expect(bars).toHaveLength(2);
    expect(bars[0]).toEqual({
      index: 0,
      time: 0,
      open: 1,
      high: 32,
      low: -1,
      close: 31,
      volume: 15,
    });
    expect(bars[1]!.time).toBe(30 * 60_000);
    expect(bars[1]!.open).toBe(31);
    expect(bars[1]!.close).toBe(61);
  });

  test("drops partial intervals and intervals with a single missing minute", () => {
    const missing = minuteCandles(60).filter((candle) => candle.time !== 12 * 60_000);
    const bars = resampleCandles(missing, "30m");
    expect(bars).toHaveLength(1);
    expect(bars[0]!.time).toBe(30 * 60_000);
    expect(resampleCandles(minuteCandles(59), "1h")).toHaveLength(0);
    expect(resampleCandles(minuteCandles(30, 60_000), "30m")).toHaveLength(0);
  });

  test("does not let a gap invalidate another complete interval", () => {
    const candles = minuteCandles(90).filter((candle) => candle.time !== 45 * 60_000);
    expect(resampleCandles(candles, "30m").map(({ time }) => time)).toEqual([
      0,
      60 * 60_000,
    ]);
  });

  test("resamples every UI timeframe using complete UTC-aligned candles", () => {
    for (const timeframe of TIMEFRAMES.filter((candidate) => candidate !== "1m")) {
      const duration = TIMEFRAME_MS[timeframe];
      const start = timeframe === "1w" ? 4 * 24 * 60 * 60_000 : 0;
      const source = minuteCandles(duration / TIMEFRAME_MS["1m"], start);
      const result = resampleCandles(source, timeframe);
      expect(result).toHaveLength(1);
      expect(result[0]!.time).toBe(start);
      expect(result[0]!.open).toBe(source[0]!.open);
      expect(result[0]!.close).toBe(source.at(-1)!.close);
    }
  });

  test("anchors weekly candles at Monday 00:00 UTC", () => {
    const monday = 4 * 24 * 60 * 60_000;
    const oneWeek = TIMEFRAME_MS["1w"] / TIMEFRAME_MS["1m"];
    const candles = minuteCandles(oneWeek + 1, monday - 60_000);
    expect(resampleCandles(candles, "1w").map(({ time }) => time)).toEqual([
      monday,
    ]);
  });
});
