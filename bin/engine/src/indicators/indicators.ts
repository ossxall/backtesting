import type { CompletedBar } from "../aggregator/candle-aggregator.js";
import { toOhlcvBar } from "../utils/to-ohlcv-bar.js";
import type {
  IndicatorMarker,
  IndicatorMarkerDefinition,
  IndicatorUpdateResult,
  OhlcvBar,
  OhlcvIndicatorCalculator,
} from "./series/types.js";

export interface IndicatorValue {
  name: string;
  timeframe: string;
  value: number | null;
  completedAtIndex: number;
}

export interface IndicatorState {
  version: 2;
  configuredIndicators?: Array<{ name: string; timeframe: string }>;
  latestByIndicatorAndTimeframe: Record<string, Record<string, IndicatorValue>>;
  updaterStates: Record<string, unknown>;
}

interface LegacyIndicatorState {
  version: 1;
  latestByTimeframe: Record<string, IndicatorValue>;
}

/** Calculation contract shared with the backtest catalog. */
export type IndicatorUpdater = OhlcvIndicatorCalculator;

type UpdaterStatesByTimeframe = Record<
  string,
  Record<string, unknown> | null
>;

export class Indicators {
  private latestByIndicatorAndTimeframe: Record<
    string,
    Record<string, IndicatorValue>
  > = {};
  /** Serialized independently per timeframe for each indicator's state. */
  private updaterStates: UpdaterStatesByTimeframe = {};
  private readonly updatersByTimeframe = new Map<
    string,
    IndicatorUpdater[]
  >();
  private readonly timeframesByIndicator = new Map<string, Set<string>>();

  constructor(
    updaters: readonly IndicatorUpdater[] = [],
  ) {
    const names = new Set<string>();
    for (const updater of updaters) {
      const { name, timeframe } = updater;
      const key = `${name}:${timeframe}`;
      if (!name || !timeframe || names.has(key)) {
        throw new Error(
          "Indicator updater names must be non-empty and unique per timeframe",
        );
      }
      names.add(key);
      const timeframes =
        this.timeframesByIndicator.get(name) ?? new Set<string>();
      timeframes.add(timeframe);
      this.timeframesByIndicator.set(name, timeframes);
      const timeframeUpdaters = this.updatersByTimeframe.get(timeframe) ?? [];
      timeframeUpdaters.push(updater);
      this.updatersByTimeframe.set(timeframe, timeframeUpdaters);
    }
  }

  applyOldState(
    state: IndicatorState | LegacyIndicatorState | null | undefined,
  ): void {
    if (state === null || state === undefined) {
      this.reset();
      return;
    }

    if (state.version === 1) {
      if (!isIndicatorValuesByTimeframe(state.latestByTimeframe)) {
        throw new Error("Persisted indicator state is invalid");
      }
      // Version 1 only stored the now-removed bar-change-percent metric.
      this.latestByIndicatorAndTimeframe = {};
      this.resetUpdaterStates();
      return;
    }

    if (
      state.version !== 2 ||
      !isLatestByIndicatorAndTimeframe(state.latestByIndicatorAndTimeframe) ||
      !isRecord(state.updaterStates)
    ) {
      throw new Error("Persisted indicator state is invalid");
    }

    this.latestByIndicatorAndTimeframe = Object.fromEntries(
      [...this.timeframesByIndicator].flatMap(([name, timeframes]) => {
        const values = state.latestByIndicatorAndTimeframe[name];
        if (values === undefined) return [];
        const allowedValues = Object.fromEntries(
          Object.entries(values).filter(([timeframe]) =>
            timeframes.has(timeframe),
          ),
        );
        return Object.keys(allowedValues).length === 0
          ? []
          : [[name, structuredClone(allowedValues)]];
      }),
    );
    this.restoreUpdaterStates(state.updaterStates);
  }

  getOldState(): IndicatorState {
    return {
      version: 2,
      configuredIndicators: [...this.timeframesByIndicator].flatMap(
        ([name, timeframes]) =>
          [...timeframes].map((timeframe) => ({ name, timeframe })),
      ),
      latestByIndicatorAndTimeframe: structuredClone(
        this.latestByIndicatorAndTimeframe,
      ),
      updaterStates: Object.fromEntries(
        [...this.timeframesByIndicator.keys()].map((name) => [
          name,
          structuredClone(this.updaterStates[name] ?? null),
        ]),
      ),
    };
  }

  updateSourceBar(bar: OhlcvBar, completedAtIndex: number): IndicatorValue[] {
    return this.updateSourceBarWithMarkers(bar, completedAtIndex).values;
  }

  updateSourceBarWithMarkers(
    bar: OhlcvBar,
    completedAtIndex: number,
  ): IndicatorUpdateResult {
    return this.updateBar(bar, "1m", completedAtIndex);
  }

  update(completedBars: readonly CompletedBar[]): IndicatorValue[] {
    return this.updateWithMarkers(completedBars).values;
  }

  updateWithMarkers(
    completedBars: readonly CompletedBar[],
  ): IndicatorUpdateResult {
    const values: IndicatorValue[] = [];
    const markers: IndicatorMarker[] = [];
    for (const completedBar of completedBars) {
      const update = this.updateBar(
        toOhlcvBar(completedBar.candle),
        completedBar.timeframe,
        completedBar.completedAtIndex,
      );
      values.push(...update.values);
      markers.push(...update.markers);
    }
    return { values, markers };
  }

  private updateBar(
    bar: OhlcvBar,
    timeframe: string,
    completedAtIndex: number,
  ): IndicatorUpdateResult {
    const values: IndicatorValue[] = [];
    const markers: IndicatorMarker[] = [];
    for (const updater of this.updatersByTimeframe.get(timeframe) ?? []) {
      const statesByTimeframe = (this.updaterStates[updater.name] ??= {});
      const { value, state, markers: definitions } = updater.update(
        bar,
        statesByTimeframe[timeframe] ?? null,
      );
      statesByTimeframe[timeframe] = cloneJsonState(state, updater.name);

      const indicatorValue: IndicatorValue = {
        name: updater.name,
        timeframe,
        value,
        completedAtIndex,
      };
      const latestForIndicator =
        (this.latestByIndicatorAndTimeframe[updater.name] ??= {});
      latestForIndicator[timeframe] = indicatorValue;
      values.push(indicatorValue);
      markers.push(
        ...normalizeIndicatorMarkers(
          definitions,
          updater.name,
          timeframe,
          completedAtIndex,
        ),
      );
    }
    return { values, markers };
  }

  private restoreUpdaterStates(savedStates: Record<string, unknown>): void {
    this.resetUpdaterStates();
    for (const [name, timeframes] of this.timeframesByIndicator) {
      const savedState = savedStates[name];
      if (savedState === null || savedState === undefined) continue;
      if (!isRecord(savedState)) {
        throw new Error(`Persisted ${name} state is invalid`);
      }
      this.updaterStates[name] = Object.fromEntries(
        Object.entries(savedState)
          .filter(([timeframe]) => timeframes.has(timeframe))
          .map(([timeframe, value]) => [timeframe, structuredClone(value)]),
      );
    }
  }

  private reset(): void {
    this.latestByIndicatorAndTimeframe = {};
    this.resetUpdaterStates();
  }

  private resetUpdaterStates(): void {
    this.updaterStates = Object.fromEntries(
      [...this.timeframesByIndicator.keys()].map((name) => [name, null]),
    );
  }
}

const MAX_MARKERS_PER_INDICATOR_UPDATE = 16;
const MAX_MARKER_TEXT_LENGTH = 128;

function normalizeIndicatorMarkers(
  definitions: readonly IndicatorMarkerDefinition[] | undefined,
  name: string,
  timeframe: string,
  completedAtIndex: number,
): IndicatorMarker[] {
  if (definitions === undefined) return [];
  if (
    !Array.isArray(definitions) ||
    definitions.length > MAX_MARKERS_PER_INDICATOR_UPDATE
  ) {
    throw new Error(
      `Indicator '${name}' must return at most ${MAX_MARKERS_PER_INDICATOR_UPDATE} markers per update`,
    );
  }

  return definitions.map((definition, index) => {
    if (
      !isRecord(definition) ||
      !isMarkerPosition(definition.position) ||
      !isMarkerShape(definition.shape) ||
      typeof definition.color !== "string" ||
      definition.color.trim().length === 0 ||
      definition.color.length > MAX_MARKER_TEXT_LENGTH ||
      (definition.label !== undefined &&
        (typeof definition.label !== "string" ||
          definition.label.length > MAX_MARKER_TEXT_LENGTH)) ||
      (definition.variant !== undefined &&
        !isMarkerVariant(definition.variant)) ||
      (definition.price !== undefined &&
        !isFiniteNumber(definition.price)) ||
      (definition.position === "atPrice" &&
        !isFiniteNumber(definition.price)) ||
      (definition.offset !== undefined &&
        (!isFiniteNumber(definition.offset) ||
          Math.abs(definition.offset) > 1_000))
    ) {
      throw new Error(`Indicator '${name}' returned an invalid marker`);
    }

    return {
      id: `indicator:${name}:${timeframe}:${completedAtIndex}:${index}`,
      name,
      timeframe,
      completedAtIndex,
      position: definition.position,
      shape: definition.shape,
      color: definition.color,
      ...(definition.price === undefined ? {} : { price: definition.price }),
      ...(definition.label === undefined ? {} : { label: definition.label }),
      ...(definition.variant === undefined
        ? {}
        : { variant: definition.variant }),
      ...(definition.offset === undefined ? {} : { offset: definition.offset }),
    };
  });
}

function isMarkerPosition(
  value: unknown,
): value is IndicatorMarkerDefinition["position"] {
  return value === "aboveBar" || value === "belowBar" || value === "atPrice";
}

function isMarkerShape(
  value: unknown,
): value is IndicatorMarkerDefinition["shape"] {
  return (
    value === "arrowUp" ||
    value === "arrowDown" ||
    value === "circle" ||
    value === "diamond"
  );
}

function isMarkerVariant(
  value: unknown,
): value is NonNullable<IndicatorMarkerDefinition["variant"]> {
  return value === "filled" || value === "outline";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneJsonState(value: unknown, name: string): unknown {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new Error("state is undefined");
    return JSON.parse(serialized) as unknown;
  } catch {
    throw new Error(`Persisted ${name} state must be JSON serializable`);
  }
}

function isLatestByIndicatorAndTimeframe(
  value: unknown,
): value is Record<string, Record<string, IndicatorValue>> {
  return (
    isRecord(value) &&
    Object.values(value).every(isIndicatorValuesByTimeframe)
  );
}

function isIndicatorValuesByTimeframe(
  value: unknown,
): value is Record<string, IndicatorValue> {
  return isRecord(value) && Object.values(value).every(isIndicatorValue);
}

function isIndicatorValue(value: unknown): value is IndicatorValue {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.timeframe === "string" &&
    (typeof value.value === "number" || value.value === null) &&
    Number.isSafeInteger(value.completedAtIndex)
  );
}
