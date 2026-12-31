import { describe, expect, test } from "bun:test";
import { parseDeclaredIndicators } from "./dependencies.ts";

describe("declared indicator dependencies", () => {
  test("normalizes declarations while preserving exact codeId/timeframe pairs", () => {
    expect(parseDeclaredIndicators([
      { codeId: "RSI_v1", timeframes: ["1h", "30m"] },
    ])).toEqual([{ codeId: "RSI_v1", timeframes: ["1h", "30m"] }]);
  });

  test("rejects invalid formats and case-insensitive duplicate codeIds", () => {
    expect(() => parseDeclaredIndicators([{ codeId: "bad key", timeframes: ["1m"] }]))
      .toThrow("codeId is invalid");
    expect(() => parseDeclaredIndicators([
      { codeId: "RSI_v1", timeframes: ["1m"] },
      { codeId: "rsi_V1", timeframes: ["1h"] },
    ])).toThrow("Duplicate declared codeId");
  });
});
