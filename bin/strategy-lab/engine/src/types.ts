import type { IndicatorOutputSchema } from "./outputSchema.ts";

export const TIMEFRAMES = [
  "1m",
  "3m",
  "5m",
  "15m",
  "30m",
  "1h",
  "2h",
  "4h",
  "6h",
  "8h",
  "12h",
  "1d",
  "3d",
  "1w",
] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];
/** Granularity of the only raw dataset currently supported by the engine. */
export const BASE_TIMEFRAME = "1m" as const;

export const TIMEFRAME_MS: Readonly<Record<Timeframe, number>> = {
  "1m": 60_000,
  "3m": 3 * 60_000,
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "30m": 30 * 60_000,
  "1h": 60 * 60_000,
  "2h": 2 * 60 * 60_000,
  "4h": 4 * 60 * 60_000,
  "6h": 6 * 60 * 60_000,
  "8h": 8 * 60 * 60_000,
  "12h": 12 * 60 * 60_000,
  "1d": 24 * 60 * 60_000,
  "3d": 3 * 24 * 60 * 60_000,
  "1w": 7 * 24 * 60 * 60_000,
};

export interface Candle {
  index: number;
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type OhlcvBar = Omit<Candle, "index">;
export type IndicatorBar = Readonly<OhlcvBar>;

export interface IndicatorMetadata {
  id: string;
  version: string;
  /** Catalog-stable key for published indicators; id remains the technical UUID. */
  codeId?: string;
  contractSchemaVersion?: number;
  outputSchema?: IndicatorOutputSchema;
  parameters?: unknown;
  outputNullability?: Readonly<Record<string, boolean>>;
  visualAllowsNull?: boolean;
}

export interface IndicatorResult {
  schemaVersion: number;
  outputSchema?: unknown;
  outputs: Record<string, unknown>;
  visual: unknown;
}

export interface IncrementalIndicatorInstance {
  outputSchema: IndicatorOutputSchema;
  run: (input: { bar: IndicatorBar }) =>
    Readonly<Record<string, number | null>> |
    Promise<Readonly<Record<string, number | null>>>;
  visual: (
    timeline: readonly number[],
    series: Readonly<Record<string, readonly (number | null)[]>>,
  ) => unknown | Promise<unknown>;
}

export interface IndicatorModule {
  definition: IndicatorMetadata;
  /** Present only for an immutable, remotely published implementation. */
  contractHash?: string;
  run?: (input: {
    ChartGenerator: unknown;
    ohlcvData: readonly OhlcvBar[];
  }) => IndicatorResult | Promise<IndicatorResult>;
  createIndicator?: (input: { ChartGenerator: unknown }) =>
    IncrementalIndicatorInstance | Promise<IncrementalIndicatorInstance>;
}

export type StrategyDecision = {
  action: "BUY" | "SELL" | "HOLD";
};

export type TimeframeCloseContext = {
  candle: Candle;
  indicators: IndicatorSnapshotMap;
  timeframes: ReadonlyMap<Timeframe, TimeframeSnapshot>;
  index: number;
  decisionTime: number;
};

export type TimeframeCloseHandler = (
  context: TimeframeCloseContext,
) => StrategyDecision | undefined | void;

/** Source modules export only this map; strategy identity belongs to the caller. */
export interface StrategyImplementation {
  onTimeframeClose: Partial<Record<Timeframe, TimeframeCloseHandler>>;
}

export interface StrategyIdentity {
  id: string;
  version: string;
}

export interface PersistedDecision {
  index: number;
  timeframe: Timeframe;
  strategyId: string;
  strategyVersion: string;
  value: StrategyDecision;
}

export interface DeclaredIndicator {
  codeId: string;
  timeframes: readonly Timeframe[];
}

export interface IndicatorSnapshot {
  current: Record<string, unknown> | null;
  previous: Record<string, unknown> | null;
}

export interface IndicatorSnapshotMap extends ReadonlyMap<string, IndicatorSnapshot> {
  /** Returns the requested snapshot or throws if the indicator is unavailable. */
  get(codeId: string): IndicatorSnapshot;
}

export interface TimeframeSnapshot {
  candle: Candle | null;
  isNewCandle: boolean;
  indicators: IndicatorSnapshotMap;
}

export interface BacktestConfig {
  dataset?: string;
  indicators?: Partial<Record<Timeframe, string[]>>;
  strategy?: StrategyIdentity;
}

export interface IndicatorOutput {
  id: string;
  codeId?: string;
  version: string;
  contractHash?: string;
  timeframe: Timeframe;
  parameters: unknown;
  schemaVersion: number;
  outputSchema?: IndicatorOutputSchema;
  outputs: Record<string, unknown>;
  visual: unknown;
}

export interface BacktestResult {
  id: string;
  createdAt: string;
  datasetPath: string;
  datasetHash: string;
  strategyHash?: string;
  config: BacktestConfig;
  candles: Partial<Record<Timeframe, Candle[]>>;
  indicators: IndicatorOutput[];
  decisions: PersistedDecision[];
}
