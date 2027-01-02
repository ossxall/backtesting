import * as ts from "typescript";
import { dirname, resolve } from "node:path";
import {
  capStrategyDiagnostics,
  type StrategyAnalysisInput,
  type StrategyDiagnostic,
} from "./strategyValidation.ts";
import { TIMEFRAMES, type Timeframe } from "./types.ts";
import {
  isOutputSchema,
  type IndicatorOutputSchema,
} from "./outputSchema.ts";

interface WorkerScope {
  onmessage: ((event: MessageEvent<StrategyAnalysisInput>) => void) | null;
  postMessage(value: unknown): void;
}

const scope = globalThis as unknown as WorkerScope;

scope.onmessage = ({ data }) => {
  try {
    scope.postMessage(analyzeStrategy(data));
  } catch {
    scope.postMessage({ failed: true });
  }
};

export function analyzeStrategy(input: StrategyAnalysisInput) {
  const { source, timeframes, indicators, contracts } = input;
  const sourceFile = ts.createSourceFile(
    "strategy.ts",
    source,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.TS,
  );
  const diagnostics: StrategyDiagnostic[] = [];

  for (const diagnostic of (
    sourceFile as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }
  ).parseDiagnostics) {
    diagnostics.push(tsDiagnostic(diagnostic, source.length));
  }
  if (diagnostics.length > 0) return capStrategyDiagnostics(diagnostics, source.length);

  const declaration = findStrategyMap(sourceFile, diagnostics, timeframes);
  if (!declaration) return capStrategyDiagnostics(diagnostics, source.length);

  const referenceDirective = sourceFile.referencedFiles[0] ??
    sourceFile.typeReferenceDirectives[0] ??
    sourceFile.libReferenceDirectives[0];
  if (referenceDirective) {
    diagnostics.push({
      severity: "error",
      code: "STRATEGY_TYPE_REFERENCE_NOT_ALLOWED",
      message: "Triple-slash reference directives are not allowed in strategy source.",
      start: referenceDirective.pos,
      end: referenceDirective.end,
    });
  }
  inspectForbiddenSyntax(sourceFile, declaration.name, diagnostics);
  inspectPublishedIndicators(timeframes, indicators, contracts, diagnostics, source.length);
  if (diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
    return capStrategyDiagnostics(diagnostics, source.length);
  }

  const selectedCodeIds = new Map<Timeframe, string[]>();
  const contractById = new Map(contracts.map((contract) => [contract.id.toLowerCase(), contract]));
  const selectedContracts = new Map<
    Timeframe,
    Array<{
      codeId: string;
      contractSchemaVersion: number;
      outputSchema?: IndicatorOutputSchema;
    }>
  >();
  for (const timeframe of TIMEFRAMES) {
    const timeframeContracts = (indicators[timeframe] ?? [])
      .map((id) => contractById.get(id.toLowerCase()))
      .filter((contract) => contract !== undefined)
      .map((contract) => ({
        codeId: contract.codeId,
        contractSchemaVersion: contract.contractSchemaVersion,
        ...(contract.outputSchema ? { outputSchema: contract.outputSchema } : {}),
      }));
    selectedContracts.set(timeframe, timeframeContracts);
    selectedCodeIds.set(timeframe, timeframeContracts.map(({ codeId }) => codeId));
  }

  const handlers = declaration.initializer.properties;
  const actualTimeframes: Timeframe[] = [];
  for (const property of handlers) {
    if (!ts.isPropertyAssignment(property)) continue;
    const timeframe = readStaticPropertyName(property.name);
    if (timeframe && TIMEFRAMES.includes(timeframe as Timeframe)) {
      actualTimeframes.push(timeframe as Timeframe);
    }
  }

  for (const timeframe of timeframes) {
    if (actualTimeframes.includes(timeframe)) continue;
    diagnostics.push({
      severity: "info",
      code: "STRATEGY_HANDLER_TIMEFRAME_SUGGESTION",
      message: `No ${timeframe} handler is defined. Add one if this strategy should react to that timeframe.`,
      start: source.length,
      end: source.length,
    });
  }

  const prelude = getPrelude(timeframes, selectedContracts);
  const typeAnnotation = ": __SLHandlerMap";
  const checkedSource = addHandlerMapType(source, declaration.name.end, prelude, typeAnnotation);
  diagnostics.push(...checkTypes(
    checkedSource,
    source.length,
    prelude.length,
    declaration.name.end,
    typeAnnotation.length,
  ));
  return capStrategyDiagnostics(diagnostics, source.length);
}

interface StrategyMapDeclaration {
  name: ts.Identifier;
  initializer: ts.ObjectLiteralExpression;
}

function findStrategyMap(
  sourceFile: ts.SourceFile,
  diagnostics: StrategyDiagnostic[],
  timeframes: readonly Timeframe[],
): StrategyMapDeclaration | undefined {
  let declaration: StrategyMapDeclaration | undefined;
  for (const statement of sourceFile.statements) {
    if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) {
      if (statement.modifiers?.length) {
        diagnostics.push(customDiagnostic(
          "STRATEGY_UNSUPPORTED_TOP_LEVEL",
          "Only local type declarations are supported at the top level.",
          statement,
        ));
      }
      continue;
    }
    if (
      !ts.isVariableStatement(statement) ||
      !(statement.declarationList.flags & ts.NodeFlags.Const) ||
      statement.declarationList.declarations.length !== 1 ||
      statement.modifiers?.length
    ) {
      diagnostics.push(customDiagnostic(
        "STRATEGY_UNSUPPORTED_TOP_LEVEL",
        "Only type declarations and one const onTimeframeClose object are allowed at the top level.",
        statement,
      ));
      continue;
    }
    const candidate = statement.declarationList.declarations[0]!;
    if (
      !ts.isIdentifier(candidate.name) ||
      candidate.name.text !== "onTimeframeClose" ||
      !candidate.initializer ||
      !ts.isObjectLiteralExpression(candidate.initializer)
    ) {
      diagnostics.push(customDiagnostic(
        "STRATEGY_MAP_REQUIRED",
        "Declare onTimeframeClose as a const initialized with an object literal.",
        candidate,
      ));
      continue;
    }
    if (declaration) {
      diagnostics.push(customDiagnostic(
        "STRATEGY_MAP_DUPLICATE",
        "Declare onTimeframeClose only once.",
        candidate.name,
      ));
      continue;
    }
    declaration = { name: candidate.name, initializer: candidate.initializer };

    if (candidate.initializer.properties.length === 0) {
      diagnostics.push(customDiagnostic(
        "STRATEGY_HANDLER_REQUIRED",
        "onTimeframeClose must contain at least one handler.",
        candidate.initializer,
      ));
    }
    const seen = new Set<string>();
    for (const property of candidate.initializer.properties) {
      if (!ts.isPropertyAssignment(property)) {
        diagnostics.push(customDiagnostic(
          "STRATEGY_UNSUPPORTED_MAP_PROPERTY",
          "Handlers must be static properties with function values; spreads, methods, and accessors are not supported.",
          property,
        ));
        continue;
      }
      const propertyName = readStaticPropertyName(property.name);
      if (!propertyName) {
        diagnostics.push(customDiagnostic(
          "STRATEGY_DYNAMIC_HANDLER_KEY",
          "Handler keys must be static timeframe names.",
          property.name,
        ));
        continue;
      }
      if (seen.has(propertyName)) {
        diagnostics.push(customDiagnostic(
          "STRATEGY_DUPLICATE_HANDLER",
          `The ${propertyName} handler is declared more than once.`,
          property.name,
        ));
      }
      seen.add(propertyName);
      if (!TIMEFRAMES.includes(propertyName as Timeframe)) {
        diagnostics.push(customDiagnostic(
          "STRATEGY_INVALID_HANDLER_TIMEFRAME",
          `The '${propertyName}' handler uses an unsupported timeframe.`,
          property.name,
        ));
      } else if (!timeframes.includes(propertyName as Timeframe)) {
        diagnostics.push(customDiagnostic(
          "STRATEGY_HANDLER_TIMEFRAME_NOT_DECLARED",
          `The handler for ${propertyName} is not declared in the selected timeframes.`,
          property.name,
        ));
      }
      const handler = property.initializer;
      if (
        (!ts.isArrowFunction(handler) && !ts.isFunctionExpression(handler)) ||
        handler.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword) ||
        handler.asteriskToken
      ) {
        diagnostics.push(customDiagnostic(
          "STRATEGY_SYNCHRONOUS_HANDLER_REQUIRED",
          "Each timeframe handler must be a synchronous function or arrow function.",
          handler,
        ));
      }
    }
  }
  return declaration;
}

function inspectForbiddenSyntax(
  sourceFile: ts.SourceFile,
  declarationName: ts.Identifier,
  diagnostics: StrategyDiagnostic[],
): void {
  const forbiddenNames = new Set([
    "eval",
    "Function",
    "require",
    "globalThis",
    "process",
    "Bun",
    "fetch",
    "XMLHttpRequest",
    "WebSocket",
    "importScripts",
  ]);
  const visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) ||
      ts.isImportEqualsDeclaration(node) ||
      (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
    ) {
      diagnostics.push(customDiagnostic(
        "STRATEGY_IMPORT_NOT_ALLOWED",
        "Imports are not supported in strategy source.",
        node,
      ));
    }
    if (ts.isImportTypeNode(node)) {
      diagnostics.push(customDiagnostic(
        "STRATEGY_IMPORT_NOT_ALLOWED",
        "Type imports are not supported in strategy source.",
        node,
      ));
    }
    if (
      ts.isIdentifier(node) &&
      forbiddenNames.has(node.text) &&
      !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
    ) {
      diagnostics.push(customDiagnostic(
        "STRATEGY_DYNAMIC_EXECUTION_NOT_ALLOWED",
        `The '${node.text}' global is not supported in strategy source.`,
        node,
      ));
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === "constructor") {
      diagnostics.push(customDiagnostic(
        "STRATEGY_DYNAMIC_EXECUTION_NOT_ALLOWED",
        "Constructor-based dynamic execution is not supported in strategy source.",
        node.name,
      ));
    }
    if (
      ts.isElementAccessExpression(node) &&
      node.argumentExpression &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === "constructor"
    ) {
      diagnostics.push(customDiagnostic(
        "STRATEGY_DYNAMIC_EXECUTION_NOT_ALLOWED",
        "Constructor-based dynamic execution is not supported in strategy source.",
        node.argumentExpression,
      ));
    }
    if (
      ts.isIdentifier(node) &&
      node.text === "onTimeframeClose" &&
      node !== declarationName
    ) {
      diagnostics.push(customDiagnostic(
        "STRATEGY_MAP_MUTATION_NOT_ALLOWED",
        "Do not reference or mutate onTimeframeClose outside its declaration.",
        node,
      ));
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

function inspectPublishedIndicators(
  timeframes: readonly Timeframe[],
  indicators: StrategyAnalysisInput["indicators"],
  contracts: StrategyAnalysisInput["contracts"],
  diagnostics: StrategyDiagnostic[],
  sourceLength: number,
): void {
  const byId = new Map(contracts.map((contract) => [contract.id.toLowerCase(), contract]));
  for (const timeframe of timeframes) {
    const selected = (indicators[timeframe] ?? [])
      .map((id) => byId.get(id.toLowerCase()))
      .filter((contract) => contract !== undefined);
    const seen = new Set<string>();
    for (const contract of selected) {
      if (
        ![1, 2, 3].includes(contract.contractSchemaVersion) ||
        (contract.contractSchemaVersion === 1 && contract.outputSchema !== undefined) ||
        ([2, 3].includes(contract.contractSchemaVersion) &&
          !isOutputSchema(contract.outputSchema))
      ) {
        diagnostics.push({
          severity: "error",
          code: "INDICATOR_SCHEMA_METADATA_INVALID",
          message: `Published indicator '${contract.codeId}' has invalid output schema metadata.`,
          start: sourceLength,
          end: sourceLength,
        });
      }
      const key = contract.codeId.toLowerCase();
      if (seen.has(key)) {
        diagnostics.push({
          severity: "error",
          code: "INDICATOR_CODE_ID_COLLISION",
          message: `More than one selected indicator uses codeId '${contract.codeId}' in ${timeframe}.`,
          start: sourceLength,
          end: sourceLength,
        });
      }
      seen.add(key);
    }
  }
}

function getPrelude(
  timeframes: readonly Timeframe[],
  contracts: ReadonlyMap<
    Timeframe,
    readonly {
      codeId: string;
      contractSchemaVersion: number;
      outputSchema?: IndicatorOutputSchema;
    }[]
  >,
): string {
  const timeframeLiterals = TIMEFRAMES.map((timeframe) => JSON.stringify(timeframe)).join(" | ");
  const lines = [
    `type __SLTimeframe = ${timeframeLiterals};`,
    `type __SLDecision = { action: "BUY" | "SELL" | "HOLD" };`,
    `type __SLCandle = { index: number; time: number; open: number; high: number; low: number; close: number; volume: number };`,
    `type __SLSnapshot<T extends object> = { current: Readonly<T> | null; previous: Readonly<T> | null };`,
  ];
  for (const timeframe of TIMEFRAMES) {
    const selected = [...new Map(
      (contracts.get(timeframe) ?? []).map((contract) => [contract.codeId, contract]),
    ).values()].sort((left, right) =>
      left.codeId < right.codeId ? -1 : left.codeId > right.codeId ? 1 : 0
    );
    const keyType = selected.length
      ? selected.map(({ codeId }) => JSON.stringify(codeId)).join(" | ")
      : "never";
    const overloads = selected.map((contract, index) => {
      const outputType = `__SLOutputs_${timeframe.replace(/\W/g, "_")}_${index}`;
      const outputShape = [2, 3].includes(contract.contractSchemaVersion) &&
          contract.outputSchema
        ? `{ ${Object.entries(contract.outputSchema).map(([name, descriptor]) =>
          `${JSON.stringify(name)}: number${descriptor.nullable ? " | null" : ""}`
        ).join("; ")} }`
        : `Readonly<Record<string, number | null>>`;
      lines.push(`type ${outputType} = ${outputShape};`);
      return `get(codeId: ${JSON.stringify(contract.codeId)}): __SLSnapshot<${outputType}>;`;
    });
    lines.push(
      `type __SLIndicators_${timeframe.replace(/\W/g, "_")} = Omit<ReadonlyMap<${keyType}, unknown>, "get"> & { ${overloads.length ? overloads.join(" ") : `get(codeId: never): never;`} };`,
    );
    lines.push(
      `type __SLTimeframeSnapshot_${timeframe.replace(/\W/g, "_")} = { candle: __SLCandle | null; isNewCandle: boolean; indicators: __SLIndicators_${timeframe.replace(/\W/g, "_")} };`,
    );
  }
  lines.push(
    `type __SLTimeframeSnapshots = { ${TIMEFRAMES.map((timeframe) =>
      `${JSON.stringify(timeframe)}: __SLTimeframeSnapshot_${timeframe.replace(/\W/g, "_")}`
    ).join("; ")} };`,
  );
  lines.push(
    `type __SLTimeframeSnapshotValue = __SLTimeframeSnapshots[keyof __SLTimeframeSnapshots];`,
  );
  lines.push(
    `interface __SLTimeframeSnapshotMap extends ReadonlyMap<__SLTimeframe, __SLTimeframeSnapshotValue> { get<K extends __SLTimeframe>(timeframe: K): __SLTimeframeSnapshots[K] | undefined; }`,
  );
  for (const timeframe of timeframes) {
    lines.push(
      `type __SLContext_${timeframe.replace(/\W/g, "_")} = { candle: __SLCandle; indicators: __SLIndicators_${timeframe.replace(/\W/g, "_")}; timeframes: __SLTimeframeSnapshotMap; index: number; decisionTime: number };`,
    );
  }
  lines.push(
    `type __SLHandlerMap = Partial<{ ${timeframes.map((timeframe) =>
      `${JSON.stringify(timeframe)}: (context: __SLContext_${timeframe.replace(/\W/g, "_")}) => __SLDecision | undefined | void`
    ).join("; ")} }>;`,
  );
  return `${lines.join("\n")}\n`;
}

function addHandlerMapType(
  source: string,
  nameEnd: number,
  prelude: string,
  typeAnnotation: string,
): string {
  return `${prelude}${source.slice(0, nameEnd)}${typeAnnotation}${source.slice(nameEnd)}\nexport { onTimeframeClose };\n`;
}

function checkTypes(
  source: string,
  sourceLength: number,
  preludeLength: number,
  annotationStart: number,
  annotationLength: number,
): StrategyDiagnostic[] {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Classic,
    lib: ["lib.es2022.d.ts"],
    strict: true,
    noEmit: true,
    noResolve: true,
    types: [],
    typeRoots: [],
    skipLibCheck: true,
  };
  const virtualFile = resolve("/strategy-validation/strategy.ts");
  const typescriptLibDirectory = resolve(dirname(ts.getDefaultLibFilePath(options)));
  const compilerHost = ts.createCompilerHost(options);
  const readFile = compilerHost.readFile.bind(compilerHost);
  const isAllowedLibraryFile = (fileName: string) =>
    resolve(dirname(fileName)) === typescriptLibDirectory &&
    /^lib\.[a-z0-9.]+\.d\.ts$/i.test(fileName.split(/[\\/]/).at(-1) ?? "");
  compilerHost.fileExists = (fileName) =>
    resolve(fileName) === virtualFile || (isAllowedLibraryFile(fileName) && readFile(fileName) !== undefined);
  compilerHost.readFile = (fileName) => {
    if (resolve(fileName) === virtualFile) return source;
    if (isAllowedLibraryFile(fileName)) return readFile(fileName);
    return undefined;
  };
  compilerHost.getSourceFile = (fileName, languageVersion) => {
    const text = compilerHost.readFile(fileName);
    return text === undefined
      ? undefined
      : ts.createSourceFile(fileName, text, languageVersion, true, ts.ScriptKind.TS);
  };
  compilerHost.resolveModuleNames = () => [];
  compilerHost.resolveTypeReferenceDirectives = () => [];
  compilerHost.directoryExists = (directoryName) =>
    resolve(directoryName) === typescriptLibDirectory;
  compilerHost.getDirectories = () => [];
  compilerHost.realpath = (fileName) => resolve(fileName);
  compilerHost.getCurrentDirectory = () => "/strategy-validation";
  compilerHost.getCanonicalFileName = (fileName) => fileName;
  compilerHost.useCaseSensitiveFileNames = () => true;
  compilerHost.getNewLine = () => "\n";

  const program = ts.createProgram([virtualFile], options, compilerHost);
  const diagnostics: StrategyDiagnostic[] = [];
  for (const diagnostic of ts.getPreEmitDiagnostics(program)) {
    if (
      !diagnostic.file ||
      resolve(diagnostic.file.fileName) !== virtualFile ||
      diagnostic.start === undefined
    ) {
      throw new Error("The TypeScript checker returned a diagnostic outside the strategy source.");
    }
    const rawStart = diagnostic.start ?? 0;
    const rawEnd = rawStart + (diagnostic.length ?? 1);
    const sourceStart = mapDiagnosticOffset(
      rawStart,
      sourceLength,
      preludeLength,
      annotationStart,
      annotationLength,
    );
    const sourceEnd = mapDiagnosticOffset(
      rawEnd,
      sourceLength,
      preludeLength,
      annotationStart,
      annotationLength,
    );
    if (sourceStart === undefined || sourceEnd === undefined) continue;
    diagnostics.push(tsDiagnostic(diagnostic, sourceLength, sourceStart, sourceEnd));
  }
  return diagnostics;
}

function mapDiagnosticOffset(
  virtualOffset: number,
  sourceLength: number,
  preludeLength: number,
  annotationStart: number,
  annotationLength: number,
): number | undefined {
  if (virtualOffset < preludeLength) return undefined;
  const offset = virtualOffset - preludeLength;
  if (offset > sourceLength + annotationLength) return undefined;
  if (offset <= annotationStart) return offset;
  if (offset <= annotationStart + annotationLength) return annotationStart;
  return Math.min(sourceLength, offset - annotationLength);
}

function tsDiagnostic(
  diagnostic: ts.Diagnostic,
  sourceLength: number,
  start = diagnostic.start ?? 0,
  end = start + (diagnostic.length ?? 1),
): StrategyDiagnostic {
  const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, "'<literal>'")
    .slice(0, 400);
  return {
    severity: "error",
    code: diagnostic.code === 0 ? "STRATEGY_SYNTAX_ERROR" : `TS${diagnostic.code}`,
    message,
    start: Math.max(0, Math.min(sourceLength, start)),
    end: Math.max(
      Math.max(0, Math.min(sourceLength, start)),
      Math.min(sourceLength, end),
    ),
  };
}

function customDiagnostic(
  code: string,
  message: string,
  node: ts.Node,
): StrategyDiagnostic {
  return {
    severity: "error",
    code,
    message,
    start: node.getStart(),
    end: node.getEnd(),
  };
}

function readStaticPropertyName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
}
