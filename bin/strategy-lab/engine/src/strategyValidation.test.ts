import { describe, expect, test } from "bun:test";
import type { StrategyValidationRequest } from "./backtestRequest.ts";
import { validateStrategySource } from "./strategyValidation.ts";

function request(source: string): StrategyValidationRequest {
  return {
    timeframes: ["1m"],
    indicators: { "1m": [] },
    strategy: { source },
  };
}

describe("static strategy validation", () => {
  test("accepts a synchronous handler with a contextually typed decision", async () => {
    const result = await validateStrategySource(
      request(`const onTimeframeClose = {
  "1m": ({ candle }) => candle.close > candle.open
    ? { action: "BUY" }
    : undefined,
};`),
      new Map(),
    );
    expect(result.valid).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });

  test("rejects undeclared timeframes, imports, and dynamic execution without running them", async () => {
    let executed = false;
    const source = [
      `type Marker = "😀";`,
      `import "${"data:text/javascript,globalThis.wasExecuted=true"}";`,
      "const onTimeframeClose = {",
      `  "4h": () => { ${"globalThis.executed = true;"} },`,
      "};",
    ].join("\n");
    const result = await validateStrategySource({
      timeframes: ["1m", "15m"],
      indicators: { "1m": [], "15m": [] },
      strategy: { source },
    }, new Map());
    executed ||= (globalThis as Record<string, unknown>).wasExecuted === true;
    expect(result.valid).toBe(false);
    expect(executed).toBe(false);
    expect(result.diagnostics.map(({ code }) => code)).toContain("STRATEGY_IMPORT_NOT_ALLOWED");
    expect(result.diagnostics.map(({ code }) => code)).toContain("STRATEGY_HANDLER_TIMEFRAME_NOT_DECLARED");
    expect(result.diagnostics.map(({ code }) => code)).toContain("STRATEGY_DYNAMIC_EXECUTION_NOT_ALLOWED");
    const handlerOffset = source.indexOf('"4h"');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: "STRATEGY_HANDLER_TIMEFRAME_NOT_DECLARED",
      start: handlerOffset,
      end: handlerOffset + 4,
    }));
  });

  test("rejects computed constructor access used for dynamic execution", async () => {
    const result = await validateStrategySource(
      request(`const onTimeframeClose = {
  "1m": () => (() => undefined)["constructor"]("return 1")(),
};`),
      new Map(),
    );
    expect(result.valid).toBe(false);
    expect(result.diagnostics.map(({ code }) => code)).toContain(
      "STRATEGY_DYNAMIC_EXECUTION_NOT_ALLOWED",
    );
  });

  test("rejects triple-slash library references outside the fixed compiler environment", async () => {
    const result = await validateStrategySource(
      request(`/// <reference lib="dom" />
const onTimeframeClose = { "1m": () => undefined };`),
      new Map(),
    );
    expect(result.valid).toBe(false);
    expect(result.diagnostics.map(({ code }) => code)).toContain(
      "STRATEGY_TYPE_REFERENCE_NOT_ALLOWED",
    );
  });

  test("reports type errors and handler suggestions as structured UTF-16 ranges", async () => {
    const source = [
      `type Marker = "😀";`,
      `const onTimeframeClose = { "1m": ({ candle }) => candle.close() };`,
    ].join("\n");
    const result = await validateStrategySource({
      timeframes: ["1m", "15m"],
      indicators: { "1m": [], "15m": [] },
      strategy: { source },
    }, new Map());
    expect(result.valid).toBe(false);
    expect(result.diagnostics.some((diagnostic) => diagnostic.code.startsWith("TS"))).toBe(true);
    expect(result.diagnostics.some((diagnostic) =>
      diagnostic.severity === "info" &&
      diagnostic.code === "STRATEGY_HANDLER_TIMEFRAME_SUGGESTION"
    )).toBe(true);
    expect(result.diagnostics.every((diagnostic) =>
      diagnostic.start >= 0 &&
      diagnostic.end >= diagnostic.start &&
      diagnostic.end <= source.length
    )).toBe(true);
    const callOffset = source.indexOf("candle.close()");
    expect(result.diagnostics.some((diagnostic) =>
      diagnostic.code.startsWith("TS") &&
      diagnostic.start >= callOffset &&
      diagnostic.start < callOffset + "candle.close()".length
    )).toBe(true);
  });

  test("publishes only selected timeframe codeIds and nullable series output types", async () => {
    const indicatorId = "a2f12410-ef8b-45c2-b648-796eb4da14a3";
    const contract = {
      id: indicatorId,
      codeId: "RSI_V1",
      contractTs: "not read as declarations",
      sha256: "a".repeat(64),
      contractSchemaVersion: 1,
    };
    const baseRequest = {
      timeframes: ["1m"] as ["1m"],
      indicators: { "1m": [indicatorId] },
    };
    const unavailableCodeId = await validateStrategySource({
      ...baseRequest,
      strategy: {
        source: `const onTimeframeClose = {
  "1m": ({ indicators }) => indicators.get("EMA_V1"),
};`,
      },
    }, new Map([[indicatorId, contract]]));
    expect(unavailableCodeId.valid).toBe(false);
    expect(unavailableCodeId.diagnostics.some((diagnostic) => diagnostic.code === "TS2345")).toBe(true);

    const wrongCrossTimeframeCodeId = await validateStrategySource({
      ...baseRequest,
      strategy: {
        source: `const onTimeframeClose = {
  "1m": ({ timeframes }) => timeframes.get("15m")?.indicators.get("RSI_V1"),
};`,
      },
    }, new Map([[indicatorId, contract]]));
    expect(wrongCrossTimeframeCodeId.valid).toBe(false);
    expect(wrongCrossTimeframeCodeId.diagnostics.some((diagnostic) =>
      diagnostic.code === "TS2345"
    )).toBe(true);

    const nullableOutput = await validateStrategySource({
      ...baseRequest,
      strategy: {
        source: `const onTimeframeClose = {
  "1m": ({ indicators }) => {
    const snapshot = indicators.get("RSI_V1");
    if (!snapshot?.current) return;
    const value: number = snapshot.current.rsi;
    return value > 0 ? { action: "BUY" } : undefined;
  },
};`,
      },
    }, new Map([[indicatorId, contract]]));
    expect(nullableOutput.valid).toBe(false);
    expect(nullableOutput.diagnostics.some((diagnostic) => diagnostic.code === "TS2322")).toBe(true);
  });

  test("accepts direct snapshot access for a selected indicator", async () => {
    const indicatorId = "a2f12410-ef8b-45c2-b648-796eb4da14a3";
    const contract = {
      id: indicatorId,
      codeId: "RSI_FINAL_V1",
      contractTs: "not read as declarations",
      sha256: "a".repeat(64),
      contractSchemaVersion: 1,
    };
    const result = await validateStrategySource({
      timeframes: ["1m"],
      indicators: { "1m": [indicatorId] },
      strategy: {
        source: `const onTimeframeClose = {
  "1m": ({ indicators }) => {
    const rsi = indicators.get("RSI_FINAL_V1");
    const value = rsi.current?.rsi;

    if (typeof value !== "number") return;
    if (value < 30) return { action: "BUY" };
    if (value > 70) return { action: "SELL" };
  }
};`,
      },
    }, new Map([[indicatorId, contract]]));

    expect(result.valid).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });

  test("uses published v2 schemas for exact output keys and nullability", async () => {
    const indicatorId = "c2f12410-ef8b-45c2-b648-796eb4da14a3";
    const contract = {
      id: indicatorId,
      codeId: "RSI_TYPED_V2",
      contractTs: "not read as declarations",
      sha256: "b".repeat(64),
      contractSchemaVersion: 2,
      outputSchema: {
        rsi: { kind: "series" as const, valueType: "number" as const, nullable: true },
        signal: { kind: "series" as const, valueType: "number" as const, nullable: false },
      },
    };
    const invalid = await validateStrategySource({
      timeframes: ["1m"],
      indicators: { "1m": [indicatorId] },
      strategy: {
        source: `const onTimeframeClose = {
  "1m": ({ indicators }) => {
    const snapshot = indicators.get("RSI_TYPED_V2");
    if (!snapshot?.current) return;
    const rsi: number = snapshot.current.rsi;
    const missing = snapshot.current.unknownOutput;
    return rsi > missing ? { action: "BUY" } : undefined;
  },
};`,
      },
    }, new Map([[indicatorId, contract]]));
    expect(invalid.valid).toBe(false);
    expect(invalid.diagnostics.some((diagnostic) => diagnostic.code === "TS2322")).toBe(true);
    expect(invalid.diagnostics.some((diagnostic) => diagnostic.code === "TS2339")).toBe(true);

    const valid = await validateStrategySource({
      timeframes: ["1m"],
      indicators: { "1m": [indicatorId] },
      strategy: {
        source: `const onTimeframeClose = {
  "1m": ({ indicators }) => {
    const snapshot = indicators.get("RSI_TYPED_V2");
    if (!snapshot?.current || snapshot.current.rsi === null) return;
    return snapshot.current.signal > snapshot.current.rsi
      ? { action: "BUY" }
      : undefined;
  },
};`,
      },
    }, new Map([[indicatorId, contract]]));
    expect(valid.valid).toBe(true);
    expect(valid.diagnostics).toEqual([]);
  });

  test("bounds large diagnostic responses without changing valid", async () => {
    const imports = Array.from({ length: 130 }, (_, index) =>
      `import "unavailable-${index}";`
    ).join("\n");
    const result = await validateStrategySource(
      request(`${imports}\nconst onTimeframeClose = { "1m": () => undefined };`),
      new Map(),
    );
    expect(result.valid).toBe(false);
    expect(result.diagnostics).toHaveLength(100);
    expect(result.diagnosticsTruncated).toBe(true);
  });
});
