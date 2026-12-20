import { createHash } from "node:crypto";

import { Aggregator } from "../aggregator/aggregator.js";
import {
  type Candle,
  type CompletedBar,
} from "../aggregator/candle-aggregator.js";
import type { CursorEvent } from "../events/cursor-event.js";
import {
  createStrategyContext,
  Executor,
  normalizeStrategyOrderIntent,
  type ExecutionIntent,
} from "../executor/executor.js";
import type { PortfolioState } from "../portfolio/portfolio.js";
import {
  Indicators,
  type IndicatorValue,
} from "../indicators/indicators.js";
import type { IndicatorMarker } from "../indicators/series/types.js";
import type {
  StrategyContext,
  StrategyOrderIntent,
  StrategySignalRecord,
} from "../strategy/strategy.js";
import {
  assertCurrentEngineSemantics,
  ENGINE_SEMANTICS_VERSION,
  ENGINE_STATE_SCHEMA_VERSION,
  parseEngineState,
  type EngineState,
} from "../state/engine-state.js";
import { toOhlcvBar } from "../utils/to-ohlcv-bar.js";
import type { UserRuntime } from "../workspace/runtime.js";

export interface OnEventResult {
  engine_state: EngineState;
  completedBars: CompletedBar[];
  indicatorValues: IndicatorValue[];
  indicatorMarkers: IndicatorMarker[];
  strategySignals: StrategySignalRecord[];
  executionIntents: ExecutionIntent[];
  portfolioSnapshots: Array<{ index: number; portfolio: PortfolioState }>;
}

export type OnEventHandler = ((event: CursorEvent) => Promise<OnEventResult>) & {
  applyOldState(state: EngineState | null): void;
  processSequentially(event: CursorEvent): Promise<OnEventResult>;
  rewindSequential(state: EngineState): void;
};

const REPLAY_PAGE_SIZE = 1_000;

interface Processors {
  aggregator: Aggregator;
  indicators: Indicators;
  strategy: StrategyProcessor;
  executor: Executor;
}

interface StrategyProcessor {
  update(
    values: readonly IndicatorValue[],
    context: StrategyContext,
  ): unknown;
  applyOldState(state: unknown): void;
  getOldState(): unknown;
}

type ProcessorResult = Pick<
  OnEventResult,
  | "completedBars"
  | "indicatorValues"
  | "indicatorMarkers"
  | "strategySignals"
  | "executionIntents"
  | "portfolioSnapshots"
>;

/**
 * Creates the in-memory processing runtime. The concrete processor instances
 * intentionally live for the lifetime of the consumer and are restored through
 * applyOldState after a restart or before each operation.
 */
export function createOnEventHandler(userRuntime: UserRuntime | null = null): OnEventHandler {
  // Processor order is intentional: aggregation -> indicators -> account events
  // -> strategy -> new orders.
  const aggregator = new Aggregator(
    userRuntime?.aggregatorTimeframes?.map((minutes) => minutes * 60_000),
  );
  const indicators = new Indicators(userRuntime?.indicators ?? []);
  const strategy = userRuntime?.strategy ?? createEmptyStrategy();
  const executor = new Executor(
    userRuntime?.executionConfig ?? userRuntime?.strategy.execution,
  );
  const processors = { aggregator, indicators, strategy, executor };
  let sequentialEngineState: EngineState | null = null;

  function applyOldState(state: EngineState | null): void {
    if (state === null) {
      aggregator.applyOldState(null);
      indicators.applyOldState(null);
      strategy.applyOldState(null);
      executor.applyOldState(null);
      return;
    }

    const oldState = parseEngineState(state);
    assertCurrentEngineSemantics(oldState);
    aggregator.applyOldState(oldState.aggregator);
    const activeConfigHash = createHash("sha256")
      .update(JSON.stringify(aggregator.getOldState().timeframes))
      .update(`engine-semantics-v${ENGINE_SEMANTICS_VERSION}\0`)
      .update(userRuntime?.revisionId === "builtin" ? "" : userRuntime?.revisionId ?? "")
      .digest("hex");
    if (oldState.config_hash !== activeConfigHash) {
      throw new Error(
        "Persisted engine_state uses a different aggregator configuration",
      );
    }
    indicators.applyOldState(oldState.indicator);
    strategy.applyOldState(oldState.strategy);
    executor.applyOldState(oldState.executor);
  }

  const handler = async (event: CursorEvent): Promise<OnEventResult> => {
    let result: ProcessorResult = emptyResult();
    const operation: string = event.operation;

    if (operation === "reset") {
      applyOldState(null);
    }

    if (operation === "restore") {
      if (event.base_engine_state === null) {
        throw new Error("Restore operation is missing its engine_state snapshot");
      }
      const restored = parseEngineState(event.base_engine_state);
      assertStatePosition(restored, event);
      applyOldState(restored);
      return {
        engine_state: makeEngineState(event, processors),
        ...emptyResult(),
      };
    }

    if (operation === "advance") {
      result = await processAdvance(event, processors, applyOldState);
    }

    if (operation === "replay") {
      applyOldState(null);
      result = await replayThroughCursor(event, processors);
    }

    if (
      operation !== "reset" &&
      operation !== "restore" &&
      operation !== "advance" &&
      operation !== "replay"
    ) {
      throw new Error(`Unsupported cursor operation '${operation}'`);
    }

    return {
      engine_state: makeEngineState(event, processors),
      ...result,
    };
  };

  const processSequentially = async (
    event: CursorEvent,
  ): Promise<OnEventResult> => {
    if (event.operation !== "advance") {
      throw new Error("Sequential processing only supports advance operations");
    }
    if (event.base_engine_state === null) {
      throw new Error("Advance operation is missing its base engine_state");
    }
    const base = parseEngineState(event.base_engine_state);
    assertAdvancePosition(base, event);
    if (sequentialEngineState === null) {
      applyOldState(base);
    } else if (event.base_engine_state !== sequentialEngineState) {
      throw new Error("Sequential Runner state does not match the previous batch");
    }

    // Keep the processor instances hot across batches. Only the first batch
    // restores a snapshot; subsequent batches continue from in-memory state.
    const result = await processAdvance(event, processors, applyOldState, false);
    const engine_state = makeEngineState(event, processors);
    sequentialEngineState = engine_state;
    return { engine_state, ...result };
  };

  const rewindSequential = (state: EngineState): void => {
    applyOldState(parseEngineState(state));
    sequentialEngineState = state;
  };

  return Object.assign(handler, {
    applyOldState,
    processSequentially,
    rewindSequential,
  });
}

function createEmptyStrategy(): StrategyProcessor {
  return {
    update: () => [],
    applyOldState: () => {},
    getOldState: () => null,
  };
}

function emptyResult(): ProcessorResult {
  return {
    completedBars: [],
    indicatorValues: [],
    indicatorMarkers: [],
    strategySignals: [],
    executionIntents: [],
    portfolioSnapshots: [],
  };
}

async function processAdvance(
  event: CursorEvent,
  processors: Processors,
  applyOldState: (state: EngineState | null) => void,
  restoreBaseState = true,
): Promise<ProcessorResult> {
  if (restoreBaseState) restoreAdvanceBase(event, applyOldState);
  const completedBars = processors.aggregator.updateBatch(
    event.candles,
    event.state.index!,
    event.state.size,
  );
  const completedBarsByIndex = new Map<number, CompletedBar[]>();
  for (const bar of completedBars) {
    const bars = completedBarsByIndex.get(bar.completedAtIndex) ?? [];
    bars.push(bar);
    completedBarsByIndex.set(bar.completedAtIndex, bars);
  }

  const indicatorValues: IndicatorValue[] = [];
  const indicatorMarkers: IndicatorMarker[] = [];
  const strategySignals: StrategySignalRecord[] = [];
  const executionIntents: ExecutionIntent[] = [];
  const portfolioSnapshots: Array<{ index: number; portfolio: PortfolioState }> =
    [];
  for (const [offset, { index, candle }] of event.candles.entries()) {
    const currentUpdates = processors.indicators.updateSourceBarWithMarkers(
      toOhlcvBar(candle),
      index,
    );
    const currentValues = currentUpdates.values;
    indicatorMarkers.push(...currentUpdates.markers);
    for (const bar of completedBarsByIndex.get(index) ?? []) {
      const updates = processors.indicators.updateWithMarkers([bar]);
      currentValues.push(...updates.values);
      indicatorMarkers.push(...updates.markers);
    }
    indicatorValues.push(...currentValues);
    const beforeStrategy = processors.executor.processBeforeStrategyAtIndex(
      event,
      index,
      candle,
    );
    executionIntents.push(...beforeStrategy.fills);
    const symbol = event.state.symbol;
    if (symbol === null) throw new Error("Advance event has no active symbol");
    const context = createStrategyContext(
      index,
      symbol,
      candle,
      processors.executor.portfolioSnapshot(candle.close),
      beforeStrategy.updates,
    );
    const currentOutputs = updateStrategy(
      processors.strategy,
      currentValues,
      context,
    );
    strategySignals.push(...currentOutputs.map(toStrategySignal));
    const strategyFills = processors.executor.executeAtIndex(
      event,
      index,
      candle,
      currentOutputs,
    );
    executionIntents.push(...strategyFills);
    if (beforeStrategy.fills.length > 0 || strategyFills.length > 0) {
      portfolioSnapshots.push({
        index,
        portfolio: processors.executor.getOldState().portfolio,
      });
    }
    if ((offset + 1) % 128 === 0) await yieldToEventLoop();
  }

  return {
    completedBars,
    indicatorValues,
    indicatorMarkers,
    strategySignals,
    executionIntents,
    portfolioSnapshots,
  };
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function restoreAdvanceBase(
  event: CursorEvent,
  applyOldState: (state: EngineState | null) => void,
): void {
  if (event.base_engine_state === null) {
    throw new Error("Advance operation is missing its base engine_state");
  }
  const base = parseEngineState(event.base_engine_state);
  assertAdvancePosition(base, event);
  applyOldState(base);
}

function updateStrategy(
  strategy: StrategyProcessor,
  values: readonly IndicatorValue[],
  context: StrategyContext,
): StrategyOrderIntent[] {
  const outputs = strategy.update(values, context);
  if (!Array.isArray(outputs)) {
    throw new Error("User strategy update() must return an array");
  }
  if (
    outputs.some(
      (output) => !isRecord(output) || output.kind !== "order",
    )
  ) {
    throw new Error(
      "User strategy update() must return only StrategyOrderIntent values",
    );
  }
  return outputs as StrategyOrderIntent[];
}

function toStrategySignal(output: StrategyOrderIntent): StrategySignalRecord {
  const normalized = normalizeStrategyOrderIntent(output);
  return {
    id: `order:${output.completedAtIndex}:${output.id}`,
    strategy: output.strategy,
    action: normalized.side,
    positionSide: normalized.positionSide,
    effect: normalized.effect,
    timeframe: output.timeframe,
    completedAtIndex: output.completedAtIndex,
    fastValue: output.fastValue ?? 0,
    slowValue: output.slowValue ?? 0,
    ...(output.stopLossPercent === undefined
      ? {}
      : { stopLossPercent: output.stopLossPercent }),
  };
}

async function replayThroughCursor(
  event: CursorEvent,
  processors: Processors,
): Promise<ProcessorResult> {
  const targetIndex = event.state.index;
  if (targetIndex === null) {
    return emptyResult();
  }
  const backtestId = event.state.backtest_id;
  if (backtestId === null) throw new Error("Replay event has no backtest_id");

  let from = 0;
  while (from <= targetIndex) {
    const page = await fetchMasterCandles(backtestId, from, REPLAY_PAGE_SIZE);
    if (page.length === 0) {
      throw new Error(`Master returned no candles while replaying from index ${from}`);
    }
    const candles = page
      .filter(({ index }) => index <= targetIndex)
      .map(({ index, candle }) => ({ index, candle }));
    if (candles.length === 0) break;

    const lastIndex = candles[candles.length - 1]!.index;
    await processReplayPage(event, candles, processors, targetIndex);
    from = lastIndex + 1;
  }

  // Replay rebuilds processor state, not an output batch. Retaining every
  // historical bar/value here can consume unbounded memory and create an
  // oversized JetStream result; Master only persists the final engine_state.
  return {
    completedBars: [],
    indicatorValues: [],
    indicatorMarkers: [],
    strategySignals: [],
    executionIntents: [],
    portfolioSnapshots: [],
  };
}

async function processReplayPage(
  event: CursorEvent,
  candles: Array<{ index: number; candle: Candle }>,
  processors: Processors,
  targetIndex: number,
): Promise<void> {
  // Replay uses the same layer order as advance, but discards historical outputs.
  const completedBars = processors.aggregator.updateReplayPage(
    candles,
    targetIndex,
    event.state.size,
  );

  const barsByIndex = new Map<number, CompletedBar[]>();
  for (const bar of completedBars) {
    const bars = barsByIndex.get(bar.completedAtIndex) ?? [];
    bars.push(bar);
    barsByIndex.set(bar.completedAtIndex, bars);
  }

  for (const [offset, { index, candle }] of candles.entries()) {
    const sourceUpdates = processors.indicators.updateSourceBarWithMarkers(
      toOhlcvBar(candle),
      index,
    );
    const indicatorValues = sourceUpdates.values;
    for (const bar of barsByIndex.get(index) ?? []) {
      indicatorValues.push(
        ...processors.indicators.updateWithMarkers([bar]).values,
      );
    }
    const beforeStrategy = processors.executor.processBeforeStrategyAtIndex(
      event,
      index,
      candle,
    );
    const symbol = event.state.symbol;
    if (symbol === null) throw new Error("Replay event has no active symbol");
    const context = createStrategyContext(
      index,
      symbol,
      candle,
      processors.executor.portfolioSnapshot(candle.close),
      beforeStrategy.updates,
    );
    const strategyOutputs = updateStrategy(
      processors.strategy,
      indicatorValues,
      context,
    );
    processors.executor.executeAtIndex(event, index, candle, strategyOutputs);
    if ((offset + 1) % 128 === 0) await yieldToEventLoop();
  }
}

async function fetchMasterCandles(
  backtestId: string,
  from: number,
  limit: number,
): Promise<Array<{ index: number; candle: Candle }>> {
  const masterUrl = process.env.MASTER_URL ?? "http://127.0.0.1:3000";
  const query = new URLSearchParams({
    backtest_id: backtestId,
    from: String(from),
    limit: String(limit),
  });
  const response = await fetch(`${masterUrl}/master/candles?${query}`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Master candle request failed with HTTP ${response.status}`);
  }
  const body: unknown = await response.json();
  if (!Array.isArray(body)) throw new Error("Master candle response must be an array");
  return body.map((entry, offset) => {
    if (!isRecord(entry) || !isRecord(entry.candle)) {
      throw new Error("Master returned an invalid candle page");
    }
    const index = entry.index;
    const candle = entry.candle;
    if (!Number.isSafeInteger(index) || index !== from + offset) {
      throw new Error("Master candle page is not contiguous");
    }
    const parsed: Candle = {
      timestamp: requireInteger(candle.timestamp, "timestamp"),
      open: requireFiniteNumber(candle.open, "open"),
      high: requireFiniteNumber(candle.high, "high"),
      low: requireFiniteNumber(candle.low, "low"),
      close: requireFiniteNumber(candle.close, "close"),
      volume: requireFiniteNumber(candle.volume, "volume"),
    };
    return { index: index as number, candle: parsed };
  });
}

function makeEngineState(
  event: CursorEvent,
  processors: Processors,
): EngineState {
  const aggregatorState = processors.aggregator.getOldState();
  const configHash = createHash("sha256")
    .update(JSON.stringify(aggregatorState.timeframes))
    .update(`engine-semantics-v${ENGINE_SEMANTICS_VERSION}\0`)
    .update(
      event.state.revision_id === undefined || event.state.revision_id === "builtin"
        ? ""
        : event.state.revision_id,
    )
    .digest("hex");
  return {
    schema_version: ENGINE_STATE_SCHEMA_VERSION,
    engine_semantics_version: ENGINE_SEMANTICS_VERSION,
    backtest_id: event.state.backtest_id,
    revision_id: event.state.revision_id ?? "builtin",
    cursor_index: event.state.index,
    dataset_sha256: event.state.dataset_sha256,
    config_hash: configHash,
    aggregator: aggregatorState,
    indicator: processors.indicators.getOldState(),
    executor: processors.executor.getOldState(),
    strategy: cloneJsonState(processors.strategy.getOldState(), "strategy"),
  };
}

function cloneJsonState(value: unknown, component: string): unknown {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new Error("state is undefined");
    return JSON.parse(serialized) as unknown;
  } catch {
    throw new Error(`${component} state must be JSON serializable`);
  }
}

function assertStatePosition(state: EngineState, event: CursorEvent): void {
  if (
    state.backtest_id !== event.state.backtest_id ||
    state.cursor_index !== event.state.index ||
    state.dataset_sha256 !== event.state.dataset_sha256 ||
    (state.revision_id ?? "builtin") !==
      (event.state.revision_id ?? "builtin")
  ) {
    throw new Error("Restored engine_state does not match the target cursor");
  }
}

function assertAdvancePosition(state: EngineState, event: CursorEvent): void {
  if (state.backtest_id !== event.state.backtest_id) {
    throw new Error("Base engine_state belongs to a different backtest");
  }
  const expectedFirstIndex =
    state.cursor_index === null ? 0 : state.cursor_index + 1;
  const targetIndex = event.state.index;
  if (
    targetIndex === null ||
    event.candles.length === 0 ||
    event.candles[0]!.index !== expectedFirstIndex ||
    event.candles[event.candles.length - 1]!.index !== targetIndex
  ) {
    throw new Error(
      `Cannot advance engine_state from ${state.cursor_index} to ${targetIndex}`,
    );
  }
  if (state.dataset_sha256 !== event.state.dataset_sha256) {
    throw new Error("Dataset hash changed within the active backtest");
  }
  if (
    (state.revision_id ?? "builtin") !==
    (event.state.revision_id ?? "builtin")
  ) {
    throw new Error("User code revision changed within the active backtest");
  }
}

function requireInteger(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value)) throw new Error(`Invalid candle ${name}`);
  return value as number;
}

function requireFiniteNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid candle ${name}`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
