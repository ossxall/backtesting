import type { ChartDocument, OHLCV } from "open-charts";

export type IndicatorBar = Readonly<
  Pick<OHLCV, "open" | "high" | "low" | "close" | "volume" | "time">
>;

export interface ContractContext {
  readonly ChartGenerator: typeof import("open-charts").ChartGenerator;
  readonly ohlcvData: readonly OHLCV[];
}

export interface IndicatorFactoryContext {
  readonly ChartGenerator: typeof import("open-charts").ChartGenerator;
}

export interface IncrementalRunContext {
  readonly bar: IndicatorBar;
}

export type IncrementalRunResult = Readonly<Record<string, number | null>>;
export type IndicatorVisualSeries = Readonly<
  Record<string, readonly (number | null)[]>
>;

export interface IndicatorSeriesOutput {
  readonly kind: "series";
  readonly values: readonly (number | null)[];
}

export interface IndicatorOutputSchema {
  readonly kind: "series";
  readonly valueType: "number";
  readonly nullable: boolean;
}

export type IndicatorOutputSchemaMap = Readonly<
  Record<string, IndicatorOutputSchema>
>;

export interface IndicatorContractResultV1 {
  readonly schemaVersion: 1;
  readonly outputs: Readonly<Record<string, IndicatorSeriesOutput>>;
  readonly visual: ChartDocument | null;
}

export interface IndicatorContractResultV2 {
  readonly schemaVersion: 2;
  readonly outputSchema: IndicatorOutputSchemaMap;
  readonly outputs: Readonly<Record<string, IndicatorSeriesOutput>>;
  readonly visual: ChartDocument | null;
}

export interface IndicatorContractResultV3 {
  readonly schemaVersion: 3;
  readonly outputSchema: IndicatorOutputSchemaMap;
  readonly outputs: Readonly<Record<string, IndicatorSeriesOutput>>;
  readonly visual: ChartDocument | null;
}

export type IndicatorContractResult =
  | IndicatorContractResultV1
  | IndicatorContractResultV2
  | IndicatorContractResultV3;

export interface IncrementalIndicatorInstance {
  readonly outputSchema: IndicatorOutputSchemaMap;
  readonly run: (
    context: IncrementalRunContext,
  ) => IncrementalRunResult | Promise<IncrementalRunResult>;
  readonly visual: <
    TTime extends number,
    TSeries extends IndicatorVisualSeries,
  >(
    timeline: readonly TTime[],
    series: TSeries,
  ) => ChartDocument | null | Promise<ChartDocument | null>;
}

export type CreateIndicator = (
  context: IndicatorFactoryContext,
) =>
  | IncrementalIndicatorInstance
  | Promise<IncrementalIndicatorInstance>;

export interface CompileSuccess {
  ok: true;
  result: IndicatorContractResult;
}

export interface CompileFailure {
  ok: false;
  errors: string[];
}

export type CompileResponse = CompileSuccess | CompileFailure;
