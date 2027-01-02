import assert from "node:assert/strict";
import { test } from "node:test";
import { compileContract } from "./compiler.js";
import { createCompilerServer } from "../server.js";
import { exampleContractSource } from "../examples.js";

test("runs a contract and returns calculation outputs with a visual document", async () => {
  const logs: string[] = [];
  const result = await compileContract(`
    export function run({ ChartGenerator, ohlcvData }) {
      const chart = new ChartGenerator();
      chart.createChart({ id: "price", title: "Price" }).candles(ohlcvData);
      return {
        schemaVersion: 1,
        outputs: {
          close: {
            kind: "series",
            values: ohlcvData.map((bar) => bar.close),
          },
          closeOffset: {
            kind: "series",
            values: ohlcvData.map((bar, index) =>
              index === 0 ? null : bar.close - ohlcvData[index - 1]!.close,
            ),
          },
        },
        visual: chart.build(),
      };
    }
  `, { log: (message) => logs.push(message) });

  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.result.schemaVersion, 1);
  assert.equal(result.result.outputs.close?.kind, "series");
  assert.equal(result.result.outputs.close?.values.length, 1_000);
  assert.equal(result.result.outputs.closeOffset?.values[0], null);
  assert.equal(result.result.outputs.closeOffset?.values.length, 1_000);
  assert.equal(result.result.visual?.charts.length, 1);
  assert.equal(result.result.visual?.charts[0]?.series[0]?.type, "candles");
  assert.ok(logs.some((message) => message.includes("Executing run(context)")));
  assert.ok(logs.some((message) => message.includes("Validation succeeded")));
});

test("the incremental compiler example is valid and returns the aggregate result", async () => {
  const result = await compileContract(exampleContractSource);

  assert.equal(result.ok, true, result.ok ? undefined : result.errors.join("\n"));
  if (!result.ok) return;

  assert.equal(result.result.schemaVersion, 3);
  assert.equal(result.result.outputs.sma20?.values.length, 1_000);
  assert.equal(result.result.outputs.sma20?.values[0], null);
  assert.notEqual(result.result.outputs.sma20?.values[19], null);
  assert.equal(result.result.visual?.charts[0]?.series[0]?.type, "line");
  assert.equal(result.result.visual?.charts[0]?.series[0]?.data.length, 1_000);
});

test("validates and returns a static v2 output schema", async () => {
  const result = await compileContract(`
    const outputSchema = {
      rsi: { kind: "series", valueType: "number", nullable: true },
    } as const;

    export function run({ ohlcvData }) {
      return {
        schemaVersion: 2,
        outputSchema,
        outputs: {
          rsi: { kind: "series", values: ohlcvData.map((_, index) => index ? 50 : null) },
        },
        visual: null,
      };
    }
  `);

  assert.equal(result.ok, true, result.ok ? undefined : result.errors.join("\n"));
  if (!result.ok) return;
  assert.equal(result.result.schemaVersion, 2);
  if (result.result.schemaVersion !== 2) return;
  assert.deepEqual(result.result.outputSchema, {
    rsi: { kind: "series", valueType: "number", nullable: true },
  });
});

test("runs a v3 factory once and awaits one ordered run per bar before visualizing", async () => {
  const result = await compileContract(`
    export async function createIndicator({ ChartGenerator }) {
      const outputSchema = {
        sequence: { kind: "series", valueType: "number", nullable: false },
      } as const;
      let sequence = 0;
      let activeRuns = 0;

      async function run({ bar }) {
        if (Object.keys(bar).sort().join(",") !== "close,high,low,open,time,volume") {
          throw new Error("bar contains fields outside the public OHLCV shape");
        }
        if (activeRuns !== 0) throw new Error("run calls overlapped");
        activeRuns += 1;
        await Promise.resolve();
        sequence += 1;
        activeRuns -= 1;
        return { sequence };
      }

      function visual<
        TTime extends number,
        TSeries extends Readonly<Record<string, readonly (number | null)[]>>
      >(timeline: readonly TTime[], series: TSeries) {
        const generator = new ChartGenerator();
        generator.createChart({
          id: "sequence",
          title: "Sequence",
          timeline,
        }).line(series.sequence, { id: "sequence", label: "Sequence", color: "orange" });
        return generator.build();
      }

      return { outputSchema, run, visual };
    }
  `);

  assert.equal(result.ok, true, result.ok ? undefined : result.errors.join("\n"));
  if (!result.ok || result.result.schemaVersion !== 3) return;
  assert.deepEqual(result.result.outputSchema, {
    sequence: { kind: "series", valueType: "number", nullable: false },
  });
  assert.deepEqual(result.result.outputs.sequence?.values.slice(0, 3), [1, 2, 3]);
  assert.equal(result.result.outputs.sequence?.values.length, 1_000);
  assert.equal(result.result.visual?.charts[0]?.series[0]?.data.length, 1_000);
  assert.equal(result.result.visual?.charts[0]?.title, "Sequence");
});

test("creates empty v3 outputs from the static schema and calls visual once", async () => {
  const result = await compileContract(`
    export function createIndicator({ ChartGenerator }) {
      const outputSchema = {
        value: { kind: "series", valueType: "number", nullable: true },
      } as const;
      function run(): never {
        throw new Error("run must not be called without bars");
      }
      function visual<
        TTime extends number,
        TSeries extends Readonly<Record<string, readonly (number | null)[]>>
      >(timeline: readonly TTime[], series: TSeries) {
        if (timeline.length !== 0 || series.value.length !== 0) {
          throw new Error("empty timeline and series were expected");
        }
        const generator = new ChartGenerator();
        generator.createChart({ id: "empty", title: "Empty", timeline })
          .line(series.value, { id: "value", label: "Value", color: "orange" });
        return generator.build();
      }
      return { outputSchema, run, visual };
    }
  `, { barCount: 0 });

  assert.equal(result.ok, true, result.ok ? undefined : result.errors.join("\n"));
  if (!result.ok || result.result.schemaVersion !== 3) return;
  assert.deepEqual(result.result.outputs.value?.values, []);
  assert.equal(result.result.visual?.charts.length, 1);
  assert.equal(result.result.visual?.charts[0]?.series[0]?.data.length, 0);
});

test("rejects v3 factories with mixed entrypoints, missing or extra emissions, and invalid values", async () => {
  const mixed = await compileContract(`
    export function createIndicator() { return { outputSchema: {}, run() {}, visual() {} }; }
    export function run() { return { schemaVersion: 1, outputs: {}, visual: null }; }
  `);
  assert.equal(mixed.ok, false);
  if (!mixed.ok) assert.match(mixed.errors.join("\\n"), /both run and createIndicator/);

  const globalSchema = await compileContract(`
    const outputSchema = {
      value: { kind: "series", valueType: "number", nullable: false },
    } as const;
    export function createIndicator({}) {
      return { outputSchema, run() { return { value: 1 }; }, visual() { return null; } };
    }
  `, { barCount: 1 });
  assert.equal(globalSchema.ok, false);
  if (!globalSchema.ok) assert.match(globalSchema.errors.join("\\n"), /not a static const JSON value/);

  const missing = await compileContract(`
    export function createIndicator({}) {
      const outputSchema = {
        value: { kind: "series", valueType: "number", nullable: false },
      } as const;
      return { outputSchema, run() { return {}; }, visual() { return null; } };
    }
  `, { barCount: 1 });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.errors.join("\\n"), /exactly the keys declared/);

  const extra = await compileContract(`
    export function createIndicator({}) {
      const outputSchema = {
        value: { kind: "series", valueType: "number", nullable: false },
      } as const;
      return { outputSchema, run() { return { value: 1, other: 2 }; }, visual() { return null; } };
    }
  `, { barCount: 1 });
  assert.equal(extra.ok, false);
  if (!extra.ok) assert.match(extra.errors.join("\\n"), /exactly the keys declared/);

  const nonFinite = await compileContract(`
    export function createIndicator({}) {
      const outputSchema = {
        value: { kind: "series", valueType: "number", nullable: false },
      } as const;
      return { outputSchema, run() { return { value: NaN }; }, visual() { return null; } };
    }
  `, { barCount: 1 });
  assert.equal(nonFinite.ok, false);
  if (!nonFinite.ok) assert.match(nonFinite.errors.join("\\n"), /invalid value/);
});

test("rejects output schemas that depend on runtime data or can be mutated at runtime", async () => {
  const dynamic = await compileContract(`
    export function run({ ohlcvData }) {
      return {
        schemaVersion: 2,
        outputSchema: { [ohlcvData.length]: { kind: "series", valueType: "number", nullable: true } },
        outputs: {},
        visual: null,
      };
    }
  `);
  assert.equal(dynamic.ok, false);
  if (!dynamic.ok) assert.match(dynamic.errors.join("\\n"), /static JSON value|static names/);

  const divergent = await compileContract(`
    const schema = {
      rsi: { kind: "series", valueType: "number", nullable: true },
    } as const;
    export function run({ ohlcvData }) {
      (schema as any).rsi.nullable = false;
      return {
        schemaVersion: 2,
        outputSchema: schema,
        outputs: {
          rsi: { kind: "series", values: ohlcvData.map(() => 1) },
        },
        visual: null,
      };
    }
  `);
  assert.equal(divergent.ok, false);
  if (!divergent.ok) assert.match(divergent.errors.join("\\n"), /cannot be mutated/);
});

test("rejects v2 output declarations that do not exactly match their schema", async () => {
  const missing = await compileContract(`
    export function run({ ohlcvData }) {
      return {
        schemaVersion: 2,
        outputSchema: { rsi: { kind: "series", valueType: "number", nullable: true } },
        outputs: {},
        visual: null,
      };
    }
  `);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.errors.join("\\n"), /exactly the same output keys/);

  const extra = await compileContract(`
    export function run({ ohlcvData }) {
      return {
        schemaVersion: 2,
        outputSchema: { rsi: { kind: "series", valueType: "number", nullable: true } },
        outputs: {
          rsi: { kind: "series", values: ohlcvData.map(() => 50) },
          extra: { kind: "series", values: ohlcvData.map(() => 1) },
        },
        visual: null,
      };
    }
  `);
  assert.equal(extra.ok, false);
  if (!extra.ok) assert.match(extra.errors.join("\\n"), /exactly the same output keys/);

  const nullNotAllowed = await compileContract(`
    export function run({ ohlcvData }) {
      return {
        schemaVersion: 2,
        outputSchema: { rsi: { kind: "series", valueType: "number", nullable: false } },
        outputs: { rsi: { kind: "series", values: ohlcvData.map(() => null) } },
        visual: null,
      };
    }
  `);
  assert.equal(nullNotAllowed.ok, false);
  if (!nullNotAllowed.ok) assert.match(nullNotAllowed.errors.join("\\n"), /not nullable/);

  const malformed = await compileContract(`
    export function run({ ohlcvData }) {
      return {
        schemaVersion: 2,
        outputSchema: { rsi: { kind: "scalar", valueType: "string", nullable: true } },
        outputs: { rsi: { kind: "series", values: ohlcvData.map(() => 1) } },
        visual: null,
      };
    }
  `);
  assert.equal(malformed.ok, false);
  if (!malformed.ok) assert.match(malformed.errors.join("\\n"), /Output schema 'rsi'/);
});

test("compiles and validates every public ChartBuilder primitive", async () => {
  const result = await compileContract(`
    export function run({ ChartGenerator, ohlcvData }) {
      const bars = ohlcvData.slice(0, 3);
      const timeline = bars.map((bar) => bar.time);
      const generator = new ChartGenerator();
      const chart = generator.createChart({
        id: "all-primitives",
        title: "All primitives",
        timeline,
      });

      chart.bars(bars, { id: "bars" });
      chart.line([1, 2, 3], { id: "line" });
      chart.step([1, 2, 3], { id: "step" });
      chart.dots([1, 2, 3], { id: "dots" });
      chart.area([1, 2, 3], { id: "area" });
      chart.histogram([1, -2, 3], { id: "histogram" });
      chart.band([3, 4, 5], [1, 2, 3], { id: "band" });
      chart.profile([{
        id: "profile-instance",
        bins: [{ low: 1, high: 2, value: 3 }],
        placement: { type: "edge", side: "right" },
      }], { id: "profile" });
      chart.priceLine(2, { id: "price-line" });
      chart.timeLine(timeline[1]!, { id: "time-line" });
      chart.custom([1, 2, 3], { id: "custom" }, (context) => {
        context.line(context.data.map((value, index) =>
          value === null ? null : { time: context.times[index]!, value },
        ));
      });

      return { schemaVersion: 1, outputs: {}, visual: generator.build() };
    }
  `);

  assert.equal(result.ok, true, result.ok ? undefined : result.errors.join("\n"));
  if (!result.ok) return;
  assert.equal(result.result.visual?.charts[0]?.series.length, 11);
});

test("reports syntax errors without executing a contract", async () => {
  const result = await compileContract("export function run( {");

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.errors[0] ?? "", /Declaration|expected|'}'/i);
});

test("strictly type-checks ChartGenerator primitives before execution", async () => {
  const result = await compileContract(`
    export function run({ ChartGenerator }) {
      const chart = new ChartGenerator();
      chart.createChart({ id: "price", title: "Price" }).line([1, 2], {
        id: "close",
        unsupportedOption: true,
      });
      return { schemaVersion: 1, outputs: {}, visual: chart.build() };
    }
  `);

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.errors.join("\n"), /unsupportedOption|does not exist/i);
});

test("compiles calculation and visual code together with the compiler-provided Zod dependency", async () => {
  const result = await compileContract(`
    import { z } from "zod";

    const InputSchema = z.object({
      C: z.array(z.number().finite()).readonly(),
    }).strict();

    function calculate(input: unknown): (number | null)[] {
      const { C } = InputSchema.parse(input);
      return C.map((value) => value * 2);
    }

    export function run({ ChartGenerator, ohlcvData }) {
      const values = calculate({
        C: ohlcvData.map((bar) => bar.close),
      });
      const chart = new ChartGenerator();
      chart.createChart({
        id: "calculation-and-visual",
        title: "Calculation and visual",
        timeline: ohlcvData.map((bar) => bar.time),
      }).line(values, { id: "doubled-close", label: "Doubled close" });
      return {
        schemaVersion: 1,
        outputs: {
          doubledClose: {
            kind: "series",
            values: values.map((value) =>
              value === null || Number.isFinite(value) ? value : null,
            ),
          },
        },
        visual: chart.build(),
      };
    }
  `);

  assert.equal(result.ok, true, result.ok ? undefined : result.errors.join("\n"));
  if (!result.ok) return;
  assert.equal(result.result.outputs.doubledClose?.values.length, 1_000);
  assert.equal(result.result.visual?.charts[0]?.series[0]?.data.length, 1_000);
});

test("accepts output-only contracts with a null visual", async () => {
  const result = await compileContract(`
    export function run({ ohlcvData }) {
      return {
        schemaVersion: 1,
        outputs: {
          close: {
            kind: "series",
            values: ohlcvData.map((bar) => bar.close),
          },
        },
        visual: null,
      };
    }
  `);

  assert.equal(result.ok, true, result.ok ? undefined : result.errors.join("\n"));
  if (!result.ok) return;
  assert.equal(result.result.visual, null);
  assert.equal(result.result.outputs.close?.values.length, 1_000);
});

test("requires a run(context) export", async () => {
  const result = await compileContract("export const answer = 42;");

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.errors[0] ?? "", /export a run/);
});

test("rejects dynamically imported contract dependencies", async () => {
  const result = await compileContract(`
    export async function run({ ChartGenerator }) {
      await import("node:fs");
      return {
        schemaVersion: 1,
        outputs: {},
        visual: new ChartGenerator().build(),
      };
    }
  `);

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.errors[0] ?? "", /Dynamic imports are not allowed/);
});

test("rejects malformed visual documents", async () => {
  const result = await compileContract(`
    export function run({}) {
      return {
        schemaVersion: 1,
        outputs: {},
        visual: { schemaVersion: 1, charts: [{ id: "broken" }] },
      } as unknown as import("./types.js").IndicatorContractResult;
    }
  `);

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.errors[0] ?? "", /id, title, and series array/);
});

test("requires a meaningful visual with aligned, increasing series data", async () => {
  const noCharts = await compileContract(`
    export function run({}) {
      return {
        schemaVersion: 1,
        outputs: {},
        visual: { schemaVersion: 1, charts: [] },
      } as unknown as import("./types.js").IndicatorContractResult;
    }
  `);
  assert.equal(noCharts.ok, false);
  if (noCharts.ok) return;
  assert.match(noCharts.errors[0] ?? "", /at least one chart/);

  const unaligned = await compileContract(`
    export function run({}) {
      return {
        schemaVersion: 1,
        outputs: {},
        visual: {
          schemaVersion: 1,
          charts: [{
            id: "indicator",
            title: "Indicator",
            series: [
              { id: "one", label: "One", color: "white", type: "line", data: [{ time: 1, value: 1 }] },
              { id: "two", label: "Two", color: "yellow", type: "line", data: [{ time: 2, value: 2 }] },
            ],
          }],
        },
      } as unknown as import("./types.js").IndicatorContractResult;
    }
  `);
  assert.equal(unaligned.ok, false);
  if (unaligned.ok) return;
  assert.match(unaligned.errors[0] ?? "", /not aligned with the chart timeline/);
});

test("rejects bare ChartDocument returns without a legacy adapter", async () => {
  const result = await compileContract(`
    export function run({ ChartGenerator }) {
      return new ChartGenerator().build();
    }
  `);

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(
    result.errors.join("\n"),
    /IndicatorContractResult|schemaVersion|outputs|visual/i,
  );
});

test("rejects output series that are unaligned, malformed, or non-finite", async () => {
  const unaligned = await compileContract(`
    export function run({ ohlcvData }) {
      return {
        schemaVersion: 1,
        outputs: {
          short: { kind: "series", values: ohlcvData.slice(1).map(() => null) },
        },
        visual: null,
      };
    }
  `);
  assert.equal(unaligned.ok, false);
  if (unaligned.ok) return;
  assert.match(unaligned.errors.join("\n"), /expected 1000 values/);

  const malformed = await compileContract(`
    export function run({ ohlcvData }) {
      return {
        schemaVersion: 1,
        outputs: {
          invalid: { kind: "scalar", values: ohlcvData.map(() => null) },
        },
        visual: null,
      };
    }
  `);
  assert.equal(malformed.ok, false);
  if (malformed.ok) return;
  assert.match(malformed.errors.join("\n"), /series output/);

  const invalidKey = await compileContract(`
    export function run({ ohlcvData }) {
      return {
        schemaVersion: 1,
        outputs: {
          "macd-line": { kind: "series", values: ohlcvData.map(() => null) },
        },
        visual: null,
      };
    }
  `);
  assert.equal(invalidKey.ok, false);
  if (invalidKey.ok) return;
  assert.match(invalidKey.errors.join("\n"), /Output key.*invalid/);

  const nonFinite = await compileContract(`
    export function run({ ohlcvData }) {
      return {
        schemaVersion: 1,
        outputs: {
          invalid: {
            kind: "series",
            values: ohlcvData.map((_, index) => index === 0 ? NaN : null),
          },
        },
        visual: null,
      };
    }
  `);
  assert.equal(nonFinite.ok, false);
  if (nonFinite.ok) return;
  assert.match(nonFinite.errors.join("\n"), /non-finite or invalid value/);
});

test("rejects static imports because the runtime supplies its dependencies", async () => {
  const result = await compileContract(`
    import { ChartGenerator } from "open-charts";
    export function run() {
      return {
        schemaVersion: 1,
        outputs: {},
        visual: new ChartGenerator().build(),
      };
    }
  `);

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.errors[0] ?? "", /Only.*zod/);
});

test("serves and compiles the contract from index.ts", async () => {
  const server = createCompilerServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const contractResponse = await fetch(`${baseUrl}/api/contract`);
    assert.equal(contractResponse.status, 200);
    const { source } = (await contractResponse.json()) as { source: string };
    assert.match(source, /export function createIndicator/);
    assert.doesNotMatch(source, /CONTRACT START|CONTRACT END/);

    const compileResponse = await fetch(`${baseUrl}/api/compile`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source }),
    });
    assert.equal(compileResponse.status, 200);
    const result = (await compileResponse.json()) as
      | {
          ok: true;
          result: {
            schemaVersion: number;
            outputSchema: Record<string, unknown>;
            outputs: Record<string, unknown>;
            visual: { charts: unknown[] } | null;
          };
        }
      | { ok: false; errors: string[] };

    assert.equal(result.ok, true, result.ok ? undefined : result.errors.join("\n"));
    if (result.ok) {
      assert.equal(result.result.schemaVersion, 3);
      assert.deepEqual(Object.keys(result.result.outputSchema), [
        "macd",
        "signal",
        "histogram",
      ]);
      assert.equal(result.result.visual?.charts.length, 1);
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});
