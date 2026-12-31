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

export interface IndicatorMetadata {
  id: string;
  version: string;
  /** Catalog-stable key for published indicators; id remains the technical UUID. */
  codeId?: string;
  parameters?: unknown;
  outputNullability?: Readonly<Record<string, boolean>>;
  visualAllowsNull?: boolean;
}

export interface IndicatorResult {
  schemaVersion: number;
  outputs: Record<string, unknown>;
  visual: unknown;
}

export interface IndicatorModule {
  definition: IndicatorMetadata;
  /** Present only for an immutable, remotely published implementation. */
  contractHash?: string;
  run: (input: {
    ChartGenerator: unknown;
    ohlcvData: readonly OhlcvBar[];
  }) => IndicatorResult | Promise<IndicatorResult>;
}

export interface StrategyRuleDefinition {
  id: string;
  version: string;
  /**
   * Timeframes whose candle close triggers this rule.
   * Rules without an explicit schedule retain the legacy 1m cadence.
   */
  evaluateOn?: readonly Timeframe[];
  run: (input: {
    index: number;
    candle: Candle;
    timeframes: ReadonlyMap<Timeframe, TimeframeSnapshot>;
    parameters?: unknown;
  }) => unknown | Promise<unknown>;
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
  strategy?: {
    id: string;
    version: string;
    parameters?: unknown;
  };
}

export interface IndicatorOutput {
  id: string;
  codeId?: string;
  version: string;
  contractHash?: string;
  timeframe: Timeframe;
  parameters: unknown;
  schemaVersion: number;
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
  decisions: Array<{ index: number; ruleId: string; value: unknown }>;
}
