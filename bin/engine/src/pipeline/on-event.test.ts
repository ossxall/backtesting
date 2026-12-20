import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { Aggregator } from "../aggregator/aggregator.js";
import type { CompletedBar } from "../aggregator/candle-aggregator.js";
import type { CursorEvent } from "../events/cursor-event.js";
import { Executor } from "../executor/executor.js";
import { Indicators, type IndicatorUpdater } from "../indicators/indicators.js";
import type { OhlcvBar } from "../indicators/series/types.js";
import {
  ENGINE_SEMANTICS_VERSION,
  ENGINE_STATE_SCHEMA_VERSION,
  parseEngineState,
  type EngineState,
} from "../state/engine-state.js";
import type { UserRuntime } from "../workspace/runtime.js";
import { createOnEventHandler } from "./on-event.js";

const backtestId = "backtest-1";
const datasetHash = "dataset-hash";

function initialState(revisionId = "builtin"): EngineState {
  const aggregator = new Aggregator().getOldState();
  return {
    schema_version: ENGINE_STATE_SCHEMA_VERSION,
    engine_semantics_version: ENGINE_SEMANTICS_VERSION,
    backtest_id: backtestId,
    revision_id: revisionId,
    cursor_index: null,
    dataset_sha256: datasetHash,
    config_hash: createHash("sha256")
      .update(JSON.stringify(aggregator.timeframes))
      .update(`engine-semantics-v${ENGINE_SEMANTICS_VERSION}\0`)
      .update(revisionId === "builtin" ? "" : revisionId)
      .digest("hex"),
    aggregator,
    indicator: new Indicators().getOldState(),
    executor: new Executor().getOldState(),
    strategy: null,
  };
}

function nextEvent(base: EngineState = initialState()): CursorEvent {
  const candle = {
    timestamp: 0,
    open: 100,
    high: 102,
    low: 99,
    close: 101,
    volume: 10,
  };
  return {
    schema_version: 3,
    event_id: "event-1",
    op_seq: 1,
    event_type: "cursor.changed",
    operation: "advance",
    base_engine_state: base,
    candles: [{ index: 0, candle }],
    state: {
      status: "ready",
      backtest_id: backtestId,
      revision_id: base.revision_id ?? "builtin",
      symbol: "TEST",
      dataset_sha256: datasetHash,
      index: 0,
      size: 1,
      can_prev: false,
      can_next: false,
      candle,
    },
  };
}

test("preserves reusable processor instances and produces a recoverable engine_state", async () => {
  const handler = createOnEventHandler();
  const first = await handler(nextEvent());

  assert.equal(first.engine_state.schema_version, ENGINE_STATE_SCHEMA_VERSION);
  assert.equal(
    first.engine_state.engine_semantics_version,
    ENGINE_SEMANTICS_VERSION,
  );
  assert.equal(first.engine_state.cursor_index, 0);
  assert.equal(first.engine_state.backtest_id, backtestId);
  assert.equal(first.engine_state.aggregator.lastIndex, 0);
  assert.deepEqual(first.indicatorValues, []);
  assert.deepEqual(
    first.engine_state.indicator.latestByIndicatorAndTimeframe,
    {},
  );
  assert.equal(first.completedBars.length, 3);
  assert.deepEqual(first.strategySignals, []);
  assert.deepEqual(first.executionIntents, []);
  assert.deepEqual(first.portfolioSnapshots, []);

  const oldState = structuredClone(first.engine_state);
  oldState.indicator.latestByIndicatorAndTimeframe["bar-change-percent"] = {
    "1m": {
      name: "bar-change-percent",
      timeframe: "1m",
      value: 1,
      completedAtIndex: 0,
    },
  };
  const recoveredHandler = createOnEventHandler();
  recoveredHandler.applyOldState(parseEngineState(oldState));
  const restored = await recoveredHandler({
    ...nextEvent(oldState),
    event_id: "event-2",
    op_seq: 2,
    operation: "restore",
    state: { ...nextEvent().state, index: 0, can_prev: false, can_next: false },
  });

  assert.deepEqual(restored.engine_state, first.engine_state);
  assert.deepEqual(restored.completedBars, []);
});

test("rejects snapshots from an older engine implementation", () => {
  const legacyState: EngineState = {
    ...initialState(),
    schema_version: 1,
    engine_semantics_version: undefined,
  };

  assert.throws(
    () => createOnEventHandler().applyOldState(legacyState),
    /Unsupported engine state version/,
  );
});

test("indicator markers are emitted with stable indicator and candle identity", async () => {
  const handler = createOnEventHandler({
    revisionId: "a".repeat(64),
    indicators: [
      {
        name: "entry-marker",
        timeframe: "1m",
        update: (bar) => ({
          value: bar.close,
          state: null,
          markers: [
            {
              position: "atPrice",
              price: bar.close,
              shape: "arrowUp",
              color: "#089981",
              label: "Entry",
            },
          ],
        }),
      },
    ],
    indicatorVisuals: [],
    strategy: {
      update: () => [],
      applyOldState: () => {},
      getOldState: () => null,
    },
  });
  const result = await handler(nextEvent(initialState("a".repeat(64))));

  assert.deepEqual(result.indicatorMarkers, [
    {
      id: "indicator:entry-marker:1m:0:0",
      name: "entry-marker",
      timeframe: "1m",
      completedAtIndex: 0,
      position: "atPrice",
      shape: "arrowUp",
      color: "#089981",
      price: 101,
      label: "Entry",
    },
  ]);
});

test("processes every candle in an advance batch in order", async () => {
  const strategyIndexes: number[] = [];
  const handler = createOnEventHandler({
    revisionId: "builtin",
    indicatorVisuals: [],
    indicators: [
      {
        name: "batch-close",
        timeframe: "1m",
        update(bar, previousState) {
          return {
            value: bar.close,
            state: ((previousState as number | null) ?? 0) + 1,
          };
        },
      },
    ],
    strategy: {
      update(values) {
        const indicator = values.find(({ name }) => name === "batch-close");
        if (indicator === undefined || indicator.value === null) return [];
        strategyIndexes.push(indicator.completedAtIndex);
        return [
          {
            kind: "order",
            id: `batch:${indicator.completedAtIndex}`,
            strategy: "batch",
            side: "buy",
            effect: "open",
            type: "market",
            timeframe: indicator.timeframe,
            completedAtIndex: indicator.completedAtIndex,
            fastValue: indicator.value,
            slowValue: 1,
          },
        ];
      },
      applyOldState() {},
      getOldState: () => null,
    },
  });

  const event = nextEvent();
  const candles = [0, 1, 2].map((index) => ({
    index,
    candle: {
      timestamp: index * 60_000,
      open: 100 + index,
      high: 102 + index,
      low: 99 + index,
      close: 101 + index,
      volume: 10,
    },
  }));
  event.state.index = 2;
  event.state.size = 3;
  event.state.can_prev = true;
  event.state.can_next = false;
  event.state.candle = candles[2]!.candle;
  event.candles = candles;

  const result = await handler(event);
  assert.deepEqual(
    result.indicatorValues.map(({ completedAtIndex }) => completedAtIndex),
    [0, 1, 2],
  );
  assert.deepEqual(strategyIndexes, [0, 1, 2]);
  assert.deepEqual(
    result.strategySignals.map(({ completedAtIndex }) => completedAtIndex),
    [0, 1, 2],
  );
  assert.equal(result.engine_state.cursor_index, 2);
  assert.equal(result.engine_state.aggregator.lastIndex, 2);
});

test("processing a dataset in consecutive Runner batches matches one complete batch", async () => {
  const candles = Array.from({ length: 6 }, (_, index) => ({
    index,
    candle: {
      timestamp: index * 60_000,
      open: 100 + index,
      high: 102 + index,
      low: 99 + index,
      close: 101 + index,
      volume: 10,
    },
  }));
  const makeRuntime = (): UserRuntime => {
    let strategyUpdates = 0;
    return {
      revisionId: "builtin",
      indicatorVisuals: [],
      indicators: [
        {
          name: "runner-close",
          timeframe: "1m",
          update(bar, previousState) {
            return {
              value: bar.close,
              state: ((previousState as number | null) ?? 0) + 1,
            };
          },
        },
      ],
      strategy: {
        update(values) {
          const value = values.find(({ name }) => name === "runner-close");
          if (value === undefined || value.value === null) return [];
          strategyUpdates++;
          const order = {
            kind: "order" as const,
            id: `runner:${value.completedAtIndex}`,
            strategy: "runner-test",
            type: "market" as const,
            timeframe: value.timeframe,
            completedAtIndex: value.completedAtIndex,
            fastValue: value.value,
            slowValue: 0,
          };
          return strategyUpdates % 2 === 1
            ? [{ ...order, side: "buy", effect: "open" }]
            : [{ ...order, side: "sell", effect: "close" }];
        },
        applyOldState(state) {
          if (typeof state === "object" && state !== null && "updates" in state) {
            const updates = (state as { updates?: unknown }).updates;
            strategyUpdates = Number.isSafeInteger(updates)
              ? (updates as number)
              : 0;
          } else {
            strategyUpdates = 0;
          }
        },
        getOldState: () => ({ updates: strategyUpdates }),
      },
    };
  };
  const fullEvent = nextEvent(initialState());
  fullEvent.candles = candles;
  fullEvent.state.size = candles.length;
  fullEvent.state.index = candles.length - 1;
  fullEvent.state.candle = candles[candles.length - 1]!.candle;
  fullEvent.state.can_prev = true;
  fullEvent.state.can_next = false;
  const fullResult = await createOnEventHandler(makeRuntime())(fullEvent);

  const chunkHandler = createOnEventHandler(makeRuntime());
  const firstEvent = nextEvent(initialState());
  firstEvent.event_id = "runner-chunk-1";
  firstEvent.candles = candles.slice(0, 3);
  firstEvent.state.size = candles.length;
  firstEvent.state.index = 2;
  firstEvent.state.candle = candles[2]!.candle;
  firstEvent.state.can_prev = true;
  firstEvent.state.can_next = true;
  const firstResult = await chunkHandler.processSequentially(firstEvent);

  const secondEvent = nextEvent(firstResult.engine_state);
  secondEvent.event_id = "runner-chunk-2";
  secondEvent.candles = candles.slice(3);
  secondEvent.state.size = candles.length;
  secondEvent.state.index = 5;
  secondEvent.state.candle = candles[5]!.candle;
  secondEvent.state.can_prev = true;
  secondEvent.state.can_next = false;
  secondEvent.base_engine_state = firstResult.engine_state;
  const secondResult = await chunkHandler.processSequentially(secondEvent);

  assert.deepEqual(
    [...firstResult.indicatorValues, ...secondResult.indicatorValues],
    fullResult.indicatorValues,
  );
  assert.deepEqual(
    [...firstResult.strategySignals, ...secondResult.strategySignals],
    fullResult.strategySignals,
  );
  assert.deepEqual(secondResult.engine_state, fullResult.engine_state);
  assert.deepEqual(
    [...firstResult.executionIntents, ...secondResult.executionIntents].map(
      ({ payload }) => payload,
    ),
    fullResult.executionIntents.map(({ payload }) => payload),
  );
});

test("uses timeframe choices from the active user revision", async () => {
  const revisionId = "e".repeat(64);
  const handler = createOnEventHandler({
    revisionId,
    indicators: [],
    indicatorVisuals: [],
    strategy: {
      update: () => [],
      applyOldState: () => {},
      getOldState: () => ({}),
    },
    aggregatorTimeframes: [2, 15],
  });
  const event = nextEvent();
  event.operation = "reset";
  event.base_engine_state = null;
  event.state.revision_id = revisionId;

  const result = await handler(event);
  assert.deepEqual(result.engine_state.aggregator.timeframes, [
    { label: "2m", minutes: 2 },
    { label: "15m", minutes: 15 },
  ]);
});

test("runs a user revision through indicators, strategy and snapshots", async () => {
  const revisionId = "a".repeat(64);
  const runtime: UserRuntime = {
    revisionId,
    indicatorVisuals: [],
    indicators: [
      {
        name: "custom-double-close",
        timeframe: "1m",
        update(bar, previous) {
          assert.equal(previous, null);
          const value = bar.close * 2;
          return { value, state: value };
        },
      },
    ],
    strategy: {
      update(values) {
        const custom = values.find(({ name }) => name === "custom-double-close");
        if (custom?.value == null) return [];
        return [
          {
            kind: "order",
            id: `custom:${custom.completedAtIndex}`,
            strategy: "custom",
            side: "buy",
            effect: "open",
            type: "market",
            timeframe: custom.timeframe,
            completedAtIndex: custom.completedAtIndex,
            fastValue: custom.value,
            slowValue: 1,
          },
        ];
      },
      applyOldState() {},
      getOldState() {
        return null;
      },
    },
  };
  const handler = createOnEventHandler(runtime);
  const result = await handler(nextEvent(initialState(revisionId)));

  assert.equal(result.engine_state.revision_id, revisionId);
  assert.equal(
    result.indicatorValues.find(({ name }) => name === "custom-double-close")
      ?.value,
    202,
  );
  assert.ok(result.strategySignals.some(({ strategy }) => strategy === "custom"));
  assert.equal(result.executionIntents.length, 1);
  assert.equal(result.executionIntents[0]?.payload.action, "buy");
  assert.equal(result.executionIntents[0]?.payload.price, 101);
  assert.equal(result.executionIntents[0]?.payload.equity, 10_000);
  assert.equal(result.engine_state.executor.portfolio.cash, 0);
  assert.equal(result.engine_state.strategy, null);
});

test("runs explicit strategy orders with the configured cash-only pyramiding policy", async () => {
  const revisionId = "c".repeat(64);
  const handler = createOnEventHandler({
    revisionId,
    indicators: [],
    indicatorVisuals: [],
    strategy: {
      execution: {
        pyramiding: {
          enabled: true,
          maxEntries: 3,
          entryCashFraction: 0.25,
        },
      },
      update: () => [
        {
          kind: "order",
          id: "first-entry",
          strategy: "order-test",
          side: "buy",
          effect: "open",
          type: "market",
          timeframe: "1m",
          completedAtIndex: 0,
        },
      ],
      applyOldState() {},
      getOldState: () => null,
    },
  });

  const result = await handler(nextEvent(initialState(revisionId)));

  assert.equal(result.strategySignals.length, 1);
  assert.equal(result.strategySignals[0]?.action, "buy");
  assert.equal(result.executionIntents.length, 1);
  assert.ok(
    Math.abs((result.executionIntents[0]?.payload.quantity ?? 0) - 2500 / 101) <
      1e-10,
  );
  assert.equal(result.executionIntents[0]?.payload.cash, 7_500);
  assert.equal(result.engine_state.executor.portfolio.longLots.length, 1);
  assert.equal(result.portfolioSnapshots.length, 1);
  assert.equal(result.portfolioSnapshots[0]?.index, 0);
  assert.deepEqual(
    result.portfolioSnapshots[0]?.portfolio,
    result.engine_state.executor.portfolio,
  );
  assert.equal(result.engine_state.executor.pendingOrders.length, 0);
});

test("provides post-fill portfolio and recent execution context to Strategy", async () => {
  const revisionId = "d".repeat(64);
  const seen: Array<{
    index: number;
    quantity: number;
    fills: number;
    fillSide?: string;
  }> = [];
  const handler = createOnEventHandler({
    revisionId,
    indicators: [],
    indicatorVisuals: [],
    strategy: {
      update(_values, context) {
        seen.push({
          index: context!.index,
          quantity: context!.portfolio.long.quantity,
          fills: context!.fills.length,
          fillSide: context!.fills[0]?.positionSide,
        });
        if (context!.index !== 0) return [];
        return [
          {
            kind: "order",
            id: "context-limit",
            strategy: "context-test",
            positionSide: "long",
            action: "open",
            type: "limit",
            timeframe: "1m",
            completedAtIndex: 0,
            price: 99,
          },
        ];
      },
      applyOldState() {},
      getOldState: () => null,
    },
  });
  const firstCandle = {
    timestamp: 0,
    open: 100,
    high: 102,
    low: 100,
    close: 101,
    volume: 10,
  };
  const secondCandle = {
    timestamp: 60_000,
    open: 100,
    high: 102,
    low: 98,
    close: 100,
    volume: 10,
  };
  const event: CursorEvent = {
    ...nextEvent(initialState(revisionId)),
    event_id: "context-event",
    candles: [
      { index: 0, candle: firstCandle },
      { index: 1, candle: secondCandle },
    ],
    state: {
      ...nextEvent(initialState(revisionId)).state,
      index: 1,
      size: 2,
      can_prev: true,
      can_next: false,
      candle: secondCandle,
    },
  };

  const result = await handler(event);

  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0], {
    index: 0,
    quantity: 0,
    fills: 0,
    fillSide: undefined,
  });
  assert.equal(seen[1]?.index, 1);
  assert.ok(Math.abs((seen[1]?.quantity ?? 0) - 10_000 / 99) < 1e-10);
  assert.equal(seen[1]?.fills, 1);
  assert.equal(seen[1]?.fillSide, "long");
  assert.equal(result.executionIntents.length, 1);
  assert.equal(result.executionIntents[0]?.payload.index, 1);
  assert.equal(result.executionIntents[0]?.payload.positionSide, "long");
});

test("rejects legacy buy/sell signals returned by a previously compiled strategy", async () => {
  const handler = createOnEventHandler({
    revisionId: "builtin",
    indicators: [],
    indicatorVisuals: [],
    strategy: {
      update: () =>
        [
          {
            id: "legacy-buy",
            strategy: "legacy",
            action: "buy",
            timeframe: "1m",
            completedAtIndex: 0,
            fastValue: 1,
            slowValue: 0,
          },
        ] as unknown as ReturnType<UserRuntime["strategy"]["update"]>,
      applyOldState() {},
      getOldState: () => null,
    },
  });

  await assert.rejects(
    handler(nextEvent(initialState())),
    /must return only StrategyOrderIntent values/,
  );
});

test("restores pending entries and replays tranche fills deterministically after rewind", async () => {
  const revisionId = "7".repeat(64);
  const handler = createOnEventHandler({
    revisionId,
    indicators: [
      {
        name: "rewind-close",
        timeframe: "1m",
        update: (bar) => ({ value: bar.close, state: null }),
      },
    ],
    indicatorVisuals: [],
    executionConfig: {
      pyramiding: {
        enabled: true,
        maxEntries: 3,
        entryCashFraction: 0.25,
      },
      margin: {
        initialMarginFraction: 0.5,
        maintenanceMarginFraction: 0.25,
      },
    },
    strategy: {
      update(values) {
        const index = values.find(
          ({ name }) => name === "rewind-close",
        )?.completedAtIndex;
        if (index === undefined) return [];
        if (index === 0) {
          return [
            {
              kind: "order",
              id: "opening-limit",
              strategy: "rewind-test",
              side: "buy",
              effect: "open",
              type: "limit",
              timeframe: "1m",
              completedAtIndex: index,
              price: 99,
            },
          ];
        }
        if (index === 1) {
          return [
            {
              kind: "order",
              id: "market-add",
              strategy: "rewind-test",
              side: "buy",
              effect: "add",
              type: "market",
              timeframe: "1m",
              completedAtIndex: index,
            },
            {
              kind: "order",
              id: "pending-add",
              strategy: "rewind-test",
              side: "buy",
              effect: "add",
              type: "limit",
              timeframe: "1m",
              completedAtIndex: index,
              price: 97,
            },
          ];
        }
        return [];
      },
      applyOldState() {},
      getOldState: () => null,
    },
  });
  const candles = [
    {
      timestamp: 0,
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 1,
    },
    {
      timestamp: 60_000,
      open: 100,
      high: 101,
      low: 98,
      close: 100,
      volume: 1,
    },
    {
      timestamp: 120_000,
      open: 98,
      high: 100,
      low: 96,
      close: 98,
      volume: 1,
    },
  ] as const;
  const base = initialState(revisionId);
  const makeEvent = (
    engineState: EngineState,
    index: number,
    eventId: string,
  ): CursorEvent => {
    const event = nextEvent(engineState);
    const candle = candles[index]!;
    event.event_id = eventId;
    event.candles = [{ index, candle }];
    event.base_engine_state = engineState;
    event.state.revision_id = revisionId;
    event.state.size = candles.length;
    event.state.index = index;
    event.state.candle = candle;
    event.state.can_prev = index > 0;
    event.state.can_next = index < candles.length - 1;
    return event;
  };

  const first = await handler.processSequentially(makeEvent(base, 0, "bar-0"));
  const second = await handler.processSequentially(
    makeEvent(first.engine_state, 1, "bar-1"),
  );
  assert.equal(second.engine_state.executor.portfolio.longLots.length, 2);
  assert.equal(second.engine_state.executor.pendingOrders.length, 1);
  assert.equal(second.executionIntents.length, 2);

  const thirdEvent = makeEvent(second.engine_state, 2, "bar-2-original");
  const original = await handler.processSequentially(thirdEvent);
  assert.equal(original.executionIntents.length, 1);
  assert.equal(original.engine_state.executor.portfolio.longLots.length, 3);
  assert.equal(original.engine_state.executor.pendingOrders.length, 0);

  handler.rewindSequential(second.engine_state);
  const replayed = await handler.processSequentially(
    makeEvent(second.engine_state, 2, "bar-2-replayed"),
  );

  assert.deepEqual(replayed.engine_state, original.engine_state);
  assert.deepEqual(
    replayed.executionIntents.map(({ payload }) => payload),
    original.executionIntents.map(({ payload }) => payload),
  );
  assert.notEqual(
    replayed.executionIntents[0]?.eventId,
    original.executionIntents[0]?.eventId,
  );
});

test("keeps all strategy signals for Runner adaptive chunking", async () => {
  const revisionId = "9".repeat(64);
  const handler = createOnEventHandler({
    revisionId,
    indicators: [],
    indicatorVisuals: [],
    strategy: {
      update() {
        return Array.from({ length: 5 }, (_, index) => ({
          kind: "order" as const,
          id: `too-many:${index}`,
          strategy: "too-many-signals",
          side: "buy" as const,
          effect: "open" as const,
          type: "market" as const,
          timeframe: "1m",
          completedAtIndex: 0,
          fastValue: 1,
          slowValue: 0,
        }));
      },
      applyOldState() {},
      getOldState: () => null,
    },
  });

  const result = await handler(nextEvent(initialState(revisionId)));
  assert.equal(result.strategySignals.length, 5);
});

test("rewinds sequential processors to retry a smaller Runner chunk", async () => {
  const revisionId = "8".repeat(64);
  const makeRuntime = (): UserRuntime => {
    let updates = 0;
    return {
      revisionId,
      indicators: [],
      indicatorVisuals: [],
      strategy: {
        update() {
          updates++;
          return Array.from({ length: 5 }, (_, signalIndex) => ({
            kind: "order" as const,
            id: `retry:${updates}:${signalIndex}`,
            strategy: "retry",
            side: "buy" as const,
            effect: "open" as const,
            type: "market" as const,
            timeframe: "1m",
            completedAtIndex: updates - 1,
            fastValue: 1,
            slowValue: 0,
          }));
        },
        applyOldState(state) {
          updates =
            typeof state === "object" &&
            state !== null &&
            "updates" in state &&
            Number.isSafeInteger((state as { updates: unknown }).updates)
              ? ((state as { updates: number }).updates ?? 0)
              : 0;
        },
        getOldState: () => ({ updates }),
      },
    };
  };
  const base = initialState(revisionId);
  const candleEvents = [0, 1].map((index) => ({
    index,
    candle: {
      timestamp: index * 60_000,
      open: 100 + index,
      high: 102 + index,
      low: 99 + index,
      close: 101 + index,
      volume: 10,
    },
  }));
  const eventFor = (
    state: EngineState,
    candles: typeof candleEvents,
  ): CursorEvent => {
    const event = nextEvent(state);
    const last = candles[candles.length - 1]!;
    event.candles = candles;
    event.state.size = 2;
    event.state.index = last.index;
    event.state.candle = last.candle;
    event.state.can_prev = last.index > 0;
    event.state.can_next = last.index < 1;
    return event;
  };

  const full = await createOnEventHandler(makeRuntime()).processSequentially(
    eventFor(base, candleEvents),
  );
  const handler = createOnEventHandler(makeRuntime());
  const oversized = await handler.processSequentially(
    eventFor(base, candleEvents),
  );
  handler.rewindSequential(base);
  const first = await handler.processSequentially(
    eventFor(base, candleEvents.slice(0, 1)),
  );
  const second = await handler.processSequentially(
    eventFor(first.engine_state, candleEvents.slice(1)),
  );

  assert.equal(oversized.strategySignals.length, 10);
  assert.deepEqual(
    [...first.strategySignals, ...second.strategySignals],
    full.strategySignals,
  );
  assert.deepEqual(second.engine_state, full.engine_state);
});

test("one strategy consumes indicator updates from multiple timeframes", async () => {
  const revisionId = "d".repeat(64);
  const aggregator = new Aggregator([120_000]).getOldState();
  const base: EngineState = {
    ...initialState(revisionId),
    aggregator,
    config_hash: createHash("sha256")
      .update(JSON.stringify(aggregator.timeframes))
      .update(`engine-semantics-v${ENGINE_SEMANTICS_VERSION}\0`)
      .update(revisionId)
      .digest("hex"),
  };
  const strategyInputs: string[][] = [];
  const handler = createOnEventHandler({
    revisionId,
    aggregatorTimeframes: [2],
    indicatorVisuals: [],
    indicators: [
      {
        name: "source-close",
        timeframe: "1m",
        update: (bar) => ({ value: bar.close, state: bar.close }),
      },
      {
        name: "two-minute-close",
        timeframe: "2m",
        update: (bar) => ({ value: bar.close, state: bar.close }),
      },
    ],
    strategy: {
      update(values) {
        strategyInputs.push(
          values
            .filter(({ name }) => name.endsWith("-close"))
            .map(({ name, timeframe }) => `${name}:${timeframe}`)
            .sort(),
        );
        return [];
      },
      applyOldState() {},
      getOldState: () => null,
    },
  });

  const firstEvent = nextEvent(base);
  firstEvent.state.size = 3;
  const first = await handler(firstEvent);
  const secondCandle = {
    ...firstEvent.state.candle!,
    timestamp: 120_000,
    close: 102,
  };
  const secondEvent: CursorEvent = {
    ...firstEvent,
    event_id: "event-2",
    op_seq: 2,
    base_engine_state: first.engine_state,
    candles: [{ index: 1, candle: secondCandle }],
    state: {
      ...firstEvent.state,
      index: 1,
      candle: secondCandle,
    },
  };
  await handler(secondEvent);

  assert.deepEqual(strategyInputs, [
    ["source-close:1m"],
    ["source-close:1m", "two-minute-close:2m"],
  ]);
});

test("restoring a cursor snapshot makes the next advance deterministic", async () => {
  const revisionId = "6".repeat(64);
  const makeHandler = () => {
    let strategyUpdates = 0;
    return createOnEventHandler({
      revisionId,
      indicators: [
        {
          name: "restore-close",
          timeframe: "1m",
          update: (bar) => ({ value: bar.close, state: null }),
        },
      ],
      indicatorVisuals: [],
      strategy: {
        update(values) {
          strategyUpdates++;
          const index = values.find(
            ({ name }) => name === "restore-close",
          )?.completedAtIndex;
          if (index !== 0) return [];
          return [
            {
              kind: "order",
              id: "restored-pending-entry",
              strategy: "restore-test",
              side: "buy",
              effect: "open",
              type: "limit",
              timeframe: "1m",
              completedAtIndex: index,
              price: 99,
            },
          ];
        },
        applyOldState(state) {
          strategyUpdates =
            typeof state === "object" &&
            state !== null &&
            "updates" in state &&
            Number.isSafeInteger((state as { updates: unknown }).updates)
              ? ((state as { updates: number }).updates ?? 0)
              : 0;
        },
        getOldState: () => ({ updates: strategyUpdates }),
      },
    });
  };
  const candles = [
    {
      timestamp: 0,
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 1,
    },
    {
      timestamp: 60_000,
      open: 100,
      high: 101,
      low: 98,
      close: 100,
      volume: 1,
    },
  ] as const;
  const eventFor = (
    state: EngineState,
    index: number,
    eventId: string,
    opSeq: number,
    operation: CursorEvent["operation"] = "advance",
  ): CursorEvent => {
    const candle = candles[index]!;
    const event = nextEvent(state);
    event.event_id = eventId;
    event.op_seq = opSeq;
    event.operation = operation;
    event.base_engine_state = state;
    event.candles = operation === "advance" ? [{ index, candle }] : [];
    event.state = {
      ...event.state,
      revision_id: revisionId,
      index,
      size: candles.length,
      candle,
      can_prev: index > 0,
      can_next: index < candles.length - 1,
    };
    return event;
  };

  const handler = makeHandler();
  const first = await handler(
    eventFor(initialState(revisionId), 0, "advance-0", 1),
  );
  assert.equal(first.engine_state.executor.pendingOrders.length, 1);

  const original = await handler(
    eventFor(first.engine_state, 1, "advance-1-original", 2),
  );
  assert.equal(original.executionIntents.length, 1);

  const restored = await handler(
    eventFor(first.engine_state, 0, "restore-0", 3, "restore"),
  );
  assert.deepEqual(restored.engine_state, first.engine_state);
  assert.deepEqual(restored.executionIntents, []);

  const replayed = await handler(
    eventFor(restored.engine_state, 1, "advance-1-replayed", 4),
  );
  assert.deepEqual(replayed.engine_state, original.engine_state);
  assert.deepEqual(replayed.completedBars, original.completedBars);
  assert.deepEqual(replayed.indicatorValues, original.indicatorValues);
  assert.deepEqual(replayed.indicatorMarkers, original.indicatorMarkers);
  assert.deepEqual(replayed.strategySignals, original.strategySignals);
  assert.deepEqual(
    replayed.executionIntents.map(({ payload }) => payload),
    original.executionIntents.map(({ payload }) => payload),
  );
});

test("restores component state through applyOldState", () => {
  const old = initialState();
  const aggregator = new Aggregator();
  const indicators = new Indicators();
  const executor = new Executor();

  aggregator.applyOldState(old.aggregator);
  indicators.applyOldState(old.indicator);
  executor.applyOldState(old.executor);

  assert.deepEqual(aggregator.getOldState(), old.aggregator);
  assert.deepEqual(indicators.getOldState(), old.indicator);
  assert.deepEqual(executor.getOldState(), old.executor);
});

test("drops the removed metric from the previous indicator snapshot format", () => {
  const indicators = new Indicators();
  indicators.applyOldState({
    version: 1,
    latestByTimeframe: {
      "5m": {
        name: "bar-change-percent",
        timeframe: "5m",
        value: 1,
        completedAtIndex: 4,
      },
    },
  });

  assert.deepEqual(indicators.getOldState(), {
    version: 2,
    configuredIndicators: [],
    latestByIndicatorAndTimeframe: {},
    updaterStates: {},
  });
});

test("drops unregistered indicator values from version 2 snapshots", () => {
  const indicators = new Indicators([
    {
      name: "registered",
      timeframe: "1m",
      update: (bar) => ({ value: bar.close, state: bar.close }),
    },
  ]);
  indicators.applyOldState({
    version: 2,
    latestByIndicatorAndTimeframe: {
      "bar-change-percent": {
        "1m": {
          name: "bar-change-percent",
          timeframe: "1m",
          value: 1,
          completedAtIndex: 4,
        },
      },
      registered: {
        "1m": {
          name: "registered",
          timeframe: "1m",
          value: 101,
          completedAtIndex: 4,
        },
      },
    },
    updaterStates: {},
  });

  assert.deepEqual(
    Object.keys(indicators.getOldState().latestByIndicatorAndTimeframe),
    ["registered"],
  );
});

test("Indicators.update runs only the updaters owned by a completed bar timeframe", () => {
  const calls: string[] = [];
  const makeUpdater = (name: string): IndicatorUpdater => ({
    name,
    timeframe: "5m",
    update(bar: OhlcvBar, previousState: unknown) {
      calls.push(`${name}:${bar.time}`);
      return { value: bar.close, state: previousState };
    },
  });
  const indicators = new Indicators([
    makeUpdater("first"),
    makeUpdater("second"),
  ]);
  assert.deepEqual(indicators.getOldState().configuredIndicators, [
    { name: "first", timeframe: "5m" },
    { name: "second", timeframe: "5m" },
  ]);
  const bar: CompletedBar = {
    timeframe: "5m",
    bucketStart: 0,
    completedAtIndex: 4,
    candle: {
      timestamp: 0,
      open: 100,
      high: 102,
      low: 99,
      close: 101,
      volume: 10,
    },
  };

  const values = indicators.update([bar]);

  assert.deepEqual(calls, ["first:0", "second:0"]);
  assert.deepEqual(values.map(({ name }) => name), ["first", "second"]);
  assert.deepEqual(
    indicators.update([{ ...bar, timeframe: "1h" }]),
    [],
  );
  assert.deepEqual(calls, ["first:0", "second:0"]);
  assert.deepEqual(
    Object.keys(indicators.getOldState().latestByIndicatorAndTimeframe).sort(),
    ["first", "second"],
  );
  assert.deepEqual(indicators.getOldState().configuredIndicators, [
    { name: "first", timeframe: "5m" },
    { name: "second", timeframe: "5m" },
  ]);
});

test("persisted user indicator state resumes identically after an engine restore", () => {
  const completedBars: CompletedBar[] = [101, 103, 104].map(
    (close, completedAtIndex) => ({
      timeframe: "1h",
      bucketStart: completedAtIndex * 3_600_000,
      completedAtIndex,
      candle: {
        timestamp: completedAtIndex * 3_600_000,
        open: close - 1,
        high: close + 1,
        low: close - 2,
        close,
        volume: 10,
      },
    }),
  );
  const createCalculator = (): IndicatorUpdater => ({
    name: "running-total",
    timeframe: "1h",
    update(bar, previousState) {
      const previous =
        typeof previousState === "number" ? previousState : 0;
      const value = previous + bar.close;
      return { value, state: value };
    },
  });
  const uninterrupted = new Indicators([createCalculator()]);
  uninterrupted.update(completedBars);

  const firstPass = new Indicators([createCalculator()]);
  firstPass.update(completedBars.slice(0, 1));
  const restored = new Indicators([createCalculator()]);
  restored.applyOldState(firstPass.getOldState());
  restored.update(completedBars.slice(1));

  assert.deepEqual(restored.getOldState(), uninterrupted.getOldState());
});

test("replays old cursor history from Master-owned candles", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify([
        {
          index: 0,
          candle: {
            timestamp: 0,
            open: 100,
            high: 102,
            low: 99,
            close: 101,
            volume: 10,
          },
        },
      ]),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  try {
    const event = nextEvent();
    const replayed = await createOnEventHandler()({
      ...event,
      operation: "replay",
      base_engine_state: null,
    });
    assert.equal(replayed.engine_state.cursor_index, 0);
    assert.equal(replayed.engine_state.aggregator.lastIndex, 0);
    assert.deepEqual(replayed.completedBars, []);
    assert.deepEqual(replayed.indicatorValues, []);
    assert.deepEqual(replayed.executionIntents, []);
    assert.equal(
      "bar-change-percent" in
        replayed.engine_state.indicator.latestByIndicatorAndTimeframe,
      false,
    );
  } finally {
    globalThis.fetch = previousFetch;
  }
});
