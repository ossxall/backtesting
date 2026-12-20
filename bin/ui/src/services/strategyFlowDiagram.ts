import type { StrategyFlowGraph } from "@/services/workspace";

export function strategyFlowToMermaid(graph: StrategyFlowGraph): string {
  const ids = new Map(
    graph.nodes.map((node, index) => [node.id, `node${index}`]),
  );
  const lines = ["flowchart TD"];

  for (const node of graph.nodes) {
    const id = ids.get(node.id);
    if (!id) continue;
    const label = escapeLabel(node.label);
    switch (node.kind) {
      case "start":
        lines.push(`  ${id}(["${label}"])`);
        break;
      case "decision":
        lines.push(`  ${id}{"${label}"}`);
        break;
      case "end":
        lines.push(`  ${id}(["${label}"])`);
        break;
      default:
        lines.push(`  ${id}["${label}"]`);
        break;
    }
  }

  for (const edge of graph.edges) {
    const from = ids.get(edge.from);
    const to = ids.get(edge.to);
    if (!from || !to) continue;
    const label = edge.label ? `|${escapeLabel(edge.label)}|` : "";
    lines.push(`  ${from} -->${label}${to}`);
  }

  return lines.join("\n");
}

function escapeLabel(value: string): string {
  return value
    .replace(/#/g, "#35;")
    .replace(/&/g, "#38;")
    .replace(/"/g, "#quot;")
    .replace(/</g, "#60;")
    .replace(/>/g, "#62;")
    .replace(/\|/g, "#124;")
    .replace(/\r?\n/g, " · ");
}
