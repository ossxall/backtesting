import assert from "node:assert/strict";
import test from "node:test";

import { analyzeStrategyFlow } from "./strategy-flow.js";

test("strategy flow extracts decisions, state changes, and static order metadata", () => {
  const source = `export function createStrategy(): BacktestStrategy {
    let armed = true;
    return {
      update(values, context) {
        const rsi = values[0];
        if (!rsi || rsi.value === null) return [];
        if (rsi.value > 30) {
          armed = true;
          return [];
        }
        if (!armed) return [];
        armed = false;
        return [{
          kind: "order",
          positionSide: "long",
          action: context.portfolio.long.quantity > 0 ? "add" : "open",
          type: "market",
          timeframe: "30m",
          stopLossPercent: -1,
          cashFraction: 0.25,
        }];
      },
      applyOldState() {},
      getOldState() { return { armed }; },
    };
  }`;

  const graph = analyzeStrategyFlow(source);

  assert.equal(graph.status, "complete");
  assert.equal(graph.source_hash.length, 64);
  assert.ok(graph.nodes.some((node) => node.kind === "decision" && node.label.includes("rsi.value > 30")));
  assert.ok(graph.nodes.some((node) => node.kind === "action" && node.label.includes("armed = false")));
  const order = graph.nodes.find((node) => node.kind === "order");
  assert.ok(order);
  assert.match(order.label, /Acción: context\.portfolio\.long\.quantity > 0/);
  assert.match(order.label, /Timeframe: "30m"/);
  assert.match(order.label, /Stop loss %: -1/);
  assert.ok(graph.nodes.some((node) => node.kind === "action" && node.label.includes("const rsi")));
  assert.ok(graph.edges.some((edge) => edge.label === "Sí"));
  assert.ok(graph.edges.some((edge) => edge.label === "No"));
});

test("strategy flow marks unsupported control flow as partial rather than guessing", () => {
  const graph = analyzeStrategyFlow(`export function createStrategy(): BacktestStrategy {
    return {
      update(_values, context) {
        while (context.index > 10) {
          return [];
        }
        return [];
      },
      applyOldState() {},
      getOldState() { return null; },
    };
  }`);

  assert.equal(graph.status, "partial");
  assert.ok(graph.nodes.some((node) => node.kind === "unsupported"));
  assert.ok(graph.warnings.some((warning) => warning.includes("parcial")));
});

test("strategy flow returns a useful partial graph for invalid TypeScript", () => {
  const graph = analyzeStrategyFlow("export function createStrategy( {");

  assert.equal(graph.status, "partial");
  assert.ok(graph.warnings.some((warning) => warning.includes("sintaxis TypeScript")));
  assert.ok(graph.nodes.some((node) => node.kind === "unsupported"));
});

test("strategy flow recognizes concise no-order update functions", () => {
  const graph = analyzeStrategyFlow(`export function createStrategy(): BacktestStrategy {
    return {
      update: () => [],
      applyOldState: () => {},
      getOldState: () => null,
    };
  }`);

  assert.equal(graph.status, "complete");
  assert.ok(graph.nodes.some((node) => node.kind === "end" && node.label === "Fin: sin orden"));
  assert.ok(!graph.nodes.some((node) => node.label === "Fin de la evaluación"));
});

test("strategy flow does not guess among conditional factory returns", () => {
  const graph = analyzeStrategyFlow(`export function createStrategy(): BacktestStrategy {
    if (Math.random() > 0.5) {
      return { update() { return []; } } as BacktestStrategy;
    }
    return { update() { return []; } } as BacktestStrategy;
  }`);

  assert.equal(graph.status, "partial");
  assert.ok(graph.warnings.some((warning) => warning.includes("update()")));
});
