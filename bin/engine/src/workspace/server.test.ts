import assert from "node:assert/strict";
import test from "node:test";

import {
  createDefaultIndicatorSource,
  createDefaultStrategySource,
  validateSources,
} from "./server.js";

const validIndicators = `export function createIndicators(): BacktestIndicatorCalculator[] {
  return [{
    name: "marker-example",
    timeframe: "1m",
    update: (bar) => ({
      value: bar.close,
      state: null,
      markers: [{
        position: "atPrice",
        price: bar.close,
        shape: "arrowUp",
        color: "#089981",
        label: "Entry",
        variant: "outline",
      }],
    }),
  }];
}`;

const validStrategy = `export function createStrategy(): BacktestStrategy {
  return {
    update: () => [],
    applyOldState: () => {},
    getOldState: () => null,
  };
}`;

test("workspace validates the typed indicator and strategy contracts", async () => {
  assert.deepEqual(
    await validateSources(validIndicators, validStrategy),
    [],
  );
});

test("workspace validates explicit order intents and pyramiding config", async () => {
  const strategy = `export function createStrategy(): BacktestStrategy {
    return {
      execution: {
        pyramiding: {
          enabled: true,
          maxEntries: 4,
          entryCashFraction: 0.25,
        },
      },
      update: () => [{
        kind: "order",
        id: "entry-0",
        strategy: "example",
        side: "buy",
        effect: "open",
        type: "limit",
        timeframe: "1m",
        completedAtIndex: 0,
        price: 99,
      }],
      applyOldState: () => {},
      getOldState: () => null,
    };
  }`;

  assert.deepEqual(await validateSources(validIndicators, strategy), []);
});

test("workspace rejects quantities on close and requires quantity on reduce", async () => {
  const strategyWith = (action: string, sizing = "") => `export function createStrategy(): BacktestStrategy {
    return {
      update: () => [{
        kind: "order",
        id: "exit-0",
        strategy: "example",
        positionSide: "long",
        action: "${action}",
        type: "market",
        timeframe: "1m",
        completedAtIndex: 0,
        ${sizing}
      }],
      applyOldState: () => {},
      getOldState: () => null,
    };
  }`;

  const closeWithQuantity = await validateSources(
    validIndicators,
    strategyWith("close", "quantity: 1,"),
  );
  assert.notDeepEqual(closeWithQuantity, []);
  assert.match(closeWithQuantity.join("\n"), /quantity|undefined/i);

  const reduceWithoutQuantity = await validateSources(
    validIndicators,
    strategyWith("reduce"),
  );
  assert.notDeepEqual(reduceWithoutQuantity, []);
  assert.match(reduceWithoutQuantity.join("\n"), /quantity/i);

  assert.deepEqual(
    await validateSources(validIndicators, strategyWith("reduce", "quantity: 1,")),
    [],
  );
  assert.deepEqual(
    await validateSources(validIndicators, strategyWith("close")),
    [],
  );
});

test("workspace rejects a shared helper that adds quantity to close intents", async () => {
  const strategy = `function makeIntent(action: BacktestPositionAction): BacktestOrderIntent {
    return {
      kind: "order",
      id: "exit-0",
      strategy: "example",
      positionSide: "long",
      action,
      type: "market",
      timeframe: "1m",
      completedAtIndex: 0,
      quantity: 1,
    };
  }
  export function createStrategy(): BacktestStrategy {
    return {
      update: () => [makeIntent("close")],
      applyOldState: () => {},
      getOldState: () => null,
    };
  }`;

  const errors = await validateSources(validIndicators, strategy);
  assert.notDeepEqual(errors, []);
  assert.match(errors.join("\n"), /quantity|BacktestOrderIntent/i);
});

test("workspace exposes portfolio context and accepts explicit short orders", async () => {
  const strategy = `export function createStrategy(): BacktestStrategy {
    return {
      execution: {
        margin: {
          initialMarginFraction: 0.5,
          maintenanceMarginFraction: 0.25,
        },
      },
      update: (_values, context) => {
        const equity: number = context.portfolio.equity;
        const symbol: string = context.symbol;
        const fills = context.fills;
        if (equity <= 0 || symbol.length === 0 || fills.length > 10) return [];
        return [{
          kind: "order",
          id: "short-entry",
          strategy: "example",
          positionSide: "short",
          action: "open",
          type: "market",
          timeframe: "1m",
          completedAtIndex: context.index,
          notionalFraction: 0.25,
          stopLossPercent: 1,
        }];
      },
      applyOldState: () => {},
      getOldState: () => null,
    };
  }`;

  assert.deepEqual(await validateSources(validIndicators, strategy), []);
});

test("workspace rejects legacy buy/sell strategy signal outputs", async () => {
  const strategy = `export function createStrategy(): BacktestStrategy {
    return {
      update: () => [{
        id: "legacy-entry",
        strategy: "old-strategy",
        action: "buy",
        timeframe: "1m",
        completedAtIndex: 0,
        fastValue: 2,
        slowValue: 1,
      }],
      applyOldState: () => {},
      getOldState: () => null,
    };
  }`;

  assert.notDeepEqual(
    await validateSources(validIndicators, strategy),
    [],
  );
});

test("workspace validates declarative indicator visual options", async () => {
  const indicators = `export function createIndicators(): BacktestIndicatorCalculator[] {
    return [
      {
        name: "upper-band",
        timeframe: "5m",
        visual: {
          kind: "area",
          color: "#f59e0b",
          fillBetween: "lower-band",
          fillOpacity: 0.25,
          paneId: "bands",
        },
        update: (bar) => ({ value: bar.close, state: null }),
      },
      {
        name: "lower-band",
        timeframe: "5m",
        visual: { kind: "line", paneId: "bands" },
        update: (bar) => ({ value: bar.close, state: null }),
      },
      {
        name: "macd-histogram",
        timeframe: "5m",
        visual: {
          kind: "bars",
          baseValue: 0,
          negativeColor: "#ef4444",
          paneId: "macd",
        },
        update: (bar) => ({ value: bar.close, state: null }),
      },
    ];
  }`;

  assert.deepEqual(await validateSources(indicators, validStrategy), []);

  const invalidVisual = indicators.replace('kind: "area"', 'kind: "canvas"');
  const errors = await validateSources(invalidVisual, validStrategy);
  assert.ok(errors.length > 0);
  assert.match(errors.join("\n"), /BacktestIndicatorVisualKind/);
});

test("workspace limits indicator timeframes to the selected aggregator frames", async () => {
  const errors = await validateSources(
    `export function createIndicators(): BacktestIndicatorCalculator[] {
      return [{
        name: "custom-trend",
        timeframe: "4h",
        update: (bar) => ({ value: bar.close, state: null }),
      }];
    }`,
    validStrategy,
    [30],
  );

  assert.ok(errors.length > 0);
  assert.match(errors.join("\n"), /not assignable/);
});

test("new drafts start with empty indicators and a generic strategy", async () => {
  const indicators = createDefaultIndicatorSource();
  const strategy = createDefaultStrategySource();

  assert.match(indicators, /return \[\];/);
  assert.doesNotMatch(indicators, /name:\s*"/);
  assert.doesNotMatch(indicators, /visual:/);
  assert.doesNotMatch(indicators, /exampleIndicators/);
  assert.match(strategy, /export function createStrategy/);
  assert.doesNotMatch(strategy, /EMA|ema-/i);
  assert.deepEqual(await validateSources(indicators, strategy, [30, 240]), []);
});

test("workspace requires a strategy to be defined by the user", async () => {
  const errors = await validateSources(validIndicators, "");

  assert.ok(
    errors.some((error) =>
      error.includes("export the required createStrategy() function"),
    ),
  );
});

test("workspace returns compiler diagnostics for invalid user source", async () => {
  const errors = await validateSources(
    `export function createIndicators(): BacktestIndicatorCalculator[] {
  return [{ name: 7, update: () => ({ value: "bad", state: null }) }];
}`,
    validStrategy,
  );

  assert.ok(errors.length > 0);
  assert.match(errors.join("\n"), /TypeScript/);
});

test("workspace rejects imports so revisions remain self-contained", async () => {
  const errors = await validateSources(
    `import fs from "node:fs";
export function createIndicators(): BacktestIndicatorCalculator[] { return []; }`,
    validStrategy,
  );

  assert.match(errors.join("\n"), /runtime imports\/re-exports are not supported/);
});
