import { describe, expect, test } from "bun:test";
import {
  CODE_ID_PATTERN,
  isSupportedCodeId,
  parseDeclaredIndicators,
} from "./dependencies.ts";

describe("declared indicator dependencies", () => {
  test("new codeIds use uppercase letters, digits, and internal underscores only", () => {
    for (const codeId of ["A", "RSI_V1", "A__B9", "A".repeat(120)]) {
      expect(CODE_ID_PATTERN.test(codeId)).toBe(true);
    }
    for (const codeId of [
      "",
      "_RSI",
      "RSI_",
      "rsi_v1",
      "RSI-V1",
      "RSI.V1",
      "A".repeat(121),
      "RSI_V1\n",
    ]) {
      expect(CODE_ID_PATTERN.test(codeId)).toBe(false);
    }
  });

  test("keeps previously published IDs readable as legacy", () => {
    expect(isSupportedCodeId("legacy_2d9bfdfb-54d8-4eb6-87d1-1dc4a1766da1")).toBe(true);
    expect(isSupportedCodeId("RSI_v1")).toBe(true);
    expect(parseDeclaredIndicators([
      { codeId: "RSI_v1", timeframes: ["1m"] },
    ])).toEqual([{ codeId: "RSI_v1", timeframes: ["1m"] }]);
  });

  test("normalizes declarations while preserving exact codeId/timeframe pairs", () => {
    expect(parseDeclaredIndicators([
      { codeId: "RSI_V1", timeframes: ["1h", "30m"] },
    ])).toEqual([{ codeId: "RSI_V1", timeframes: ["1h", "30m"] }]);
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
