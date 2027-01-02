import { stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { canonicalJson } from "./canonical.ts";
import { isSupportedCodeId } from "./dependencies.ts";
import { toOhlcvData } from "./dataset.ts";
import {
  isOutputSchema,
  outputSchemasEqual,
  validateSchemaOutputs,
} from "./outputSchema.ts";
import {
  TIMEFRAMES,
  type BacktestConfig,
  type IndicatorMetadata,
  type IndicatorModule,
  type IndicatorOutput,
  type IncrementalIndicatorInstance,
  type Timeframe,
} from "./types.ts";

const INDICATOR_ROOT = new URL("../Indicators/", import.meta.url);
const MAX_INDICATOR_OUTPUT_BYTES = 1_000_000_000;
const MAX_TOTAL_INDICATOR_OUTPUT_BYTES = 1_000_000_000;

interface LoadedIndicator {
  metadata: IndicatorMetadata;
  run?: IndicatorModule["run"];
  createIndicator?: IndicatorModule["createIndicator"];
  contractHash?: string;
}

interface SelectedIndicator {
  timeframe: Timeframe;
  indicator: LoadedIndicator;
}

async function loadSidecarMetadata(id: string): Promise<IndicatorMetadata | undefined> {
  for (const extension of [".ts", ".js"]) {
    const url = new URL(`${id}.metadata${extension}`, INDICATOR_ROOT);
    try {
      if (!(await stat(fileURLToPath(url))).isFile()) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const sidecar = await import(url.href) as { definition?: IndicatorMetadata };
    return sidecar.definition;
  }
  return undefined;
}

async function loadDefinition(path: string, id: string): Promise<LoadedIndicator> {
  const module = (await import(path)) as Partial<IndicatorModule>;
  const declaredMetadata = module.definition ?? await loadSidecarMetadata(id);
  if (!declaredMetadata || typeof declaredMetadata !== "object") {
    throw new TypeError(
      `Indicator ${path} must export stable definition metadata or provide ${id}.metadata.ts.`,
    );
  }
  const metadata: IndicatorMetadata = {
    id: declaredMetadata.id,
    version: declaredMetadata.version,
    contractSchemaVersion: declaredMetadata.contractSchemaVersion,
    outputSchema: declaredMetadata.outputSchema,
    parameters: declaredMetadata.parameters ?? {},
    outputNullability: declaredMetadata.outputNullability ?? {},
    visualAllowsNull: declaredMetadata.visualAllowsNull ?? false,
  };
  if (
    typeof metadata.id !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(metadata.id) ||
    typeof metadata.version !== "string" ||
    metadata.version.length === 0
  ) {
    throw new TypeError(`Indicator ${path} has invalid stable metadata.`);
  }
  const contractVersion = metadata.contractSchemaVersion ?? 1;
  if (
    (contractVersion === 1 &&
      (typeof module.run !== "function" ||
        typeof module.createIndicator === "function" ||
        metadata.outputSchema !== undefined)) ||
    (contractVersion === 2 &&
      (typeof module.run !== "function" ||
        typeof module.createIndicator === "function" ||
        !isOutputSchema(metadata.outputSchema))) ||
    (contractVersion === 3 &&
      (typeof module.createIndicator !== "function" ||
        typeof module.run === "function" ||
        !isOutputSchema(metadata.outputSchema))) ||
    ![1, 2, 3].includes(contractVersion)
  ) {
    throw new TypeError(`Indicator ${path} has an entry point or schema that does not match v${contractVersion}.`);
  }
  canonicalJson(metadata.parameters);
  return {
    metadata,
    ...(module.run ? { run: module.run } : {}),
    ...(module.createIndicator ? { createIndicator: module.createIndicator } : {}),
  };
}

async function loadConfiguredIndicator(
  id: string,
): Promise<LoadedIndicator> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) {
    throw new Error(`Unknown indicator '${id}'.`);
  }
  for (const extension of [".ts", ".js"]) {
    const url = new URL(`${id}${extension}`, INDICATOR_ROOT);
    const file = fileURLToPath(url);
    try {
      if (!(await stat(file)).isFile()) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const indicator = await loadDefinition(file, id);
    if (indicator.metadata.id !== id) {
      throw new Error(
        `Configured indicator '${id}' does not match module id '${indicator.metadata.id}'.`,
      );
    }
    return indicator;
  }
  throw new Error(`Unknown indicator '${id}'.`);
}

async function requestedIndicators(
  config: BacktestConfig,
  implementations?: ReadonlyMap<string, IndicatorModule>,
): Promise<SelectedIndicator[]> {
  const requested = config.indicators;
  const selected: SelectedIndicator[] = [];
  const loaded = new Map<string, LoadedIndicator>();
  for (const timeframe of TIMEFRAMES) {
    const entries = requested?.[timeframe];
    if (entries === undefined) continue;
    const seen = new Set<string>();
    for (const id of entries) {
      if (seen.has(id)) throw new Error(`Duplicate indicator id '${id}' for ${timeframe}.`);
      seen.add(id);
      let indicator = loaded.get(id);
      const injected = implementations?.get(id);
      if (implementations && !injected) {
        throw new Error(`Published indicator '${id}' was not provided to the isolated worker.`);
      }
      if (!indicator && injected) {
        indicator = {
          metadata: injected.definition,
          run: injected.run,
          createIndicator: injected.createIndicator,
          contractHash: injected.contractHash,
        };
        if (indicator.metadata.id !== id || typeof indicator.metadata.version !== "string") {
          throw new TypeError(`Published indicator '${id}' has invalid stable metadata.`);
        }
        if (
          indicator.metadata.codeId !== undefined &&
          !isSupportedCodeId(indicator.metadata.codeId)
        ) {
          throw new TypeError(`Published indicator '${id}' has an invalid codeId.`);
        }
        loaded.set(id, indicator);
      }
      if (!indicator) {
        indicator = await loadConfiguredIndicator(id);
        loaded.set(id, indicator);
      }
      selected.push({ timeframe, indicator });
    }
  }
  for (const timeframe of TIMEFRAMES) {
    const ids = selected.filter((item) => item.timeframe === timeframe)
      .map((item) => item.indicator.metadata.id);
    if (new Set(ids).size !== ids.length) {
      throw new Error(`Duplicate indicator ids are not allowed in ${timeframe}.`);
    }
  }
  return selected.sort((left, right) => {
    const timeframeDifference =
      TIMEFRAMES.indexOf(left.timeframe) - TIMEFRAMES.indexOf(right.timeframe);
    if (timeframeDifference !== 0) return timeframeDifference;
    const leftId = left.indicator.metadata.id;
    const rightId = right.indicator.metadata.id;
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
  });
}

function validateJson(
  value: unknown,
  path: string,
  allowNull: boolean,
  seen = new Set<object>(),
): void {
  if (value === null) {
    if (!allowNull) throw new TypeError(`${path} contains null without a nullable schema.`);
    return;
  }
  if (typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`${path} contains NaN or infinity.`);
    return;
  }
  if (typeof value !== "object") throw new TypeError(`${path} is not JSON serializable.`);
  if (seen.has(value)) throw new TypeError(`${path} contains a circular reference.`);
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      validateJson(value[index], `${path}[${index}]`, allowNull, seen);
    }
  } else {
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
      throw new TypeError(`${path} must contain plain JSON objects.`);
    }
    for (const [key, item] of Object.entries(value)) {
      validateJson(item, `${path}.${key}`, allowNull, seen);
    }
  }
  seen.delete(value);
}

function validateAlignedSeries(
  value: unknown,
  length: number,
  path: string,
): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    if (value.length !== length) {
      throw new RangeError(`${path} must align with all ${length} candles.`);
    }
    return;
  }
  const record = value as Record<string, unknown>;
  if (record.kind === "series" && Array.isArray(record.values)) {
    if (record.values.length !== length) {
      throw new RangeError(`${path} must align with all ${length} candles.`);
    }
    return;
  }
  for (const [key, item] of Object.entries(record)) {
    validateAlignedSeries(item, length, `${path}.${key}`);
  }
}

async function executeIncrementalIndicator(
  indicator: LoadedIndicator,
  ChartGenerator: unknown,
  ohlcvData: ReturnType<typeof toOhlcvData>,
): Promise<unknown> {
  const createIndicator = indicator.createIndicator;
  const expectedSchema = indicator.metadata.outputSchema;
  if (!createIndicator || !isOutputSchema(expectedSchema)) {
    throw new TypeError(
      `Indicator ${indicator.metadata.id} is missing its v3 factory or published output schema.`,
    );
  }

  const created: unknown = await createIndicator({ ChartGenerator });
  if (
    !isRecord(created) ||
    (Object.getPrototypeOf(created) !== Object.prototype &&
      Object.getPrototypeOf(created) !== null) ||
    !hasExactKeys(created, ["outputSchema", "run", "visual"]) ||
    typeof created.run !== "function" ||
    typeof created.visual !== "function" ||
    !isOutputSchema(created.outputSchema) ||
    !outputSchemasEqual(created.outputSchema, expectedSchema)
  ) {
    throw new TypeError(
      `Indicator ${indicator.metadata.id} factory returned an invalid instance or output schema.`,
    );
  }

  const outputSchema = freezeJsonCopy(expectedSchema) as NonNullable<
    IndicatorMetadata["outputSchema"]
  >;
  const outputNames = Object.keys(outputSchema);
  const values = new Map(
    outputNames.map((name) => [name, [] as (number | null)[]]),
  );
  const descriptors = outputSchema;
  const instance = created as unknown as IncrementalIndicatorInstance;

  for (const [index, sourceBar] of ohlcvData.entries()) {
    const bar = Object.freeze({
      open: sourceBar.open,
      high: sourceBar.high,
      low: sourceBar.low,
      close: sourceBar.close,
      volume: sourceBar.volume,
      time: sourceBar.time,
    });
    const emission: unknown = await instance.run({ bar });
    if (
      !isRecord(emission) ||
      (Object.getPrototypeOf(emission) !== Object.prototype &&
        Object.getPrototypeOf(emission) !== null)
    ) {
      throw new TypeError(
        `Indicator ${indicator.metadata.id} run({ bar }) must return a plain object at index ${index}.`,
      );
    }
    const expectedNames = [...outputNames].sort();
    const emittedNames = Object.keys(emission).sort();
    if (
      emittedNames.length !== expectedNames.length ||
      emittedNames.some((name, keyIndex) => name !== expectedNames[keyIndex])
    ) {
      throw new TypeError(
        `Indicator ${indicator.metadata.id} must emit exactly its declared output keys at index ${index}.`,
      );
    }

    for (const name of outputNames) {
      const value = emission[name];
      const descriptor = descriptors[name]!;
      if (
        (value === null && !descriptor.nullable) ||
        (value !== null && (typeof value !== "number" || !Number.isFinite(value)))
      ) {
        throw new TypeError(
          `Indicator ${indicator.metadata.id} emitted an invalid '${name}' value at index ${index}.`,
        );
      }
      values.get(name)!.push(value as number | null);
    }
  }

  const timeline = Object.freeze(ohlcvData.map(({ time }) => time));
  const series = Object.freeze(
    Object.fromEntries(
      outputNames.map((name) => [name, Object.freeze(values.get(name)!)]),
    ),
  ) as Readonly<Record<string, readonly (number | null)[]>>;
  const visual = await instance.visual(timeline, series);
  const outputs = Object.fromEntries(
    outputNames.map((name) => [
      name,
      { kind: "series", values: series[name]! },
    ]),
  );
  return {
    schemaVersion: 3,
    outputSchema,
    outputs,
    visual,
  };
}

function freezeJsonCopy(value: unknown): unknown {
  const copy: unknown = JSON.parse(JSON.stringify(value));
  const freeze = (item: unknown): void => {
    if (!item || typeof item !== "object" || Object.isFrozen(item)) return;
    for (const nested of Object.values(item)) freeze(nested);
    Object.freeze(item);
  };
  freeze(copy);
  return copy;
}

function canonicalizeOutput(
  result: unknown,
  indicator: LoadedIndicator,
  timeframe: Timeframe,
  length: number,
): IndicatorOutput {
  if (!result || typeof result !== "object") throw new TypeError(`Indicator ${indicator.metadata.id} returned no result.`);
  const output = result as Record<string, unknown>;
  const expectedSchemaVersion = indicator.metadata.contractSchemaVersion ?? 1;
  if (
    (expectedSchemaVersion === 2 || expectedSchemaVersion === 3) &&
    Object.getPrototypeOf(output) !== Object.prototype &&
    Object.getPrototypeOf(output) !== null
  ) {
    throw new TypeError(`Indicator ${indicator.metadata.id} result must be a plain JSON object.`);
  }
  if (
    output.schemaVersion !== expectedSchemaVersion ||
    !output.outputs ||
    typeof output.outputs !== "object" ||
    Array.isArray(output.outputs)
  ) {
    throw new TypeError(`Indicator ${indicator.metadata.id} returned an invalid result schema.`);
  }
  if (expectedSchemaVersion === 2 || expectedSchemaVersion === 3) {
    if (
      !hasExactKeys(output, ["schemaVersion", "outputSchema", "outputs", "visual"]) ||
      !isOutputSchema(indicator.metadata.outputSchema) ||
      !isOutputSchema(output.outputSchema) ||
      !outputSchemasEqual(output.outputSchema, indicator.metadata.outputSchema)
    ) {
      throw new TypeError(
        `Indicator ${indicator.metadata.id} returned an outputSchema that differs from its published schema.`,
      );
    }
  } else if (expectedSchemaVersion !== 1 || indicator.metadata.outputSchema !== undefined) {
    throw new TypeError(`Indicator ${indicator.metadata.id} has unsupported published schema metadata.`);
  }
  const outputs = output.outputs as Record<string, unknown>;
  if (Object.getPrototypeOf(outputs) !== Object.prototype && Object.getPrototypeOf(outputs) !== null) {
    throw new TypeError(`Indicator ${indicator.metadata.id} outputs must be a plain JSON object.`);
  }
  if (expectedSchemaVersion === 2 || expectedSchemaVersion === 3) {
    validateSchemaOutputs(
      indicator.metadata.outputSchema!,
      outputs,
      length,
      `indicator.${indicator.metadata.id}.outputs`,
    );
  } else {
    for (const [name, value] of Object.entries(outputs)) {
      const nullable = indicator.metadata.outputNullability?.[name] === true;
      validateJson(value, `outputs.${name}`, nullable);
      validateAlignedSeries(value, length, `outputs.${name}`);
    }
  }
  if (Buffer.byteLength(JSON.stringify(outputs)) > MAX_INDICATOR_OUTPUT_BYTES) {
    throw new RangeError(`Indicator ${indicator.metadata.id} output exceeds the size limit.`);
  }
  validateJson(
    output.visual,
    "visual",
    expectedSchemaVersion === 3 || indicator.metadata.visualAllowsNull === true,
  );
  // A JSON roundtrip ensures that what is persisted is exactly the validated value.
  const serialized = JSON.stringify(output.visual);
  if (serialized === undefined) throw new TypeError(`Indicator ${indicator.metadata.id} visual is not JSON serializable.`);
  return {
    id: indicator.metadata.id,
    ...(indicator.metadata.codeId ? { codeId: indicator.metadata.codeId } : {}),
    version: indicator.metadata.version,
    ...(indicator.contractHash ? { contractHash: indicator.contractHash } : {}),
    timeframe,
    parameters: {},
    schemaVersion: expectedSchemaVersion,
    ...(expectedSchemaVersion === 2 || expectedSchemaVersion === 3
      ? { outputSchema: indicator.metadata.outputSchema }
      : {}),
    outputs: JSON.parse(JSON.stringify(outputs)) as Record<string, unknown>,
    visual: JSON.parse(serialized) as unknown,
  };
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === expected.length &&
    expected.every((key) => Object.hasOwn(value, key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function valueAtIndex(value: unknown, index: number, length: number): unknown {
  if (Array.isArray(value)) {
    if (value.length === length) return value[index];
    return value.map((item) => valueAtIndex(item, index, length));
  }
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  if (record.kind === "series" && Array.isArray(record.values)) return record.values[index];
  return Object.fromEntries(
    Object.entries(record).map(([key, item]) => [key, valueAtIndex(item, index, length)]),
  );
}

export async function runIndicators(
  candles: Partial<Record<Timeframe, import("./types.ts").Candle[]>>,
  config: BacktestConfig,
  implementations?: ReadonlyMap<string, IndicatorModule>,
): Promise<IndicatorOutput[]> {
  const selected = await requestedIndicators(config, implementations);
  // Keep the chart library as a runtime dependency here so engine typechecking
  // does not pull the library's separate source tree into this package.
  const chartModulePath = new URL(
    "../../../shared/open-charts/src/generator/index.ts",
    import.meta.url,
  ).href;
  const { ChartGenerator } = await import(chartModulePath) as { ChartGenerator: unknown };
  const results: IndicatorOutput[] = [];
  let totalOutputBytes = 0;
  for (const { timeframe, indicator } of selected) {
    const timeframeCandles = candles[timeframe] ?? [];
    const ohlcvData = toOhlcvData(timeframeCandles);
    const contractVersion = indicator.metadata.contractSchemaVersion ?? 1;
    const raw = contractVersion === 3
      ? await executeIncrementalIndicator(indicator, ChartGenerator, ohlcvData)
      : await indicator.run!({ ChartGenerator, ohlcvData });
    const canonical = canonicalizeOutput(raw, indicator, timeframe, timeframeCandles.length);
    totalOutputBytes += Buffer.byteLength(JSON.stringify({
      outputs: canonical.outputs,
      visual: canonical.visual,
    }));
    if (totalOutputBytes > MAX_TOTAL_INDICATOR_OUTPUT_BYTES) {
      throw new RangeError("Combined indicator outputs exceed the size limit.");
    }
    canonical.parameters = JSON.parse(
      canonicalJson(indicator.metadata.parameters ?? {}),
    ) as unknown;
    results.push(canonical);
  }
  return results;
}

export function indicatorIdentity(indicators: readonly IndicatorOutput[]): unknown {
  return indicators.map(({ id, codeId, version, timeframe, parameters, schemaVersion, outputSchema, outputs, contractHash }) => ({
    id,
    ...(codeId ? { codeId } : {}),
    version,
    ...(contractHash ? { contractHash } : {}),
    timeframe,
    parameters,
    schemaVersion,
    ...(outputSchema ? { outputSchema } : {}),
    outputKeys: Object.keys(outputs).sort(),
  }));
}

export function assertSerializableConfig(config: BacktestConfig): void {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new TypeError("Backtest configuration must be a JSON object.");
  }
  const configRecord = config as Record<string, unknown>;
  for (const key of Object.keys(configRecord)) {
    if (key !== "dataset" && key !== "indicators" && key !== "strategy") {
      throw new TypeError(`Unknown backtest configuration field '${key}'.`);
    }
  }
  if (
    configRecord.dataset !== undefined &&
    (typeof configRecord.dataset !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(configRecord.dataset))
  ) {
    throw new TypeError("config.dataset must be a filename without a path or extension.");
  }
  if (configRecord.indicators !== undefined) {
    const indicators = configRecord.indicators;
    if (!indicators || typeof indicators !== "object" || Array.isArray(indicators)) {
      throw new TypeError("config.indicators must be an object keyed by timeframe.");
    }
    for (const [timeframe, entries] of Object.entries(indicators)) {
      if (!TIMEFRAMES.includes(timeframe as Timeframe)) {
        throw new TypeError(`Unknown indicator timeframe '${timeframe}'.`);
      }
      if (!Array.isArray(entries)) {
        throw new TypeError(`config.indicators.${timeframe} must be an array.`);
      }
      for (const id of entries) {
        if (typeof id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) {
          throw new TypeError(
            `Indicators configured for ${timeframe} must be stable id strings.`,
          );
        }
      }
    }
  }
  if (configRecord.strategy !== undefined) {
    const strategy = configRecord.strategy;
    if (!strategy || typeof strategy !== "object" || Array.isArray(strategy)) {
      throw new TypeError("config.strategy must be an object.");
    }
    const strategyRecord = strategy as Record<string, unknown>;
    if (Object.keys(strategyRecord).some((key) => !["id", "version", "parameters"].includes(key))) {
      throw new TypeError("config.strategy only supports id, version, and parameters fields.");
    }
    if (
      typeof strategyRecord.id !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(strategyRecord.id) ||
      typeof strategyRecord.version !== "string" ||
      strategyRecord.version.length === 0
    ) {
      throw new TypeError("config.strategy needs a stable id and version.");
    }
  }
  canonicalJson(config);
}
