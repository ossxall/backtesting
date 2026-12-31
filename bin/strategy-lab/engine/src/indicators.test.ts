import { describe, expect, test } from "bun:test";
import { assertSerializableConfig, runIndicators, valueAtIndex } from "./indicators.ts";
import type { BacktestConfig, Candle, IndicatorModule } from "./types.ts";

// A deterministic injected stub keeps these tests about ordering, schema, and
// alignment without depending on a bundled local indicator implementation.
const rsiFixture: IndicatorModule = {
  definition: {
    id: "rsi",
    version: "1.0.0",
    parameters: {
      period: 14,
      overboughtLevel: 70,
      oversoldLevel: 30,
    },
  },
  run({ ohlcvData }) {
    return {
      schemaVersion: 1,
      outputs: {
        rsi: {
          kind: "series",
          values: ohlcvData.map(({ close }) => close),
        },
      },
      visual: {},
    };
  },
};

const rsiImplementations = new Map([["rsi", rsiFixture]]);

const typedFixture: IndicatorModule = {
  definition: {
    id: "typed",
    version: "2.0.0",
    contractSchemaVersion: 2,
    visualAllowsNull: true,
    outputSchema: {
      momentum: {
        kind: "series",
        valueType: "number",
        nullable: false,
      },
    },
  },
  run({ ohlcvData }) {
    return {
      schemaVersion: 2,
      outputSchema: {
        momentum: {
          kind: "series",
          valueType: "number",
          nullable: false,
        },
      },
      outputs: {
        momentum: {
          kind: "series",
          values: ohlcvData.map(({ close }) => close),
        },
      },
      visual: null,
    };
  },
};

function candles(count: number, timeframeMs: number): Candle[] {
  return Array.from({ length: count }, (_, index) => ({
    index,
    time: index * timeframeMs,
    open: 100 + index,
    high: 102 + index,
    low: 99 + index,
    close: 101 + index,
    volume: 1,
  }));
}

describe("indicator contract", () => {
  test("accepts a dataset filename without a path or extension", () => {
    expect(() => assertSerializableConfig({ dataset: "binance-futures-BTCUSDT-1m" })).not.toThrow();
  });

  test("rejects dataset paths and extensions", () => {
    expect(() => assertSerializableConfig({ dataset: "../dataset/data.parquet" })).toThrow(
      "config.dataset must be a filename without a path or extension.",
    );
  });

  test("accepts one directly configured strategy", () => {
    expect(() => assertSerializableConfig({
      strategy: { id: "rsi-30m-confirmed-by-1h", version: "1.0.0" },
    })).not.toThrow();
  });

  test("rejects the legacy multiple-strategy rules list", () => {
    const legacyConfig = {
      strategy: {
        rules: [
          { id: "rsi-30m-confirmed-by-1h", version: "1.0.0" },
          { id: "another-rule", version: "1.0.0" },
        ],
      },
    } as unknown as BacktestConfig;
    expect(() => assertSerializableConfig(legacyConfig)).toThrow(
      "config.strategy only supports id, version, and parameters fields.",
    );
  });

  test("requires a strategy id and version when strategy is configured", () => {
    expect(() => assertSerializableConfig({ strategy: {} } as unknown as BacktestConfig)).toThrow(
      "config.strategy needs a stable id and version.",
    );
  });

  test("runs injected indicators in stable order and preserves aligned outputs", async () => {
    const result = await runIndicators({
      "1m": candles(4, 60_000),
      "30m": candles(16, 30 * 60_000),
      "1h": candles(16, 60 * 60_000),
    }, {
      indicators: {
        "30m": ["rsi"],
        "1h": ["rsi"],
      },
    }, rsiImplementations);

    expect(result.map(({ timeframe, id }) => `${timeframe}/${id}`)).toEqual([
      "30m/rsi",
      "1h/rsi",
    ]);
    for (const indicator of result) {
      expect(indicator.version).toBe("1.0.0");
      const series = indicator.outputs.rsi as { kind: string; values: unknown[] };
      expect(series.kind).toBe("series");
      expect(series.values).toHaveLength(16);
      expect(indicator.visual).toBeTruthy();
      expect(indicator.parameters).toEqual({
        period: 14,
        overboughtLevel: 70,
        oversoldLevel: 30,
      });
    }
  });

  test("validates v2 schemas at execution without adding them to output snapshots", async () => {
    const [indicator] = await runIndicators({
      "1m": candles(3, 60_000),
    }, {
      indicators: { "1m": ["typed"] },
    }, new Map([["typed", typedFixture]]));

    expect(indicator?.schemaVersion).toBe(2);
    expect(indicator?.outputs).toEqual({
      momentum: {
        kind: "series",
        values: [101, 102, 103],
      },
    });
    expect(indicator?.outputs).not.toHaveProperty("outputSchema");

    const changedSchema: IndicatorModule = {
      ...typedFixture,
      run({ ohlcvData }) {
        const result = typedFixture.run({ ChartGenerator: null, ohlcvData });
        return {
          ...result,
          outputSchema: {
            momentum: {
              kind: "series",
              valueType: "number",
              nullable: true,
            },
          },
        };
      },
    };
    await expect(runIndicators({
      "1m": candles(3, 60_000),
    }, {
      indicators: { "1m": ["typed"] },
    }, new Map([["typed", changedSchema]]))).rejects.toThrow(/differs from its published schema/);

    const nullOutput: IndicatorModule = {
      ...typedFixture,
      run({ ohlcvData }) {
        return {
          schemaVersion: 2,
          outputSchema: typedFixture.definition.outputSchema,
          outputs: {
            momentum: { kind: "series", values: ohlcvData.map(() => null) },
          },
          visual: null,
        };
      },
    };
    await expect(runIndicators({
      "1m": candles(3, 60_000),
    }, {
      indicators: { "1m": ["typed"] },
    }, new Map([["typed", nullOutput]]))).rejects.toThrow(/violates its output schema/);
  });

  test("rejects unknown configured indicators", async () => {
    await expect(runIndicators({
      "1m": [],
      "30m": [],
      "1h": [],
    }, {
      indicators: { "30m": ["missing"] },
    })).rejects.toThrow("Unknown indicator");
  });

  test("does not load indicators that are not configured", async () => {
    const result = await runIndicators({
      "1m": candles(4, 60_000),
      "30m": candles(16, 30 * 60_000),
      "1h": candles(16, 60 * 60_000),
    }, {});

    expect(result).toEqual([]);
  });

  test("indicator config accepts IDs only, with no parameter overrides", () => {
    expect(() => assertSerializableConfig({
      indicators: { "30m": ["rsi"] },
    })).not.toThrow();
    expect(() => assertSerializableConfig({
      indicators: {
        "30m": [{ id: "rsi", parameters: { period: 10 } }],
      },
    } as unknown as BacktestConfig)).toThrow(
      "Indicators configured for 30m must be stable id strings.",
    );
  });

  test("configured indicator outputs do not change when future candles are appended", async () => {
    const fullCandles = {
      "1m": candles(20, 60_000),
      "30m": candles(20, 30 * 60_000),
      "1h": candles(20, 60 * 60_000),
    };
    const prefixLength = 16;
    const prefixCandles = {
      "1m": fullCandles["1m"].slice(0, prefixLength),
      "30m": fullCandles["30m"].slice(0, prefixLength),
      "1h": fullCandles["1h"].slice(0, prefixLength),
    };
    const config = {
      indicators: {
        "30m": ["rsi"],
        "1h": ["rsi"],
      },
    };
    const fullResults = await runIndicators(fullCandles, config, rsiImplementations);
    const prefixResults = await runIndicators(prefixCandles, config, rsiImplementations);

    expect(prefixResults.map(({ timeframe, id }) => `${timeframe}/${id}`)).toEqual(
      fullResults.map(({ timeframe, id }) => `${timeframe}/${id}`),
    );
    for (const prefixResult of prefixResults) {
      const fullResult = fullResults.find(
        (item) => item.timeframe === prefixResult.timeframe && item.id === prefixResult.id,
      )!;
      for (let index = 0; index < prefixLength; index += 1) {
        expect(valueAtIndex(prefixResult.outputs, index, prefixLength)).toEqual(
          valueAtIndex(fullResult.outputs, index, 20),
        );
      }
    }
  });
});
