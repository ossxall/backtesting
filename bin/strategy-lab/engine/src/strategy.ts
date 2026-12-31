import { stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  TIMEFRAMES,
  TIMEFRAME_MS,
  type BacktestConfig,
  type Candle,
  type IndicatorSnapshot,
  type IndicatorSnapshotMap,
  type IndicatorOutput,
  type StrategyRuleDefinition,
  type Timeframe,
  type TimeframeSnapshot,
} from "./types.ts";
import { valueAtIndex } from "./indicators.ts";
import { canonicalJson } from "./canonical.ts";
import { CODE_ID_PATTERN } from "./dependencies.ts";

const STRATEGY_ROOT = new URL("../Strategy/", import.meta.url);
const MAX_DECISION_VALUE_BYTES = 16_384;
const MAX_DECISION_TOTAL_BYTES = 16_000_000;
const MAX_DECISIONS = 100_000;

interface LoadedRule {
  definition: StrategyRuleDefinition;
  evaluateOn: readonly Timeframe[];
}

export interface PreparedStrategyRule {
  definition: StrategyRuleDefinition;
  evaluateOn: readonly Timeframe[];
  parameters: unknown;
}

export interface StrategyIdentityEntry {
  id: string;
  version: string;
  parameters: unknown;
  evaluateOn: readonly Timeframe[];
}

export interface PreparedStrategy {
  rule: PreparedStrategyRule | null;
  identity: readonly StrategyIdentityEntry[];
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

async function loadConfiguredRule(id: string): Promise<LoadedRule> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) {
    throw new Error(`Unknown strategy rule '${id}'.`);
  }
  for (const extension of [".ts", ".js"]) {
    const file = fileURLToPath(new URL(`${id}${extension}`, STRATEGY_ROOT));
    try {
      if (!(await stat(file)).isFile()) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }

    const module = await import(file) as { definition?: StrategyRuleDefinition };
    const definition = module.definition;
    if (
      !definition ||
      typeof definition.run !== "function" ||
      typeof definition.id !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(definition.id) ||
      typeof definition.version !== "string" ||
      definition.version.length === 0
    ) {
      throw new TypeError(`Strategy rule ${file} has invalid stable metadata.`);
    }
    if (definition.id !== id) {
      throw new Error(`Configured strategy rule '${id}' does not match module id '${definition.id}'.`);
    }

    const requestedSchedule: unknown = definition.evaluateOn;
    const evaluateOn = requestedSchedule === undefined ? ["1m"] : requestedSchedule;
    if (
      !Array.isArray(evaluateOn) ||
      evaluateOn.length === 0 ||
      evaluateOn.some((timeframe) => !TIMEFRAMES.includes(timeframe as Timeframe)) ||
      new Set(evaluateOn).size !== evaluateOn.length
    ) {
      throw new TypeError(
        `Strategy rule ${file} must declare a non-empty evaluateOn list of unique supported timeframes.`,
      );
    }
    return { definition, evaluateOn: [...evaluateOn] as Timeframe[] };
  }
  throw new Error(`Unknown strategy rule '${id}'.`);
}

async function selectedRule(
  config: BacktestConfig,
  implementation?: StrategyRuleDefinition,
): Promise<PreparedStrategyRule | null> {
  const requested = config.strategy;
  if (requested === undefined) return null;
  let rule: LoadedRule;
  if (implementation) {
    const evaluateOn = implementation.evaluateOn ?? ["1m"];
    if (
      !Array.isArray(evaluateOn) ||
      evaluateOn.length === 0 ||
      evaluateOn.some((timeframe) => !TIMEFRAMES.includes(timeframe as Timeframe)) ||
      new Set(evaluateOn).size !== evaluateOn.length
    ) {
      throw new TypeError("Injected strategy has an invalid evaluateOn schedule.");
    }
    rule = { definition: implementation, evaluateOn: [...evaluateOn] as Timeframe[] };
  } else {
    rule = await loadConfiguredRule(requested.id);
  }
  if (requested.version !== rule.definition.version) {
    throw new Error(`Strategy rule '${requested.id}' version mismatch.`);
  }
  return {
    definition: rule.definition,
    evaluateOn: rule.evaluateOn,
    parameters: requested.parameters === undefined ? {} : requested.parameters,
  };
}

export async function prepareStrategy(
  config: BacktestConfig,
  implementation?: StrategyRuleDefinition,
  sourceHash?: string,
): Promise<PreparedStrategy> {
  const rule = await selectedRule(config, implementation);
  const identity = rule === null
    ? []
    : [{
      id: rule.definition.id,
      version: rule.definition.version,
      parameters: rule.parameters,
      evaluateOn: rule.evaluateOn,
    }];
  return { rule, identity, ...(sourceHash ? { sourceHash } : {}) };
}

export function strategyIdentity(strategy: PreparedStrategy): unknown {
  return strategy.sourceHash
    ? { rules: strategy.identity, sourceHash: strategy.sourceHash }
    : strategy.identity;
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
    if (!CODE_ID_PATTERN.test(codeId)) {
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
  indicators: ReadonlyMap<string, IndicatorSnapshot>;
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
): Promise<Array<{ index: number; ruleId: string; value: unknown }>> {
  const rule = strategy.rule;
  if (rule === null) return [];
  const snapshotCursor = createSnapshotCursor(candles, indicators);
  const decisions: Array<{ index: number; ruleId: string; value: unknown }> = [];
  let decisionBytes = 0;
  for (const candle of candles["1m"] ?? []) {
    const newlyClosed = snapshotCursor.advance(candle.time + TIMEFRAME_MS["1m"]);
    if (!rule.evaluateOn.some((timeframe) => newlyClosed.has(timeframe))) continue;

    const timeframes = snapshotCursor.snapshot(newlyClosed);
    const { definition, parameters } = rule;
    const value = await definition.run({ index: candle.index, candle, timeframes, parameters });
    if (value !== undefined && value !== null && value !== false) {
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
        ruleId: definition.id,
        value: JSON.parse(serialized) as unknown,
      });
    }
  }
  return decisions;
}
