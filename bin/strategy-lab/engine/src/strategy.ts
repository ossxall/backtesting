import { stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  BASE_TIMEFRAME,
  TIMEFRAMES,
  TIMEFRAME_MS,
  type BacktestConfig,
  type Candle,
  type IndicatorSnapshot,
  type IndicatorSnapshotMap,
  type IndicatorOutput,
  type PersistedDecision,
  type StrategyImplementation,
  type Timeframe,
  type TimeframeSnapshot,
} from "./types.ts";
import { valueAtIndex } from "./indicators.ts";
import { canonicalJson } from "./canonical.ts";
import { isSupportedCodeId } from "./dependencies.ts";

const STRATEGY_ROOT = new URL("../Strategy/", import.meta.url);
const MAX_DECISION_VALUE_BYTES = 16_384;
const MAX_DECISION_TOTAL_BYTES = 16_000_000;
const MAX_DECISIONS = 100_000;

export interface PreparedStrategy {
  implementation: StrategyImplementation | null;
  id: string;
  version: string;
  timeframes: readonly Timeframe[];
  sourceHash?: string;
}

class StrictIndicatorSnapshotMap extends Map<string, IndicatorSnapshot> {
  constructor(private readonly timeframe: Timeframe) {
    super();
  }

  private findCaseInsensitive(codeId: string): IndicatorSnapshot | undefined {
    const normalizedCodeId = codeId.toLowerCase();
    for (const [key, snapshot] of super.entries()) {
      if (key.toLowerCase() === normalizedCodeId) return snapshot;
    }
    return undefined;
  }

  override get(codeId: string): IndicatorSnapshot {
    const snapshot = super.get(codeId) ?? this.findCaseInsensitive(codeId);
    if (snapshot === undefined) {
      throw new Error(
        `Strategy requested indicator '${codeId}' that is not available in the '${this.timeframe}' timeframe.`,
      );
    }
    return snapshot;
  }

  override has(codeId: string): boolean {
    return super.has(codeId) || this.findCaseInsensitive(codeId) !== undefined;
  }
}

function validateHandlers(value: unknown, label: string): StrategyImplementation {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
  ) {
    throw new TypeError(`${label} must be a plain onTimeframeClose map.`);
  }
  const entries = Object.entries(value);
  if (
    Reflect.ownKeys(value).length !== entries.length ||
    entries.length === 0 ||
    entries.some(([timeframe, handler]) =>
      !TIMEFRAMES.includes(timeframe as Timeframe) || typeof handler !== "function"
    )
  ) {
    throw new TypeError(`${label} must contain at least one handler for a supported timeframe.`);
  }
  for (const [timeframe, handler] of entries) {
    if (handler.constructor?.name === "AsyncFunction") {
      throw new TypeError(`The '${timeframe}' timeframe handler must be synchronous.`);
    }
  }
  return { onTimeframeClose: value as StrategyImplementation["onTimeframeClose"] };
}

async function loadConfiguredStrategy(id: string): Promise<StrategyImplementation> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) {
    throw new Error(`Unknown strategy '${id}'.`);
  }
  for (const extension of [".ts", ".js"]) {
    const file = fileURLToPath(new URL(`${id}${extension}`, STRATEGY_ROOT));
    try {
      if (!(await stat(file)).isFile()) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }

    const module = await import(file) as Record<string, unknown>;
    if (Object.keys(module).length !== 1 || !Object.hasOwn(module, "onTimeframeClose")) {
      throw new TypeError(`Strategy ${file} must export only onTimeframeClose.`);
    }
    return validateHandlers(module.onTimeframeClose, `Strategy ${file} onTimeframeClose`);
  }
  throw new Error(`Unknown strategy '${id}'.`);
}

export async function prepareStrategy(
  config: BacktestConfig,
  implementation?: StrategyImplementation,
  sourceHash?: string,
): Promise<PreparedStrategy> {
  const identity = config.strategy;
  if (identity === undefined) {
    return { implementation: null, id: "", version: "", timeframes: [] };
  }
  const selected = implementation
    ? validateHandlers(implementation.onTimeframeClose, "Injected strategy onTimeframeClose")
    : await loadConfiguredStrategy(identity.id);
  const timeframes = TIMEFRAMES.filter((timeframe) =>
    Object.hasOwn(selected.onTimeframeClose, timeframe)
  );
  return {
    implementation: selected,
    id: identity.id,
    version: identity.version,
    timeframes,
    ...(sourceHash ? { sourceHash } : {}),
  };
}

export function strategyIdentity(strategy: PreparedStrategy): unknown {
  return strategy.implementation === null
    ? []
    : {
      id: strategy.id,
      version: strategy.version,
      onTimeframeClose: strategy.timeframes,
      ...(strategy.sourceHash ? { sourceHash: strategy.sourceHash } : {}),
    };
}

function indicatorSnapshotsAtIndex(
  indicators: readonly IndicatorOutput[],
  candles: readonly Candle[],
  timeframe: Timeframe,
  latestIndex: number,
): IndicatorSnapshotMap {
  const result = new StrictIndicatorSnapshotMap(timeframe);
  const previousIndex = latestIndex - 1;
  const selected = indicators.filter((indicator) => indicator.timeframe === timeframe);
  const codeKeys = new Set<string>();
  const aliasKeys = new Set<string>();
  const explicitCodeKeys = new Set<string>();
  for (const indicator of selected) {
    const codeId = indicator.codeId ?? indicator.id;
    if (!isSupportedCodeId(codeId)) {
      throw new TypeError(`Indicator '${indicator.id}' has an invalid snapshot key.`);
    }
    const normalizedCodeId = codeId.toLowerCase();
    if (codeKeys.has(normalizedCodeId)) {
      throw new TypeError(`Duplicate indicator codeId '${codeId}' in ${timeframe} snapshot.`);
    }
    codeKeys.add(normalizedCodeId);
    if (indicator.codeId) explicitCodeKeys.add(normalizedCodeId);
    const normalizedId = indicator.id.toLowerCase();
    if (aliasKeys.has(normalizedId)) {
      throw new TypeError(`Duplicate indicator UUID '${indicator.id}' in ${timeframe} snapshot.`);
    }
    aliasKeys.add(normalizedId);
  }
  for (const alias of aliasKeys) {
    if (explicitCodeKeys.has(alias)) {
      throw new TypeError(
        `An indicator UUID alias collides with a codeId in the ${timeframe} snapshot.`,
      );
    }
  }
  for (const indicator of selected) {
    const codeId = indicator.codeId ?? indicator.id;
    const current = latestIndex < 0
      ? null
      : valueAtIndex(indicator.outputs, latestIndex, candles.length) as Record<string, unknown>;
    const previous = previousIndex < 0
      ? null
      : valueAtIndex(indicator.outputs, previousIndex, candles.length) as Record<string, unknown>;
    const snapshot = { current, previous };
    result.set(codeId, snapshot);
    if (indicator.codeId && indicator.id.toLowerCase() !== codeId.toLowerCase()) {
      result.set(indicator.id, snapshot);
    }
  }
  return result;
}

export function outputSnapshot(
  indicators: readonly IndicatorOutput[],
  candles: Partial<Record<Timeframe, Candle[]>>,
  decisionTime: number,
  previousIndices: Map<Timeframe, number>,
): ReadonlyMap<Timeframe, TimeframeSnapshot> {
  const result = new Map<Timeframe, TimeframeSnapshot>();

  for (const timeframe of TIMEFRAMES) {
    const available = candles[timeframe] ?? [];
    // Upper-bound search keeps decisions O(log n) on long minute histories.
    // Close is inclusive: an output is visible at exactly its candle close.
    let low = 0;
    let high = available.length;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      if (available[middle]!.time + TIMEFRAME_MS[timeframe] <= decisionTime) low = middle + 1;
      else high = middle;
    }
    const latestIndex = low - 1;

    result.set(timeframe, {
      candle: latestIndex < 0 ? null : available[latestIndex]!,
      isNewCandle: latestIndex >= 0 && previousIndices.get(timeframe) !== latestIndex,
      indicators: indicatorSnapshotsAtIndex(indicators, available, timeframe, latestIndex),
    });
    previousIndices.set(timeframe, latestIndex);
  }

  return result;
}

interface SnapshotCursorState {
  nextIndex: number;
  latestIndex: number;
  observedIndex: number;
  candle: Candle | null;
  indicators: IndicatorSnapshotMap;
}

function createSnapshotCursor(
  candles: Partial<Record<Timeframe, Candle[]>>,
  indicators: readonly IndicatorOutput[],
): {
  advance(decisionTime: number): Set<Timeframe>;
  snapshot(newlyClosed: ReadonlySet<Timeframe>): ReadonlyMap<Timeframe, TimeframeSnapshot>;
} {
  const states = new Map<Timeframe, SnapshotCursorState>();
  for (const timeframe of TIMEFRAMES) {
    states.set(timeframe, {
      nextIndex: 0,
      latestIndex: -1,
      observedIndex: -1,
      candle: null,
      indicators: indicatorSnapshotsAtIndex(
        indicators,
        candles[timeframe] ?? [],
        timeframe,
        -1,
      ),
    });
  }

  return {
    advance(decisionTime) {
      const newlyClosed = new Set<Timeframe>();
      for (const timeframe of TIMEFRAMES) {
        const available = candles[timeframe] ?? [];
        const state = states.get(timeframe)!;
        // Move forward through each timeframe once instead of searching its
        // full candle array for every 1m decision.
        while (
          state.nextIndex < available.length &&
          available[state.nextIndex]!.time + TIMEFRAME_MS[timeframe] <= decisionTime
        ) {
          state.latestIndex = state.nextIndex;
          state.nextIndex += 1;
        }

        if (state.latestIndex === state.observedIndex) continue;
        state.observedIndex = state.latestIndex;
        if (state.latestIndex < 0) continue;

        state.candle = available[state.latestIndex]!;
        state.indicators = indicatorSnapshotsAtIndex(
          indicators,
          available,
          timeframe,
          state.latestIndex,
        );
        newlyClosed.add(timeframe);
      }
      return newlyClosed;
    },
    snapshot(newlyClosed) {
      return new Map(TIMEFRAMES.map((timeframe) => {
        const state = states.get(timeframe)!;
        return [timeframe, {
          candle: state.candle,
          isNewCandle: newlyClosed.has(timeframe),
          indicators: state.indicators,
        }] as const;
      }));
    },
  };
}

export async function evaluateStrategy(
  candles: Partial<Record<Timeframe, Candle[]>>,
  indicators: readonly IndicatorOutput[],
  strategy: PreparedStrategy,
): Promise<PersistedDecision[]> {
  const implementation = strategy.implementation;
  if (implementation === null) return [];
  const snapshotCursor = createSnapshotCursor(candles, indicators);
  const decisions: PersistedDecision[] = [];
  let decisionBytes = 0;
  for (const candle of candles[BASE_TIMEFRAME] ?? []) {
    const newlyClosed = snapshotCursor.advance(candle.time + TIMEFRAME_MS[BASE_TIMEFRAME]);
    if (!strategy.timeframes.some((timeframe) => newlyClosed.has(timeframe))) continue;
    const timeframes = snapshotCursor.snapshot(newlyClosed);
    const decisionTime = candle.time + TIMEFRAME_MS[BASE_TIMEFRAME];
    for (const timeframe of TIMEFRAMES) {
      if (!newlyClosed.has(timeframe)) continue;
      const handler = implementation.onTimeframeClose[timeframe];
      if (typeof handler !== "function") continue;
      const snapshot = timeframes.get(timeframe)!;
      if (snapshot.candle === null) {
        throw new Error(`The '${timeframe}' handler was triggered without a closed candle.`);
      }
      const value: unknown = handler({
        candle: snapshot.candle,
        indicators: snapshot.indicators,
        timeframes,
        index: candle.index,
        decisionTime,
      });
      if (value === undefined) continue;
      if (
        typeof value === "object" &&
        value !== null &&
        typeof (value as { then?: unknown }).then === "function"
      ) {
        void Promise.resolve(value).catch(() => undefined);
        throw new TypeError(`The '${timeframe}' timeframe handler must not return a promise.`);
      }
      if (
        typeof value !== "object" ||
        value === null ||
        Array.isArray(value) ||
        Object.getPrototypeOf(value) !== Object.prototype ||
        Reflect.ownKeys(value).length !== 1 ||
        !Object.hasOwn(value, "action") ||
        !["BUY", "SELL", "HOLD"].includes((value as { action?: unknown }).action as string)
      ) {
        throw new TypeError(
          `The '${timeframe}' timeframe handler must return undefined or a StrategyDecision with action BUY, SELL, or HOLD.`,
        );
      }
      const serialized = canonicalJson(value);
      const serializedBytes = Buffer.byteLength(serialized);
      if (serializedBytes > MAX_DECISION_VALUE_BYTES) {
        throw new RangeError("Strategy decision exceeds its per-value size limit.");
      }
      decisionBytes += serializedBytes;
      if (decisionBytes > MAX_DECISION_TOTAL_BYTES || decisions.length >= MAX_DECISIONS) {
        throw new RangeError("Strategy decisions exceed the job output limit.");
      }
      decisions.push({
        index: candle.index,
        timeframe,
        strategyId: strategy.id,
        strategyVersion: strategy.version,
        value: JSON.parse(serialized) as PersistedDecision["value"],
      });
    }
  }
  return decisions;
}
