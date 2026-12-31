import { describe, expect, test } from "bun:test";
import {
  evaluateStrategy,
  outputSnapshot,
  prepareStrategy,
  strategyIdentity,
  type PreparedStrategy,
} from "./strategy.ts";
import type {
  Candle,
  IndicatorOutput,
  StrategyRuleDefinition,
  Timeframe,
  TimeframeSnapshot,
} from "./types.ts";

const rsi30mConfirmedBy1h: StrategyRuleDefinition = {
  id: "rsi-30m-confirmed-by-1h",
  version: "1.0.0",
  evaluateOn: ["30m"],
  run({ timeframes }) {
    const snapshot30m = timeframes.get("30m");
    if (!snapshot30m?.isNewCandle) return undefined;
    const rsi30m = snapshot30m.indicators.get("rsi");
    const current30m = rsi30m?.current?.rsi;
    const previous30m = rsi30m?.previous?.rsi;
    const rsi1h = timeframes.get("1h")?.indicators.get("rsi")?.current?.rsi;
    if (
      typeof current30m !== "number" ||
      typeof previous30m !== "number" ||
      typeof rsi1h !== "number"
    ) {
      return undefined;
    }
    if (previous30m < 30 && current30m >= 30 && rsi1h > 50) return "BUY";
    if (previous30m > 70 && current30m <= 70 && rsi1h < 50) return "SELL";
    return undefined;
  },
};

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

describe("causal output availability", () => {
  test("uses codeId as the snapshot key and retains the UUID compatibility alias", () => {
    const id = "a2f12410-ef8b-45c2-b648-796eb4da14a3";
    const output: IndicatorOutput = {
      id,
      codeId: "RSI_WITH_EMA_9_v1",
      version: "1",
      timeframe: "1m",
      parameters: {},
      schemaVersion: 1,
      outputs: { rsi: { kind: "series", values: [42] } },
      visual: {},
    };
    const snapshot = outputSnapshot(
      [output],
      { "1m": bars("1m", [0]) },
      60_000,
      new Map(),
    ).get("1m")!.indicators;

    expect(snapshot.get("RSI_WITH_EMA_9_v1")).toEqual({
      current: { rsi: 42 },
      previous: null,
    });
    expect(snapshot.get(id)).toBe(snapshot.get("RSI_WITH_EMA_9_v1"));
    expect(snapshot.get("rsi_with_ema_9_V1")).toBe(snapshot.get("RSI_WITH_EMA_9_v1"));
    expect(snapshot.get(id.toUpperCase())).toBe(snapshot.get("RSI_WITH_EMA_9_v1"));
    expect(snapshot.has("rsi_with_ema_9_V1")).toBe(true);
  });

  test("throws when a strategy requests an indicator missing from the timeframe snapshot", async () => {
    const implementation: StrategyRuleDefinition = {
      id: "missing-indicator",
      version: "1.0.0",
      run({ timeframes }) {
        timeframes.get("1m")!.indicators.get("MISSING_v1");
        return "BUY";
      },
    };
    const strategy = await prepareStrategy({
      strategy: { id: implementation.id, version: implementation.version },
    }, implementation);

    await expect(evaluateStrategy(
      { "1m": bars("1m", [0]) },
      [],
      strategy,
    )).rejects.toThrow(
      "Strategy requested indicator 'MISSING_v1' that is not available in the '1m' timeframe.",
    );
  });

  test("does not treat an indicator with no current data as missing", () => {
    const indicator: IndicatorOutput = {
      id: "rsi",
      codeId: "RSI_v1",
      version: "1",
      timeframe: "1m",
      parameters: {},
      schemaVersion: 1,
      outputs: {},
      visual: {},
    };
    const snapshot = outputSnapshot([indicator], {}, 0, new Map()).get("1m")!;

    expect(snapshot.indicators.get("RSI_v1")).toEqual({
      current: null,
      previous: null,
    });
  });

  test("rejects codeId duplicates and UUID aliases that would shadow codeIds", () => {
    const firstId = "a2f12410-ef8b-45c2-b648-796eb4da14a3";
    const duplicateCodeId: IndicatorOutput[] = [{
      id: firstId,
      codeId: "RSI_v1",
      version: "1",
      timeframe: "1m",
      parameters: {},
      schemaVersion: 1,
      outputs: {},
      visual: {},
    }, {
      id: "b2f12410-ef8b-45c2-b648-796eb4da14a3",
      codeId: "rsi_V1",
      version: "1",
      timeframe: "1m",
      parameters: {},
      schemaVersion: 1,
      outputs: {},
      visual: {},
    }];
    expect(() => outputSnapshot(duplicateCodeId, {}, 0, new Map()))
      .toThrow("Duplicate indicator codeId");

    const aliasCollision: IndicatorOutput[] = [{
      ...duplicateCodeId[0]!,
      codeId: "RSI_v1",
    }, {
      ...duplicateCodeId[1]!,
      codeId: firstId,
    }];
    expect(() => outputSnapshot(aliasCollision, {}, 0, new Map()))
      .toThrow("UUID alias collides with a codeId");
  });

  test("makes only closed candles available and includes exact close times", () => {
    const candles = {
      "1m": bars("1m", [0, 60_000, 120_000]),
      "30m": bars("30m", [0, 30 * 60_000]),
      "1h": bars("1h", [0]),
    };
    const indicators: IndicatorOutput[] = [
      {
        id: "minute",
        version: "1",
        timeframe: "1m",
        parameters: {},
        schemaVersion: 1,
        outputs: { value: { kind: "series", values: [10, 20, 30] } },
        visual: {},
      },
      {
        id: "half-hour",
        version: "1",
        timeframe: "30m",
        parameters: {},
        schemaVersion: 1,
        outputs: {
          fast: { kind: "series", values: [100, 200] },
          slow: { kind: "series", values: [80, 90] },
        },
        visual: {},
      },
      {
        id: "hour",
        version: "1",
        timeframe: "1h",
        parameters: {},
        schemaVersion: 1,
        outputs: { value: { kind: "series", values: [1000] } },
        visual: {},
      },
    ];

    const previousIndices = new Map<Timeframe, number>();
    const first = outputSnapshot(indicators, candles, 60_000, previousIndices);
    expect(first.get("1m")).toEqual({
      candle: candles["1m"][0]!,
      isNewCandle: true,
      indicators: new Map([["minute", { current: { value: 10 }, previous: null }]]),
    });
    expect(first.get("30m")).toEqual({
      candle: null,
      isNewCandle: false,
      indicators: new Map([["half-hour", { current: null, previous: null }]]),
    });

    const at30m = outputSnapshot(indicators, candles, 30 * 60_000, previousIndices);
    expect(at30m.get("30m")).toEqual({
      candle: candles["30m"][0]!,
      isNewCandle: true,
      indicators: new Map([["half-hour", { current: { fast: 100, slow: 80 }, previous: null }]]),
    });

    const stillAtSame30m = outputSnapshot(indicators, candles, 31 * 60_000, previousIndices);
    expect(stillAtSame30m.get("30m")?.isNewCandle).toBe(false);

    const at1h = outputSnapshot(indicators, candles, 60 * 60_000, previousIndices);
    expect(at1h.get("30m")).toEqual({
      candle: candles["30m"][1]!,
      isNewCandle: true,
      indicators: new Map([
        [
          "half-hour",
          { current: { fast: 200, slow: 90 }, previous: { fast: 100, slow: 80 } },
        ],
      ]),
    });
    expect(at1h.get("1h")).toEqual({
      candle: candles["1h"][0]!,
      isNewCandle: true,
      indicators: new Map([["hour", { current: { value: 1000 }, previous: null }]]),
    });
  });

  test("RSI strategy emits a new 30m threshold crossing confirmed by 1h", () => {
    const timeframes = (
      current: number | null,
      previous: number | null,
      hourly: number | null,
      isNewCandle = true,
    ): ReadonlyMap<Timeframe, TimeframeSnapshot> => new Map([
      ["30m", {
        candle: null,
        isNewCandle,
        indicators: new Map([
          ["rsi", {
            current: current === null ? null : { rsi: current },
            previous: previous === null ? null : { rsi: previous },
          }],
        ]),
      }],
      ["1h", {
        candle: null,
        isNewCandle: false,
        indicators: new Map([
          ["rsi", {
            current: hourly === null ? null : { rsi: hourly },
            previous: null,
          }],
        ]),
      }],
    ]);

    expect(rsi30mConfirmedBy1h.run({
      index: 0,
      candle: bars("1m", [0])[0]!,
      timeframes: timeframes(31, 29, 60),
    })).toBe("BUY");
    expect(rsi30mConfirmedBy1h.run({
      index: 1,
      candle: bars("1m", [60_000])[0]!,
      timeframes: timeframes(31, 29, 60, false),
    })).toBeUndefined();
    expect(rsi30mConfirmedBy1h.run({
      index: 2,
      candle: bars("1m", [120_000])[0]!,
      timeframes: timeframes(69, 71, 40),
    })).toBe("SELL");
    expect(rsi30mConfirmedBy1h.run({
      index: 3,
      candle: bars("1m", [180_000])[0]!,
      timeframes: timeframes(null, null, null),
    })).toBeUndefined();
  });

  test("evaluates the configured 30m and 1h RSI strategy on a new 30m close", async () => {
    const candles = {
      "1m": bars(
        "1m",
        Array.from({ length: 60 }, (_, index) => index * 60_000),
      ),
      "30m": bars("30m", [0, 30 * 60_000]),
      "1h": bars("1h", [0]),
    };
    const indicators: IndicatorOutput[] = [{
      id: "rsi",
      version: "1",
      timeframe: "30m",
      parameters: {},
      schemaVersion: 1,
      outputs: { rsi: { kind: "series", values: [29, 31] } },
      visual: {},
    }, {
      id: "rsi",
      version: "1",
      timeframe: "1h",
      parameters: {},
      schemaVersion: 1,
      outputs: { rsi: { kind: "series", values: [60] } },
      visual: {},
    }];

    const strategy = await prepareStrategy({
      strategy: {
        id: "rsi-30m-confirmed-by-1h",
        version: "1.0.0",
      },
    }, rsi30mConfirmedBy1h);
    expect(await evaluateStrategy(candles, indicators, strategy)).toEqual([
      { index: 59, ruleId: "rsi-30m-confirmed-by-1h", value: "BUY" },
    ]);
  });

  test("dispatches the single strategy on its declared closes once when triggers coincide", async () => {
    const calls: string[] = [];
    const strategy: PreparedStrategy = {
      rule: {
        evaluateOn: ["30m", "1h"],
        parameters: {},
        definition: {
          id: "count-timeframe-closes",
          version: "1.0.0",
          evaluateOn: ["30m", "1h"],
          run({ index }) {
            calls.push(`close:${index}`);
          },
        },
      },
      identity: [],
    };
    const candles = {
      "1m": bars("1m", Array.from({ length: 60 }, (_, index) => index * 60_000)),
      "30m": bars("30m", [0, 30 * 60_000]),
      "1h": bars("1h", [0]),
    };

    expect(await evaluateStrategy(candles, [], strategy)).toEqual([]);
    expect(calls).toEqual(["close:29", "close:59"]);
  });

  test("prepares only the configured injected strategy", async () => {
    const defaultStrategy = await prepareStrategy({});
    expect(strategyIdentity(defaultStrategy)).toEqual([]);

    const configuredStrategy = await prepareStrategy({
      strategy: {
        id: "rsi-30m-confirmed-by-1h",
        version: "1.0.0",
      },
    }, rsi30mConfirmedBy1h);
    expect(strategyIdentity(configuredStrategy)).toEqual([
      {
        id: "rsi-30m-confirmed-by-1h",
        version: "1.0.0",
        parameters: {},
        evaluateOn: ["30m"],
      },
    ]);
  });

  test("rejects a configured strategy that does not exist", async () => {
    await expect(prepareStrategy({
      strategy: {
        id: "missing",
        version: "1.0.0",
      },
    })).rejects.toThrow("Unknown strategy rule 'missing'.");
  });
});
