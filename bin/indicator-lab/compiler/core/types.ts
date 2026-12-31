import type { ChartDocument, OHLCV } from "open-charts";

export interface ContractContext {
  readonly ChartGenerator: typeof import("open-charts").ChartGenerator;
  readonly ohlcvData: readonly OHLCV[];
}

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

export type IndicatorContractResult =
  | IndicatorContractResultV1
  | IndicatorContractResultV2;

export interface CompileSuccess {
  ok: true;
  result: IndicatorContractResult;
}

export interface CompileFailure {
  ok: false;
  errors: string[];
}

export type CompileResponse = CompileSuccess | CompileFailure;
