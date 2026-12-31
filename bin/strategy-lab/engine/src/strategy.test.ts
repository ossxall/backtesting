import { describe, expect, test } from "bun:test";
import {
  evaluateStrategy,
  outputSnapshot,
  prepareStrategy,
  strategyIdentity,
} from "./strategy.ts";
import type {
  Candle,
  IndicatorOutput,
  StrategyImplementation,
  Timeframe,
} from "./types.ts";

function bars(timeframe: Timeframe, times: number[]): Candle[] {
  return times.map((time, index) => ({
    index,
    time,
    open: 1,
    high: 1,
    low: 1,
    close: 1,
    volume: 1,
  }));
}

function rsiOutput(timeframe: Timeframe, values: number[]): IndicatorOutput {
  return {
    id: `${timeframe}-rsi`,
    codeId: "RSI_FINAL_V1",
    version: "1",
    timeframe,
    parameters: {},
    schemaVersion: 1,
    outputs: { rsi: { kind: "series", values } },
    visual: {},
  };
}

describe("timeframe-close strategy handlers", () => {
  test("provides causal closed snapshots and exposes the exact close time", () => {
    const candles = {
      "1m": bars("1m", [0, 60_000, 120_000]),
      "30m": bars("30m", [0]),
      "1h": bars("1h", [0]),
    };
    const indicators = [
      rsiOutput("1m", [10, 20, 30]),
      rsiOutput("30m", [45]),
      rsiOutput("1h", [60]),
    ];
    const snapshots = outputSnapshot(indicators, candles, 60_000, new Map());
    expect(snapshots.get("1m")?.candle).toEqual(candles["1m"]![0]);
    expect(snapshots.get("30m")?.candle).toBeNull();
    expect(snapshots.get("1h")?.candle).toBeNull();
    expect(snapshots.get("1m")?.indicators.get("RSI_FINAL_V1")).toEqual({
      current: { rsi: 10 },
      previous: null,
    });

    const atExact30mClose = outputSnapshot(
      indicators,
      { ...candles, "30m": bars("30m", [0]) },
      30 * 60_000,
      new Map(),
    );
    expect(atExact30mClose.get("30m")?.candle?.index).toBe(0);
    expect(atExact30mClose.get("1h")?.candle).toBeNull();
  });

  test("passes the handler candle, indicators, timeframes, base index, and decisionTime", async () => {
    const candles = {
      "1m": bars("1m", Array.from({ length: 60 }, (_, index) => index * 60_000)),
      "30m": bars("30m", [0, 30 * 60_000]),
      "1h": bars("1h", [0]),
    };
    const seen: Array<Record<string, unknown>> = [];
    const implementation: StrategyImplementation = {
      onTimeframeClose: {
        "30m": (context) => {
          seen.push({
            timeframe: "30m",
            candle: context.candle,
            sameIndicators: context.indicators === context.timeframes.get("30m")?.indicators,
            index: context.index,
            decisionTime: context.decisionTime,
            closed1h: context.timeframes.get("1h")?.candle,
          });
        },
        "1h": (context) => {
          seen.push({
            timeframe: "1h",
            candle: context.candle,
            sameIndicators: context.indicators === context.timeframes.get("1h")?.indicators,
            index: context.index,
            decisionTime: context.decisionTime,
            closed30m: context.timeframes.get("30m")?.candle,
          });
        },
      },
    };
    const prepared = await prepareStrategy({
      strategy: { id: "strategy-id", version: "5" },
    }, implementation);

    expect(await evaluateStrategy(candles, [], prepared)).toEqual([]);
    expect(seen).toEqual([
      {
        timeframe: "30m",
        candle: candles["30m"]![0],
        sameIndicators: true,
        index: 29,
        decisionTime: 30 * 60_000,
        closed1h: null,
      },
      {
        timeframe: "30m",
        candle: candles["30m"]![1],
        sameIndicators: true,
        index: 59,
        decisionTime: 60 * 60_000,
        closed1h: candles["1h"]![0],
      },
      {
        timeframe: "1h",
        candle: candles["1h"]![0],
        sameIndicators: true,
        index: 59,
        decisionTime: 60 * 60_000,
        closed30m: candles["30m"]![1],
      },
    ]);
  });

  test("keeps simultaneous decisions independent, attributed, and ordered", async () => {
    const calls: string[] = [];
    const implementation: StrategyImplementation = {
      onTimeframeClose: {
        "1h": () => {
          calls.push("1h");
          return { action: "SELL" };
        },
        "30m": () => {
          calls.push("30m");
          return { action: "BUY" };
        },
      },
    };
    const prepared = await prepareStrategy({
      strategy: { id: "strategy-id", version: "7" },
    }, implementation);
    const candles = {
      "1m": bars("1m", Array.from({ length: 60 }, (_, index) => index * 60_000)),
      "30m": bars("30m", [0, 30 * 60_000]),
      "1h": bars("1h", [0]),
    };

    expect(await evaluateStrategy(candles, [], prepared)).toEqual([
      {
        index: 29,
        timeframe: "30m",
        strategyId: "strategy-id",
        strategyVersion: "7",
        value: { action: "BUY" },
      },
      {
        index: 59,
        timeframe: "30m",
        strategyId: "strategy-id",
        strategyVersion: "7",
        value: { action: "BUY" },
      },
      {
        index: 59,
        timeframe: "1h",
        strategyId: "strategy-id",
        strategyVersion: "7",
        value: { action: "SELL" },
      },
    ]);
    expect(calls).toEqual(["30m", "30m", "1h"]);
  });

  test("accepts an explicit HOLD signal", async () => {
    const prepared = await prepareStrategy({ strategy: { id: "strategy-id", version: "1" } }, {
      onTimeframeClose: { "1m": () => ({ action: "HOLD" }) },
    });
    expect(await evaluateStrategy({ "1m": bars("1m", [0]) }, [], prepared)).toEqual([{
      index: 0,
      timeframe: "1m",
      strategyId: "strategy-id",
      strategyVersion: "1",
      value: { action: "HOLD" },
    }]);
  });

  test("uses current and previous values from their own timeframe only", async () => {
    const candles = {
      "1m": bars("1m", Array.from({ length: 60 }, (_, index) => index * 60_000)),
      "30m": bars("30m", [0, 30 * 60_000]),
      "1h": bars("1h", [0]),
    };
    const implementation: StrategyImplementation = {
      onTimeframeClose: {
        "30m": ({ indicators, timeframes }) => {
          const own = indicators.get("RSI_FINAL_V1");
          const confirm = timeframes.get("1h")!.indicators.get("RSI_FINAL_V1");
          if (own.previous?.rsi === 29 && own.current?.rsi === 31 && confirm.current?.rsi === 60) {
            return { action: "BUY" };
          }
        },
      },
    };
    const prepared = await prepareStrategy({
      strategy: { id: "strategy-id", version: "1" },
    }, implementation);

    expect(await evaluateStrategy(candles, [
      rsiOutput("30m", [29, 31]),
      rsiOutput("1h", [60]),
    ], prepared)).toEqual([{
      index: 59,
      timeframe: "30m",
      strategyId: "strategy-id",
      strategyVersion: "1",
      value: { action: "BUY" },
    }]);
  });

  test("keeps unclosed timeframe snapshots null and does not evaluate before their close", async () => {
    const candles = {
      "1m": bars("1m", [0]),
      "1h": bars("1h", [0]),
    };
    const seen: Array<Candle | null> = [];
    const prepared = await prepareStrategy({
      strategy: { id: "strategy-id", version: "1" },
    }, {
      onTimeframeClose: {
        "1m": ({ timeframes }) => {
          seen.push(timeframes.get("1h")!.candle);
        },
        "1h": () => {
          throw new Error("The future 1h close must not trigger.");
        },
      },
    });

    expect(await evaluateStrategy(candles, [], prepared)).toEqual([]);
    expect(seen).toEqual([null]);
  });

  test("rejects invalid handlers, asynchronous handlers, and invalid decision values", async () => {
    await expect(prepareStrategy({ strategy: { id: "id", version: "1" } }, {
      onTimeframeClose: {},
    })).rejects.toThrow("at least one handler");
    await expect(prepareStrategy({ strategy: { id: "id", version: "1" } }, {
      onTimeframeClose: { "2w": () => undefined },
    } as never)).rejects.toThrow("at least one handler");
    await expect(prepareStrategy({ strategy: { id: "id", version: "1" } }, {
      onTimeframeClose: { "1m": (async () => ({ action: "BUY" })) as never },
    })).rejects.toThrow("must be synchronous");

    for (const invalid of [null, false, "BUY", {}, { action: "buy" }, { action: "HOLD", extra: true }]) {
      const prepared = await prepareStrategy(
        { strategy: { id: "id", version: "1" } },
        { onTimeframeClose: { "1m": () => invalid as never } },
      );
      await expect(evaluateStrategy({ "1m": bars("1m", [0]) }, [], prepared))
        .rejects.toThrow("must return undefined or a StrategyDecision");
    }

    const promisePrepared = await prepareStrategy(
      { strategy: { id: "id", version: "1" } },
      { onTimeframeClose: { "1m": () => Promise.resolve({ action: "BUY" }) as never } },
    );
    await expect(evaluateStrategy({ "1m": bars("1m", [0]) }, [], promisePrepared))
      .rejects.toThrow("must not return a promise");
  });

  test("propagates handler errors and stops later handlers in that step", async () => {
    const calls: string[] = [];
    const prepared = await prepareStrategy({ strategy: { id: "id", version: "1" } }, {
      onTimeframeClose: {
        "30m": () => {
          calls.push("30m");
          throw new Error("handler failed");
        },
        "1h": () => {
          calls.push("1h");
          return { action: "SELL" };
        },
      },
    });
    const candles = {
      "1m": bars("1m", Array.from({ length: 60 }, (_, index) => index * 60_000)),
      "30m": bars("30m", [0, 30 * 60_000]),
      "1h": bars("1h", [0]),
    };

    await expect(evaluateStrategy(candles, [], prepared)).rejects.toThrow("handler failed");
    expect(calls).toEqual(["30m"]);
  });

  test("uses the external strategy identity and selected timeframe keys", async () => {
    const prepared = await prepareStrategy({
      strategy: { id: "service-strategy-id", version: "9" },
    }, {
      onTimeframeClose: {
        "1h": () => undefined,
        "30m": () => undefined,
      },
    });
    expect(strategyIdentity(prepared)).toEqual({
      id: "service-strategy-id",
      version: "9",
      onTimeframeClose: ["30m", "1h"],
    });
  });

  test("throws when a strategy requests an unavailable indicator", async () => {
    const prepared = await prepareStrategy({ strategy: { id: "id", version: "1" } }, {
      onTimeframeClose: {
        "1m": ({ indicators }) => {
          indicators.get("MISSING_V1");
        },
      },
    });
    await expect(evaluateStrategy({ "1m": bars("1m", [0]) }, [], prepared))
      .rejects.toThrow("not available in the '1m' timeframe");
  });
});
