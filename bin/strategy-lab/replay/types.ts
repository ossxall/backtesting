import type { IndicatorOutputSchema } from "../engine/src/outputSchema.ts";
import type { Candle, PersistedDecision, Timeframe } from "../engine/src/types.ts";

export interface ReplayMetadata {
  backtestId: string;
  dataset: string | null;
  datasetPath: string;
  datasetHash: string;
  granularity: Timeframe;
  range: {
    startTime: number | null;
    endTime: number | null;
    candleCount: number;
  };
  strategy: { id: string; version: string } | null;
  indicators: Array<{
    id: string;
    timeframe: Timeframe;
    version: string;
    schemaVersion: number;
    outputSchema?: IndicatorOutputSchema;
  }>;
  config: Record<string, unknown>;
  engineVersion: string;
  persistenceSchemaVersion: number;
  decisionCount: number;
}

export interface ReplayFrame {
  index: number;
  time: number;
  candle: Candle;
  outputs: Record<Timeframe, Record<string, unknown> | null>;
  decisions: PersistedDecision[];
  state: {
    orders: unknown[];
    executions: unknown[];
    balance: number | null;
    positions: unknown[];
    equity: number | null;
    costs: number | null;
  };
}
