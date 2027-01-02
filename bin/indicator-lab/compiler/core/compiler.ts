import * as ts from "typescript";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ChartGenerator, type ChartDocument } from "open-charts";
import type { OHLCV } from "open-charts";
import { createOHLCV } from "../utils.js";
import type {
  ContractContext,
  CompileResponse,
  IndicatorContractResult,
  IndicatorBar,
  IndicatorOutputSchema,
  IndicatorOutputSchemaMap,
  IncrementalIndicatorInstance,
  IndicatorVisualSeries,
} from "./types.js";

const OHLCV_BAR_COUNT = 1_000;
const MAX_SOURCE_LENGTH = 200_000;
const COMPILER_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const ZOD_MODULE_URL = import.meta.resolve("zod");
const SERIES_TYPES = new Set([
  "candles",
  "bars",
  "line",
  "step",
  "dots",
  "area",
  "histogram",
  "band",
  "profile",
  "priceLine",
  "timeLine",
  "custom",
]);

type ContractModule = {
  createIndicator?: (
    context: { readonly ChartGenerator: typeof ChartGenerator },
  ) => IncrementalIndicatorInstance | Promise<IncrementalIndicatorInstance>;
  run?: (
    context: ContractContext,
  ) => IndicatorContractResult | Promise<IndicatorContractResult>;
};

export interface CompileOptions {
  log?: (message: string) => void;
  /** Override the deterministic sample size; primarily useful for empty-input validation. */
  barCount?: number;
}

export async function compileContract(
  source: string,
  options: CompileOptions = {},
): Promise<CompileResponse> {
  log(options, `Starting compilation (${typeof source === "string" ? source.length : 0} source characters).`);

  if (typeof source !== "string" || source.trim().length === 0) {
    return failure("Contract source must not be empty.", options);
  }
  if (source.length > MAX_SOURCE_LENGTH) {
    return failure(
      `Contract source exceeds ${MAX_SOURCE_LENGTH} characters.`,
      options,
    );
  }

  try {
    log(options, "Parsing the contract and checking its imports.");
    const sourceFile = ts.createSourceFile(
      "contract.ts",
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );

    const imports = sourceFile.statements.filter(
      (statement) =>
        ts.isImportDeclaration(statement) ||
        ts.isImportEqualsDeclaration(statement),
    );
    if (
      imports.some(
        (statement) =>
          !ts.isImportDeclaration(statement) || !isZodImport(statement),
      )
    ) {
      return failure(
        "Only `import { z } from \"zod\"` is allowed; contract dependencies are supplied by the host protocol.",
        options,
      );
    }

    if (containsDynamicImport(sourceFile)) {
      return failure(
        "Dynamic imports are not allowed in a contract. Use the dependencies provided by the host protocol.",
        options,
      );
    }

    const hasRunExport = hasExportedName(sourceFile, "run");
    const hasFactoryExport = hasExportedName(sourceFile, "createIndicator");
    if (hasRunExport && hasFactoryExport) {
      return failure(
        "A contract must not export both run and createIndicator entry points.",
        options,
      );
    }

    const runFunction = findExportedFunction(sourceFile, "run");
    const factoryFunction = findExportedFunction(sourceFile, "createIndicator");
    const protocol = hasFactoryExport ? "incremental" : "legacy";
    const entryFunction = protocol === "incremental" ? factoryFunction : runFunction;
    if (!entryFunction) {
      return failure(
        protocol === "incremental"
          ? "Contract must export a createIndicator(context) function."
          : "Contract must export a run(context) function.",
        options,
      );
    }

    log(options, "Checking that any output schema is a static JSON value.");
    const staticOutputSchema = extractStaticOutputSchema(
      sourceFile,
      entryFunction,
      protocol === "incremental",
    );

    log(options, "Transpiling TypeScript to JavaScript.");
    const runtimeSource = rewriteZodImports(source, imports);
    const transpiled = ts.transpileModule(runtimeSource, {
      fileName: "contract.ts",
      reportDiagnostics: true,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        strict: true,
      },
    });
    const syntaxErrors = (transpiled.diagnostics ?? [])
      .filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error)
      .map(formatDiagnostic);

    if (syntaxErrors.length > 0) {
      log(options, `Transpilation failed with ${syntaxErrors.length} error(s).`);
      return { ok: false, errors: syntaxErrors };
    }
    log(options, `Type-checking the complete ${protocol} contract.`);
    const typeErrors = typeCheckContract(source, sourceFile, protocol);
    if (typeErrors.length > 0) {
      log(options, `Type-checking failed with ${typeErrors.length} error(s).`);
      return { ok: false, errors: typeErrors };
    }
    log(
      options,
      `Transpilation completed (${Buffer.byteLength(transpiled.outputText)} output bytes).`,
    );

    const moduleUrl = `data:text/javascript;base64,${Buffer.from(
      transpiled.outputText,
      "utf8",
    ).toString("base64")}`;
    log(options, "Loading the contract module.");
    const contract = (await import(moduleUrl)) as ContractModule;

    if (protocol === "incremental" && typeof contract.run === "function") {
      return failure(
        "A contract must not export both run and createIndicator entry points.",
        options,
      );
    }
    if (protocol === "legacy" && typeof contract.createIndicator === "function") {
      return failure(
        "A contract must not export both run and createIndicator entry points.",
        options,
      );
    }
    if (
      (protocol === "incremental" && typeof contract.createIndicator !== "function") ||
      (protocol === "legacy" && typeof contract.run !== "function")
    ) {
      return failure(
        protocol === "incremental"
          ? "Contract must export a createIndicator(context) function."
          : "Contract must export a run(context) function.",
        options,
      );
    }

    const barCount = options.barCount ?? OHLCV_BAR_COUNT;
    log(options, `Preparing ${barCount} OHLCV bars and the chart API.`);
    const ohlcvData = Object.freeze(
      createOHLCV(barCount).map((bar) => Object.freeze(bar)),
    );
    let result: unknown;
    if (protocol === "incremental") {
      log(options, "Executing createIndicator(context) and processing bars incrementally.");
      result = await compileIncrementalContract(
        contract.createIndicator!,
        ohlcvData,
        staticOutputSchema,
      );
    } else {
      log(options, "Executing run(context).");
      result = await contract.run!(Object.freeze({ ChartGenerator, ohlcvData }));
    }
    log(options, "Contract execution completed. Validating the composite result.");

    const validatedResult = validateIndicatorContractResult(
      result,
      ohlcvData.length,
      staticOutputSchema,
    );
    const visualChartCount = validatedResult.visual?.charts.length ?? 0;
    const visualSeriesCount =
      validatedResult.visual?.charts.reduce(
        (total, chart) => total + chart.series.length,
        0,
      ) ?? 0;
    log(
      options,
      `Validation succeeded (${Object.keys(validatedResult.outputs).length} output(s), ${visualChartCount} visual chart(s), ${visualSeriesCount} visual series).`,
    );

    return {
      ok: true,
      result: validatedResult,
    };
  } catch (error) {
    return failure(errorMessage(error), options);
  }
}

function validateIndicatorContractResult(
  value: unknown,
  barCount: number,
  staticOutputSchema: unknown | undefined,
): IndicatorContractResult {
  if (!isRecord(value) || ![1, 2, 3].includes(value.schemaVersion as number)) {
    throw new TypeError(
      "Contract must return an IndicatorContractResult with schemaVersion 1, 2, or 3, outputs, and visual.",
    );
  }
  const schemaVersion = value.schemaVersion as 1 | 2 | 3;
  const expectedKeys = schemaVersion === 1
    ? ["schemaVersion", "outputs", "visual"]
    : ["schemaVersion", "outputSchema", "outputs", "visual"];
  if (!hasExactKeys(value, expectedKeys)) {
    throw new TypeError(
      `Contract result schemaVersion ${schemaVersion} must contain exactly ${expectedKeys.join(", ")}.`,
    );
  }
  if (schemaVersion === 2 || schemaVersion === 3) {
    if (staticOutputSchema === undefined) {
      throw new TypeError(
        `schemaVersion ${schemaVersion} requires a statically declared outputSchema.`,
      );
    }
    validateOutputSchema(staticOutputSchema);
    if (!isDeepEqualJson(value.outputSchema, staticOutputSchema)) {
      throw new TypeError(
        "The returned outputSchema differs from the static schema declared in the contract source.",
      );
    }
  }
  validateOutputs(value.outputs, barCount);
  if (schemaVersion === 2 || schemaVersion === 3) {
    validateSchemaMatchesOutputs(
      staticOutputSchema as Record<string, unknown>,
      value.outputs,
    );
  }

  if (value.visual === undefined) {
    throw new TypeError("IndicatorContractResult.visual must be present.");
  }

  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new TypeError(
      "Contract must return a JSON-serializable IndicatorContractResult.",
    );
  }

  const parsed: unknown = JSON.parse(serialized);
  if (
    !isRecord(parsed) ||
    !hasExactKeys(parsed, expectedKeys) ||
    parsed.schemaVersion !== schemaVersion ||
    !isRecord(parsed.outputs) ||
    parsed.visual === undefined
  ) {
    throw new TypeError("Contract result is not a valid JSON object.");
  }
  validateOutputs(parsed.outputs, barCount);
  if (schemaVersion === 2 || schemaVersion === 3) {
    validateOutputSchema(parsed.outputSchema);
    validateSchemaMatchesOutputs(
      parsed.outputSchema as Record<string, unknown>,
      parsed.outputs,
    );
  }
  const visual = parsed.visual;
  if (visual === null) {
    if (schemaVersion === 1) {
      return parsed as unknown as IndicatorContractResult;
    }
    return {
      schemaVersion,
      outputSchema: staticOutputSchema as IndicatorOutputSchemaMap,
      outputs: parsed.outputs as IndicatorContractResult["outputs"],
      visual: null,
    };
  }

  const document = validateChartDocument(visual);
  validateChartTimelines(document);
  return schemaVersion === 1
    ? {
      schemaVersion: 1,
      outputs: parsed.outputs as IndicatorContractResult["outputs"],
      visual: document,
    }
    : {
      schemaVersion,
      outputSchema: staticOutputSchema as IndicatorOutputSchemaMap,
      outputs: parsed.outputs as IndicatorContractResult["outputs"],
      visual: document,
    };
}

async function compileIncrementalContract(
  createIndicator: NonNullable<ContractModule["createIndicator"]>,
  ohlcvData: readonly OHLCV[],
  staticOutputSchema: unknown | undefined,
): Promise<unknown> {
  if (staticOutputSchema === undefined) {
    throw new TypeError(
      "createIndicator must return a statically declared outputSchema.",
    );
  }
  validateOutputSchema(staticOutputSchema);

  const instance = await createIndicator(Object.freeze({ ChartGenerator }));
  if (
    !isRecord(instance) ||
    (Object.getPrototypeOf(instance) !== Object.prototype &&
      Object.getPrototypeOf(instance) !== null) ||
    !hasExactKeys(instance, ["outputSchema", "run", "visual"]) ||
    typeof instance.run !== "function" ||
    typeof instance.visual !== "function"
  ) {
    throw new TypeError(
      "createIndicator must return exactly outputSchema, run, and visual.",
    );
  }
  validateOutputSchema(instance.outputSchema);
  if (!isDeepEqualJson(instance.outputSchema, staticOutputSchema)) {
    throw new TypeError(
      "The instance outputSchema differs from the static schema declared in the contract source.",
    );
  }

  const outputSchema = freezeJsonCopy(
    staticOutputSchema,
  ) as IndicatorOutputSchemaMap;
  const outputKeys = Object.keys(outputSchema);
  const valuesByOutput = new Map(
    outputKeys.map((name) => [name, [] as (number | null)[]]),
  );
  const descriptors = outputSchema as Record<string, IndicatorOutputSchema>;

  for (const [index, sourceBar] of ohlcvData.entries()) {
    const bar: IndicatorBar = Object.freeze({
      open: sourceBar.open,
      high: sourceBar.high,
      low: sourceBar.low,
      close: sourceBar.close,
      volume: sourceBar.volume,
      time: sourceBar.time,
    });
    const emitted: unknown = await instance.run(Object.freeze({ bar }));
    if (
      !isRecord(emitted) ||
      (Object.getPrototypeOf(emitted) !== Object.prototype &&
        Object.getPrototypeOf(emitted) !== null)
    ) {
      throw new TypeError(`run({ bar }) must return a plain object at index ${index}.`);
    }
    const emittedKeys = Object.keys(emitted).sort();
    const expectedKeys = [...outputKeys].sort();
    if (
      emittedKeys.length !== expectedKeys.length ||
      emittedKeys.some((name, keyIndex) => name !== expectedKeys[keyIndex])
    ) {
      throw new TypeError(
        `run({ bar }) must return exactly the keys declared in outputSchema at index ${index}.`,
      );
    }

    for (const name of outputKeys) {
      const value = emitted[name];
      const descriptor = descriptors[name]!;
      if (
        (value === null && !descriptor.nullable) ||
        (value !== null && !isFiniteNumber(value))
      ) {
        throw new TypeError(
          `Output '${name}' emitted an invalid value at index ${index}; expected a finite number${descriptor.nullable ? " or null" : ""}.`,
        );
      }
      valuesByOutput.get(name)!.push(value as number | null);
    }
  }

  const timeline = Object.freeze(ohlcvData.map((bar) => bar.time));
  const series = Object.freeze(
    Object.fromEntries(
      outputKeys.map((name) => [
        name,
        Object.freeze(valuesByOutput.get(name)!),
      ]),
    ),
  ) as IndicatorVisualSeries;
  const visual = await instance.visual(timeline, series);
  const outputs = Object.fromEntries(
    outputKeys.map((name) => [
      name,
      Object.freeze({ kind: "series", values: series[name]! }),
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

function validateOutputSchema(schema: unknown): asserts schema is Record<string, unknown> {
  if (!isRecord(schema)) {
    throw new TypeError("IndicatorContractResult.outputSchema must be a plain object.");
  }
  if (Object.getPrototypeOf(schema) !== Object.prototype &&
    Object.getPrototypeOf(schema) !== null) {
    throw new TypeError("IndicatorContractResult.outputSchema must be a plain JSON object.");
  }
  for (const [name, descriptor] of Object.entries(schema)) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
      throw new TypeError(
        `Output schema key '${name}' is invalid; use a stable identifier beginning with a letter.`,
      );
    }
    if (
      !isRecord(descriptor) ||
      (Object.getPrototypeOf(descriptor) !== Object.prototype &&
        Object.getPrototypeOf(descriptor) !== null) ||
      !hasExactKeys(descriptor, ["kind", "valueType", "nullable"]) ||
      descriptor.kind !== "series" ||
      descriptor.valueType !== "number" ||
      typeof descriptor.nullable !== "boolean"
    ) {
      throw new TypeError(
        `Output schema '${name}' must contain exactly kind: "series", valueType: "number", and a boolean nullable.`,
      );
    }
  }
}

function validateSchemaMatchesOutputs(
  outputSchema: Record<string, unknown>,
  outputs: unknown,
): void {
  if (!isRecord(outputs)) {
    throw new TypeError("IndicatorContractResult.outputs must be an object.");
  }
  const schemaKeys = Object.keys(outputSchema).sort();
  const outputKeys = Object.keys(outputs).sort();
  if (
    schemaKeys.length !== outputKeys.length ||
    schemaKeys.some((key, index) => key !== outputKeys[index])
  ) {
    throw new TypeError(
      "outputs and outputSchema must declare exactly the same output keys.",
    );
  }
  for (const name of schemaKeys) {
    const descriptor = outputSchema[name] as Record<string, unknown>;
    const output = outputs[name] as Record<string, unknown>;
    for (const [index, item] of (output.values as unknown[]).entries()) {
      if (item === null && descriptor.nullable !== true) {
        throw new TypeError(
          `Output '${name}' is not nullable but contains null at index ${index}.`,
        );
      }
    }
  }
}

function extractStaticOutputSchema(
  sourceFile: ts.SourceFile,
  entryFunction: ts.FunctionDeclaration,
  localConstantsOnly = false,
): unknown | undefined {
  const returns: ts.ReturnStatement[] = [];
  const visit = (node: ts.Node): void => {
    if (node !== entryFunction && ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node)) returns.push(node);
    ts.forEachChild(node, visit);
  };
  visit(entryFunction);

  const schemaProperties = returns.flatMap((statement) => {
    if (!statement.expression || !ts.isObjectLiteralExpression(statement.expression)) {
      return [];
    }
    const properties = statement.expression.properties.filter(
      (property): property is ts.PropertyAssignment | ts.ShorthandPropertyAssignment =>
        (ts.isPropertyAssignment(property) ||
          ts.isShorthandPropertyAssignment(property)) &&
        staticPropertyName(property.name) === "outputSchema",
    );
    return properties;
  });
  if (schemaProperties.length === 0) return undefined;
  if (schemaProperties.length !== 1 || !schemaProperties[0]) {
    throw new TypeError(
      "The contract entry point must return exactly one statically declared outputSchema property.",
    );
  }
  const schemaProperty = schemaProperties[0];
  const schemaExpression = ts.isPropertyAssignment(schemaProperty)
    ? schemaProperty.initializer
    : schemaProperty.objectAssignmentInitializer ?? schemaProperty.name;
  const referencedConstants = new Set<string>();
  const value = evaluateStaticJson(
      schemaExpression,
      sourceFile,
      entryFunction,
      new Set(),
      referencedConstants,
      localConstantsOnly,
  );
  validateStaticConstantUses(
    sourceFile,
    entryFunction,
    schemaExpression,
    referencedConstants,
    localConstantsOnly,
  );
  validateOutputSchema(value);
  return value;
}

function evaluateStaticJson(
  node: ts.Expression,
  sourceFile: ts.SourceFile,
  runFunction: ts.FunctionDeclaration,
  resolving: Set<string>,
  referencedConstants: Set<string>,
  localConstantsOnly: boolean,
): unknown {
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node)
  ) {
    return evaluateStaticJson(
      node.expression,
      sourceFile,
      runFunction,
      resolving,
      referencedConstants,
      localConstantsOnly,
    );
  }
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) {
    const value = Number(node.text);
    if (!Number.isFinite(value)) throw new TypeError("Static outputSchema numbers must be finite.");
    return value;
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isPrefixUnaryExpression(node) &&
    [ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken].includes(node.operator) &&
    ts.isNumericLiteral(node.operand)) {
    const value = Number(node.operand.text) * (node.operator === ts.SyntaxKind.MinusToken ? -1 : 1);
    if (!Number.isFinite(value)) throw new TypeError("Static outputSchema numbers must be finite.");
    return value;
  }
  if (ts.isIdentifier(node)) {
    referencedConstants.add(node.text);
    if (resolving.has(node.text)) {
      throw new TypeError("Static outputSchema constants must not contain circular references.");
    }
    const declaration = findStaticConstant(
      node.text,
      sourceFile,
      runFunction,
      localConstantsOnly,
    );
    if (!declaration?.initializer) {
      throw new TypeError(
        `outputSchema references '${node.text}', which is not a static const JSON value.`,
      );
    }
    resolving.add(node.text);
    const value = evaluateStaticJson(
      declaration.initializer,
      sourceFile,
      runFunction,
      resolving,
      referencedConstants,
      localConstantsOnly,
    );
    resolving.delete(node.text);
    return value;
  }
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.map((element) => {
      if (ts.isSpreadElement(element)) {
        throw new TypeError("Static outputSchema arrays cannot contain spreads.");
      }
      return evaluateStaticJson(
        element,
        sourceFile,
        runFunction,
        resolving,
        referencedConstants,
        localConstantsOnly,
      );
    });
  }
  if (ts.isObjectLiteralExpression(node)) {
    const entries: Array<[string, unknown]> = [];
    const seen = new Set<string>();
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property)) {
        throw new TypeError(
          "Static outputSchema objects can contain only literal property assignments.",
        );
      }
      const name = staticPropertyName(property.name);
      if (name === undefined || seen.has(name)) {
        throw new TypeError(
          "Static outputSchema properties must have unique, static names.",
        );
      }
      seen.add(name);
      entries.push([
        name,
        evaluateStaticJson(
          property.initializer,
          sourceFile,
          runFunction,
          resolving,
          referencedConstants,
          localConstantsOnly,
        ),
      ]);
    }
    return Object.fromEntries(entries);
  }
  throw new TypeError(
    "outputSchema must be a static JSON value; expressions depending on runtime data are not allowed.",
  );
}

function validateStaticConstantUses(
  sourceFile: ts.SourceFile,
  runFunction: ts.FunctionDeclaration,
  outputSchemaExpression: ts.Expression,
  names: ReadonlySet<string>,
  localConstantsOnly: boolean,
): void {
  if (names.size === 0) return;
  const allowedExpressions = [outputSchemaExpression];
  for (const name of names) {
    const declaration = findStaticConstant(
      name,
      sourceFile,
      runFunction,
      localConstantsOnly,
    );
    if (!declaration?.initializer) {
      throw new TypeError(`Static outputSchema constant '${name}' is not initialized.`);
    }
    allowedExpressions.push(declaration.initializer);
  }
  const isAllowedReference = (node: ts.Identifier): boolean =>
    allowedExpressions.some((expression) =>
      expression === node || expression.getStart() <= node.getStart() &&
        expression.getEnd() >= node.getEnd()
    );
  const visit = (node: ts.Node): void => {
    if (
      ts.isIdentifier(node) &&
      names.has(node.text) &&
      !(ts.isVariableDeclaration(node.parent) && node.parent.name === node) &&
      !(ts.isPropertyAssignment(node.parent) && node.parent.name === node) &&
      !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) &&
      !isAllowedReference(node)
    ) {
      throw new TypeError(
        `Static outputSchema constant '${node.text}' cannot be mutated or used outside its static JSON declaration.`,
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

function findStaticConstant(
  name: string,
  sourceFile: ts.SourceFile,
  runFunction: ts.FunctionDeclaration,
  localOnly = false,
): ts.VariableDeclaration | undefined {
  const declarations = (
    statements: readonly ts.Statement[],
  ): ts.VariableDeclaration[] => statements.flatMap((statement) => {
    if (!ts.isVariableStatement(statement) ||
      !(statement.declarationList.flags & ts.NodeFlags.Const)) return [];
    return statement.declarationList.declarations.filter(
      (declaration): declaration is ts.VariableDeclaration =>
        ts.isIdentifier(declaration.name) && declaration.name.text === name,
    );
  });
  const local = declarations(runFunction.body?.statements ?? []);
  if (localOnly) return local.length === 1 ? local[0] : undefined;
  const matches = local.length > 0 ? local : declarations(sourceFile.statements);
  return matches.length === 1 ? matches[0] : undefined;
}

function findExportedFunction(
  sourceFile: ts.SourceFile,
  name: string,
): ts.FunctionDeclaration | undefined {
  return sourceFile.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) &&
      statement.name?.text === name &&
      statement.modifiers?.some(
        (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
      ) === true,
  );
}

function hasExportedName(sourceFile: ts.SourceFile, name: string): boolean {
  return sourceFile.statements.some((statement) => {
    if (
      ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      ts.isEnumDeclaration(statement)
    ) {
      return statement.name?.text === name &&
        statement.modifiers?.some(
          (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
        ) === true;
    }
    if (ts.isVariableStatement(statement)) {
      return statement.modifiers?.some(
        (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
      ) === true && statement.declarationList.declarations.some(
        (declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name,
      );
    }
    if (ts.isExportDeclaration(statement) && statement.exportClause &&
      ts.isNamedExports(statement.exportClause)) {
      return statement.exportClause.elements.some(
        (element) => element.name.text === name,
      );
    }
    return false;
  });
}

function staticPropertyName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function isDeepEqualJson(left: unknown, right: unknown): boolean {
  return stableJson(left) === stableJson(right);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${stableJson(value[key])}`
    ).join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

function validateOutputs(
  outputs: unknown,
  barCount: number,
): asserts outputs is Record<string, unknown> {
  if (!isRecord(outputs)) {
    throw new TypeError("IndicatorContractResult.outputs must be an object.");
  }

  for (const [name, output] of Object.entries(outputs)) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
      throw new TypeError(
        `Output key '${name}' is invalid; use a stable identifier beginning with a letter.`,
      );
    }
    if (
      !isRecord(output) ||
      !hasExactKeys(output, ["kind", "values"]) ||
      output.kind !== "series" ||
      !Array.isArray(output.values)
    ) {
      throw new TypeError(
        `Output '${name}' must be a series output with a values array.`,
      );
    }
    if (output.values.length !== barCount) {
      throw new TypeError(
        `Output '${name}' has ${output.values.length} values; expected ${barCount} values aligned with ohlcvData.`,
      );
    }
    for (const [index, item] of output.values.entries()) {
      if (item !== null && !isFiniteNumber(item)) {
        throw new TypeError(
          `Output '${name}' has a non-finite or invalid value at index ${index}; use null for gaps.`,
        );
      }
    }
  }
}

function validateChartDocument(value: unknown): ChartDocument {
  const document: unknown = value;
  if (!isRecord(document) || document.schemaVersion !== 1) {
    throw new TypeError("Contract must return a ChartDocument with schemaVersion 1.");
  }
  if (!Array.isArray(document.charts)) {
    throw new TypeError("ChartDocument.charts must be an array.");
  }
  if (document.charts.length === 0) {
    throw new TypeError("ChartDocument must contain at least one chart.");
  }

  const chartIds = new Set<string>();
  for (const chart of document.charts) {
    if (
      !isRecord(chart) ||
      typeof chart.id !== "string" ||
      chart.id.trim().length === 0 ||
      typeof chart.title !== "string" ||
      chart.title.trim().length === 0 ||
      !Array.isArray(chart.series)
    ) {
      throw new TypeError("Each chart must have an id, title, and series array.");
    }
    if (chart.series.length === 0) {
      throw new TypeError(`Chart '${chart.id}' must contain at least one series.`);
    }
    if (chartIds.has(chart.id)) {
      throw new TypeError(`Chart IDs must be unique: '${chart.id}'.`);
    }
    chartIds.add(chart.id);

    const seriesIds = new Set<string>();
    for (const series of chart.series) {
      if (
        !isRecord(series) ||
        typeof series.id !== "string" ||
        series.id.trim().length === 0 ||
        typeof series.label !== "string" ||
        series.label.trim().length === 0 ||
        typeof series.color !== "string" ||
        series.color.trim().length === 0 ||
        typeof series.type !== "string" ||
        !SERIES_TYPES.has(series.type) ||
        !Array.isArray(series.data)
      ) {
        throw new TypeError(
          `Chart '${chart.id}' contains an invalid series definition.`,
        );
      }
      if (seriesIds.has(series.id)) {
        throw new TypeError(
          `Series IDs must be unique within chart '${chart.id}': '${series.id}'.`,
        );
      }
      seriesIds.add(series.id);
      validateSeriesData(series, chart.id);
    }
  }

  return document as unknown as ChartDocument;
}

function validateSeriesData(
  series: Record<string, unknown>,
  chartId: string,
): void {
  const data = series.data as unknown[];
  if (series.type === "priceLine" && !isFiniteNumber(series.price)) {
    throw new TypeError(`Price line series '${series.id}' has an invalid price.`);
  }
  if (series.type === "timeLine" && !isFiniteNumber(series.time)) {
    throw new TypeError(`Time line series '${series.id}' has an invalid time.`);
  }
  let previousTime = Number.NEGATIVE_INFINITY;
  for (const [index, point] of data.entries()) {
    if (!isRecord(point) || !isFiniteNumber(point.time)) {
      throw new TypeError(
        `Series '${series.id}' in chart '${chartId}' has an invalid point at index ${index}.`,
      );
    }
    if (point.time <= previousTime) {
      throw new TypeError(
        `Series '${series.id}' in chart '${chartId}' must use a strictly increasing timeline.`,
      );
    }
    previousTime = point.time;

    if (series.type === "candles" || series.type === "bars") {
      const candleFields = ["open", "high", "low", "close", "volume"];
      if (
        candleFields.some((field) => !isFiniteNumber(point[field])) ||
        (point.high as number) < Math.max(point.open as number, point.close as number) ||
        (point.low as number) > Math.min(point.open as number, point.close as number) ||
        (point.volume as number) < 0
      ) {
        throw new TypeError(
          `OHLC series '${series.id}' contains invalid OHLCV data.`,
        );
      }
      continue;
    }

    if (series.type === "profile" || series.type === "priceLine" || series.type === "timeLine") {
      continue;
    }

    if (series.type === "band") {
      if (
        (point.upper !== null && !isFiniteNumber(point.upper)) ||
        (point.lower !== null && !isFiniteNumber(point.lower))
      ) {
        throw new TypeError(
          `Band series '${series.id}' contains a non-finite value.`,
        );
      }
      continue;
    }

    if (point.value !== null && !isFiniteNumber(point.value)) {
      throw new TypeError(
        `Value series '${series.id}' contains a non-finite value.`,
      );
    }
  }
}

function validateChartTimelines(document: ChartDocument): void {
  for (const chart of document.charts) {
    const firstSeries = chart.series[0];
    if (!firstSeries) continue;
    const timeline = firstSeries.data.map((point) => point.time);

    for (const series of chart.series.slice(1)) {
      if (
        series.data.length !== timeline.length ||
        series.data.some((point, index) => point.time !== timeline[index])
      ) {
        throw new TypeError(
          `Series '${series.id}' in chart '${chart.id}' is not aligned with the chart timeline.`,
        );
      }
    }
  }
}

function typeCheckContract(
  source: string,
  sourceFile: ts.SourceFile,
  protocol: "legacy" | "incremental",
): string[] {
  const entryName = protocol === "incremental" ? "createIndicator" : "run";
  const entryFunction = findExportedFunction(sourceFile, entryName);
  if (!entryFunction || entryFunction.parameters.length !== 1) {
    return [
      protocol === "incremental"
        ? "Contract must export a createIndicator(context) function with exactly one context parameter."
        : "Contract must export a run(context) function with exactly one context parameter.",
    ];
  }

  const parameter = entryFunction.parameters[0];
  if (!parameter?.name) {
    return [`Contract ${entryName}(context) must declare its context parameter.`];
  }

  const edits: Array<{ position: number; text: string }> = [];
  if (!parameter.type) {
    edits.push({
      position: parameter.name.end,
      text: protocol === "incremental"
        ? ": __IndicatorFactoryContext"
        : ": __ContractContext",
    });
  }
  if (protocol === "incremental" && !entryFunction.type) {
    const isAsync = entryFunction.modifiers?.some(
      (modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword,
    ) === true;
    const bodyStart = entryFunction.body?.getStart(sourceFile);
    if (bodyStart === undefined) {
      return ["Contract createIndicator(context) must have a function body."];
    }
    edits.push({
      position: bodyStart,
      text: isAsync
        ? " : Promise<__IncrementalIndicatorInstance> "
        : " : __IncrementalIndicatorInstance | Promise<__IncrementalIndicatorInstance> ",
    });
  }
  if (protocol === "incremental") addIncrementalRunParameterTypes(entryFunction, edits);
  const typedSource = applyEdits(source, edits);
  const checkSource = protocol === "incremental"
    ? `${typedSource}

type __IndicatorFactoryContext = import("./types.js").IndicatorFactoryContext;
type __IncrementalRunContext = import("./types.js").IncrementalRunContext;
type __IncrementalIndicatorInstance = import("./types.js").IncrementalIndicatorInstance;
type __CheckedCreateIndicator = import("./types.js").CreateIndicator;
const __checkedCreateIndicator: __CheckedCreateIndicator = createIndicator;
`
    : `${typedSource}

type __ContractContext = import("./types.js").ContractContext;
type __IndicatorContractResult = import("./types.js").IndicatorContractResult;
type __ContractRunResult = Omit<__IndicatorContractResult, "schemaVersion" | "outputs"> & {
  schemaVersion: number;
  outputSchema?: Readonly<Record<string, {
    kind: string;
    valueType: string;
    nullable: boolean;
  }>>;
  outputs: Readonly<Record<string, {
    kind: string;
    values: readonly (number | null)[];
  }>>;
};
const __checkedRun: (
  context: __ContractContext,
) => __ContractRunResult | Promise<__ContractRunResult> = run;
`;
  const checkFileName = resolve(COMPILER_DIRECTORY, "__contract_check__.ts");
  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
  };
  const host = ts.createCompilerHost(compilerOptions);
  const originalGetSourceFile = host.getSourceFile.bind(host);
  const originalFileExists = host.fileExists.bind(host);
  const originalReadFile = host.readFile.bind(host);
  host.getSourceFile = (
    fileName,
    languageVersion,
    onError,
    shouldCreateNewSourceFile,
  ) =>
    resolve(fileName) === checkFileName
      ? ts.createSourceFile(
          fileName,
          checkSource,
          languageVersion,
          true,
          ts.ScriptKind.TS,
        )
      : originalGetSourceFile(
          fileName,
          languageVersion,
          onError,
          shouldCreateNewSourceFile,
        );
  host.fileExists = (fileName) =>
    resolve(fileName) === checkFileName || originalFileExists(fileName);
  host.readFile = (fileName) =>
    resolve(fileName) === checkFileName ? checkSource : originalReadFile(fileName);

  const program = ts.createProgram([checkFileName], compilerOptions, host);
  return ts.getPreEmitDiagnostics(program).map(formatDiagnostic);
}

function addIncrementalRunParameterTypes(
  factoryFunction: ts.FunctionDeclaration,
  edits: Array<{ position: number; text: string }>,
): void {
  const annotate = (fn: ts.FunctionLikeDeclaration): void => {
    const parameter = fn.parameters[0];
    if (parameter?.name && !parameter.type) {
      edits.push({
        position: parameter.name.end,
        text: ": __IncrementalRunContext",
      });
    }
  };
  const visit = (node: ts.Node): void => {
    if (node !== factoryFunction && isIncrementalRunFunction(node)) {
      annotate(node);
    }
    ts.forEachChild(node, visit);
  };
  if (factoryFunction.body) visit(factoryFunction.body);
}

function isIncrementalRunFunction(node: ts.Node): node is ts.FunctionLikeDeclaration {
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node)
  ) {
    return node.name !== undefined && staticPropertyName(node.name) === "run";
  }
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return false;
  if (
    ts.isPropertyAssignment(node.parent) &&
    node.parent.initializer === node &&
    staticPropertyName(node.parent.name) === "run"
  ) {
    return true;
  }
  return ts.isVariableDeclaration(node.parent) &&
    node.parent.initializer === node &&
    ts.isIdentifier(node.parent.name) &&
    node.parent.name.text === "run";
}

function applyEdits(
  source: string,
  edits: readonly { position: number; text: string }[],
): string {
  return [...edits]
    .sort((left, right) => right.position - left.position)
    .reduce(
      (result, edit) =>
        `${result.slice(0, edit.position)}${edit.text}${result.slice(edit.position)}`,
      source,
    );
}

function containsDynamicImport(sourceFile: ts.SourceFile): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      found = true;
      return;
    }
    if (!found) ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function isZodImport(statement: ts.ImportDeclaration): boolean {
  const clause = statement.importClause;
  if (
    statement.moduleSpecifier.getText().slice(1, -1) !== "zod" ||
    !clause ||
    clause.isTypeOnly ||
    clause.name ||
    !clause.namedBindings ||
    !ts.isNamedImports(clause.namedBindings) ||
    clause.namedBindings.elements.length !== 1
  ) {
    return false;
  }

  const [specifier] = clause.namedBindings.elements;
  return Boolean(
    specifier &&
      !specifier.isTypeOnly &&
      !specifier.propertyName &&
      specifier.name.text === "z",
  );
}

function rewriteZodImports(
  source: string,
  imports: readonly ts.Statement[],
): string {
  const edits = imports.flatMap((statement) => {
    if (!ts.isImportDeclaration(statement)) return [];
    const moduleSpecifier = statement.moduleSpecifier;
    return [{
      position: moduleSpecifier.getStart(),
      end: moduleSpecifier.end,
      text: JSON.stringify(ZOD_MODULE_URL),
    }];
  });
  return [...edits]
    .sort((left, right) => right.position - left.position)
    .reduce(
      (result, edit) =>
        `${result.slice(0, edit.position)}${edit.text}${result.slice(edit.end)}`,
      source,
    );
}

function formatDiagnostic(diagnostic: ts.Diagnostic): string {
  const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
  if (!diagnostic.file || diagnostic.start === undefined) return message;

  const { line, character } =
    diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
  return `${line + 1}:${character + 1} ${message}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  expectedKeys: readonly string[],
): boolean {
  const actualKeys = Object.keys(value);
  return (
    actualKeys.length === expectedKeys.length &&
    expectedKeys.every((key) => Object.hasOwn(value, key))
  );
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function log(options: CompileOptions, message: string): void {
  options.log?.(message);
}

function failure(message: string, options: CompileOptions): CompileResponse {
  log(options, `Compilation failed: ${message}`);
  return { ok: false, errors: [message] };
}
