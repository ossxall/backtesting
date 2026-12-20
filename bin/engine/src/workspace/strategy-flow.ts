import { createHash } from "node:crypto";
import { parse } from "@babel/parser";
import * as t from "@babel/types";

export type StrategyFlowNodeKind =
  | "start"
  | "decision"
  | "action"
  | "order"
  | "end"
  | "unsupported";

export interface StrategyFlowNode {
  id: string;
  kind: StrategyFlowNodeKind;
  label: string;
  source_line?: number;
}

export interface StrategyFlowEdge {
  from: string;
  to: string;
  label?: string;
}

export interface StrategyFlowGraph {
  version: 1;
  source_hash: string;
  status: "complete" | "partial";
  entry: string;
  nodes: StrategyFlowNode[];
  edges: StrategyFlowEdge[];
  warnings: string[];
}

interface ExitPort {
  nodeId: string;
  label?: string;
}

const MAX_GRAPH_NODES = 200;
const MAX_GRAPH_EDGES = 1_000;
const MAX_LABEL_LENGTH = 280;

/**
 * Extract a conservative control-flow outline from a strategy without
 * evaluating user code. Unknown statement kinds are represented explicitly.
 */
export function analyzeStrategyFlow(source: string): StrategyFlowGraph {
  const graph: StrategyFlowGraph = {
    version: 1,
    source_hash: createHash("sha256").update(source, "utf8").digest("hex"),
    status: "complete",
    entry: "n0",
    nodes: [],
    edges: [],
    warnings: [],
  };
  let nextId = 0;
  let limitNodeId: string | null = null;
  let edgeLimitWarningAdded = false;
  const start = addNode("start", "Evaluar estrategia por vela");
  graph.entry = start;

  let file: t.File;
  try {
    file = parse(source, {
      sourceType: "module",
      plugins: ["typescript"],
    });
  } catch (error) {
    const line =
      typeof error === "object" &&
      error !== null &&
      "loc" in error &&
      typeof error.loc === "object" &&
      error.loc !== null &&
      "line" in error.loc &&
      typeof error.loc.line === "number"
        ? error.loc.line
        : undefined;
    addWarning(
      `No se pudo analizar la sintaxis TypeScript${line ? ` cerca de la línea ${line}` : ""}.`,
    );
    const unsupported = addNode(
      "unsupported",
      "No se pudo analizar el código de la estrategia",
    );
    connect([{ nodeId: start }], unsupported);
    addNodeAndConnect("end", "Fin", unsupported);
    return graph;
  }

  const updateBody = findUpdateBody(file);
  if (!updateBody) {
    addWarning("No se encontró createStrategy().update() con un cuerpo analizable.");
    const unsupported = addNode(
      "unsupported",
      "No se encontró la función update()",
    );
    connect([{ nodeId: start }], unsupported);
    addNodeAndConnect("end", "Fin", unsupported);
    return graph;
  }

  const entryWork = addNode(
    "action",
    "Leer indicadores, vela y contexto de cartera",
    updateBody[0],
  );
  connect([{ nodeId: start }], entryWork);
  const exits = compileStatements(updateBody, [{ nodeId: entryWork }]);
  if (exits.length > 0) {
    const end = addNode("end", "Fin de la evaluación");
    connect(exits, end);
  }

  return graph;

  function addNode(
    kind: StrategyFlowNodeKind,
    label: string,
    sourceNode?: t.Node,
  ): string {
    if (graph.nodes.length >= MAX_GRAPH_NODES - 1) {
      graph.status = "partial";
      if (!limitNodeId) {
        limitNodeId = `n${nextId++}`;
        graph.nodes.push({
          id: limitNodeId,
          kind: "unsupported",
          label: "Se alcanzó el límite de detalle del diagrama",
        });
        graph.warnings.push(`El diagrama se limitó a ${MAX_GRAPH_NODES} nodos.`);
      }
      return limitNodeId;
    }

    const id = `n${nextId++}`;
    graph.nodes.push({
      id,
      kind,
      label: shorten(label),
      ...(sourceNode?.loc ? { source_line: sourceNode.loc.start.line } : {}),
    });
    return id;
  }

  function connect(ports: ExitPort[], to: string): void {
    for (const port of ports) {
      if (graph.edges.length >= MAX_GRAPH_EDGES) {
        graph.status = "partial";
        if (!edgeLimitWarningAdded) {
          edgeLimitWarningAdded = true;
          graph.warnings.push(
            `El diagrama se limitó a ${MAX_GRAPH_EDGES} conexiones.`,
          );
        }
        break;
      }
      graph.edges.push({
        from: port.nodeId,
        to,
        ...(port.label ? { label: port.label } : {}),
      });
    }
  }

  function addWarning(message: string): void {
    graph.status = "partial";
    if (!graph.warnings.includes(message)) graph.warnings.push(message);
  }

  function addNodeAndConnect(
    kind: StrategyFlowNodeKind,
    label: string,
    from: string,
  ): void {
    const id = addNode(kind, label);
    connect([{ nodeId: from }], id);
  }

  function compileStatements(
    statements: readonly t.Statement[],
    incoming: ExitPort[],
  ): ExitPort[] {
    let exits = incoming;
    for (const statement of statements) {
      if (exits.length === 0) break;

      if (t.isIfStatement(statement)) {
        const decision = addNode(
          "decision",
          nodeText(source, statement.test),
          statement.test,
        );
        connect(exits, decision);
        const trueExits = compileBranch(statement.consequent, {
          nodeId: decision,
          label: "Sí",
        });
        const falseExits = statement.alternate
          ? compileBranch(statement.alternate, {
              nodeId: decision,
              label: "No",
            })
          : [{ nodeId: decision, label: "No" }];
        exits = [...trueExits, ...falseExits];
        continue;
      }

      if (t.isReturnStatement(statement)) {
        exits = compileReturn(statement, exits);
        continue;
      }

      if (t.isBlockStatement(statement)) {
        exits = compileStatements(statement.body, exits);
        continue;
      }

      if (t.isExpressionStatement(statement)) {
        const expression = statement.expression;
        const isStateMutation =
          t.isAssignmentExpression(expression) || t.isUpdateExpression(expression);
        const node = addNode(
          isStateMutation ? "action" : "unsupported",
          isStateMutation
            ? `Actualizar estado: ${nodeText(source, expression)}`
            : `Expresión: ${nodeText(source, expression)}`,
          statement,
        );
        connect(exits, node);
        if (!isStateMutation) {
          addWarning(
            "Hay expresiones que se muestran como pasos opacos; no se ejecutan durante el análisis.",
          );
        }
        exits = [{ nodeId: node }];
        continue;
      }

      if (t.isVariableDeclaration(statement)) {
        const node = addNode(
          "action",
          `Calcular: ${nodeText(source, statement)}`,
          statement,
        );
        connect(exits, node);
        exits = [{ nodeId: node }];
        continue;
      }

      const node = addNode(
        "unsupported",
        `Construcción no desglosada: ${nodeText(source, statement)}`,
        statement,
      );
      connect(exits, node);
      addWarning(
        "Una o más construcciones TypeScript no se desglosaron; el diagrama es parcial.",
      );
      exits = [{ nodeId: node }];
    }
    return exits;
  }

  function compileBranch(
    branch: t.Statement,
    from: ExitPort,
  ): ExitPort[] {
    if (t.isBlockStatement(branch)) {
      return compileStatements(branch.body, [from]);
    }
    return compileStatements([branch], [from]);
  }

  function compileReturn(
    statement: t.ReturnStatement,
    incoming: ExitPort[],
  ): ExitPort[] {
    const expression = statement.argument;
    const orders = expression ? extractOrders(expression) : [];
    if (orders.length > 0) {
      const order = addNode("order", orders.join("\n"), statement);
      connect(incoming, order);
      return [];
    }

    const isEmptyArray =
      expression && t.isArrayExpression(expression) && expression.elements.length === 0;
    const isUndefined =
      expression === null ||
      (t.isIdentifier(expression) && expression.name === "undefined");
    const kind = isEmptyArray || isUndefined ? "end" : "unsupported";
    const label =
      kind === "end"
        ? "Fin: sin orden"
        : `Retorno dinámico: ${expression ? nodeText(source, expression) : "return"}`;
    const terminal = addNode(kind, label, statement);
    connect(incoming, terminal);
    if (kind === "unsupported") {
      addWarning(
        "Hay retornos dinámicos cuyo resultado no se puede determinar estáticamente.",
      );
    }
    return [];
  }

  function extractOrders(expression: t.Expression): string[] {
    const elements = t.isArrayExpression(expression)
      ? expression.elements
      : [expression];
    const orders: string[] = [];
    for (const element of elements) {
      if (!element) continue;
      if (t.isSpreadElement(element)) {
        orders.push("Emitir orden dinámica (spread)");
        addWarning("Se encontró una orden dinámica que no se pudo desglosar.");
        continue;
      }
      if (!t.isObjectExpression(element)) {
        orders.push(`Emitir orden dinámica: ${nodeText(source, element)}`);
        addWarning("Se encontró una orden dinámica que no se pudo desglosar.");
        continue;
      }

      const fields = new Map<string, t.Expression>();
      for (const property of element.properties) {
        if (t.isSpreadElement(property)) {
          addWarning("Una orden contiene propiedades dinámicas no desglosadas.");
          continue;
        }
        if (!t.isObjectProperty(property) || property.computed) continue;
        const name = propertyName(property.key);
        if (name && t.isExpression(property.value)) {
          fields.set(name, property.value);
        }
      }
      if (staticValue(fields.get("kind")) !== "order") continue;

      const orderFields: Array<[string, t.Expression | undefined]> = [
        ["Acción", fields.get("action") ?? fields.get("effect")],
        ["Posición", fields.get("positionSide") ?? fields.get("side")],
        ["Tipo", fields.get("type")],
        ["Timeframe", fields.get("timeframe")],
        ["Stop loss %", fields.get("stopLossPercent")],
        ["Capital %", fields.get("cashFraction") ?? fields.get("notionalFraction")],
      ];
      const values = orderFields
        .filter((entry): entry is [string, t.Expression] => Boolean(entry[1]))
        .map(([label, value]) => `${label}: ${expressionValue(value)}`);
      orders.push(`Emitir orden\n${values.join(" · ") || "detalles dinámicos"}`);
    }
    return orders;
  }

  function expressionValue(expression: t.Expression): string {
    if (t.isArrowFunctionExpression(expression) || t.isFunctionExpression(expression)) {
      return "dinámico";
    }
    return shorten(nodeText(source, expression), 100);
  }
}

function findUpdateBody(file: t.File): t.Statement[] | null {
  let factory: t.FunctionDeclaration | null = null;
  for (const statement of file.program.body) {
    const declaration = t.isExportNamedDeclaration(statement)
      ? statement.declaration
      : statement;
    if (
      declaration &&
      t.isFunctionDeclaration(declaration) &&
      declaration.id?.name === "createStrategy"
    ) {
      factory = declaration;
      break;
    }
  }
  if (!factory?.body) return null;

  const returned = findFactoryReturn(factory.body.body);
  if (!returned || !t.isObjectExpression(returned)) return null;
  const update = returned.properties.find((property) => {
    if (t.isObjectMethod(property)) return propertyName(property.key) === "update";
    return (
      t.isObjectProperty(property) &&
      !property.computed &&
      propertyName(property.key) === "update"
    );
  });
  if (!update) return null;
  if (t.isObjectMethod(update)) return update.body.body;
  if (
    t.isObjectProperty(update) &&
    (t.isArrowFunctionExpression(update.value) ||
      t.isFunctionExpression(update.value))
  ) {
    return t.isBlockStatement(update.value.body)
      ? update.value.body.body
      : [t.returnStatement(update.value.body)];
  }
  return null;
}

function findFactoryReturn(
  statements: readonly t.Statement[],
): t.Expression | null {
  for (const statement of statements) {
    if (t.isReturnStatement(statement) && statement.argument) {
      return statement.argument;
    }
    // Permit closure setup, but do not guess which strategy object a
    // conditional or other control-flow construct will return.
    if (
      t.isVariableDeclaration(statement) ||
      t.isFunctionDeclaration(statement) ||
      t.isEmptyStatement(statement)
    ) {
      continue;
    }
    return null;
  }
  return null;
}

function propertyName(key: t.Expression | t.Identifier | t.PrivateName): string | null {
  if (t.isIdentifier(key)) return key.name;
  if (t.isStringLiteral(key)) return key.value;
  if (t.isNumericLiteral(key)) return String(key.value);
  return null;
}

function staticValue(expression: t.Expression | undefined): string | null {
  if (expression && t.isStringLiteral(expression)) return expression.value;
  if (
    expression &&
    t.isTemplateLiteral(expression) &&
    expression.expressions.length === 0
  ) {
    return expression.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

function nodeText(source: string, node: t.Node): string {
  return source.slice(node.start ?? 0, node.end ?? 0);
}

function shorten(value: string, limit = MAX_LABEL_LENGTH): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > limit
    ? `${normalized.slice(0, limit - 1)}…`
    : normalized;
}
