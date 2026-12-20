<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import {
  analyzeWorkspaceStrategyFlow,
  type StrategyFlowGraph,
  WorkspaceError,
} from "@/services/workspace";
import { strategyFlowToMermaid } from "@/services/strategyFlowDiagram";

const props = defineProps<{
  source: string;
}>();

const graph = ref<StrategyFlowGraph | null>(null);
const loading = ref(false);
const error = ref("");
const diagramSvg = ref("");
const diagramError = ref("");
const diagramSource = computed(() =>
  graph.value ? strategyFlowToMermaid(graph.value) : "",
);

let analysisVersion = 0;
let renderVersion = 0;
let activeController: AbortController | null = null;
let mermaidInitialized = false;
let nextRenderId = 0;

watch(
  () => props.source,
  (source) => {
    const version = ++analysisVersion;
    activeController?.abort();
    activeController = null;
    graph.value = null;
    diagramSvg.value = "";
    error.value = "";
    diagramError.value = "";

    if (!source.trim()) {
      loading.value = false;
      return;
    }

    const controller = new AbortController();
    activeController = controller;
    loading.value = true;
    void analyzeWorkspaceStrategyFlow(source, controller.signal)
      .then((result) => {
        if (version === analysisVersion) graph.value = result;
      })
      .catch((analysisError: unknown) => {
        if (version !== analysisVersion || controller.signal.aborted) return;
        error.value =
          analysisError instanceof WorkspaceError &&
          analysisError.diagnostics.length > 0
            ? analysisError.diagnostics.join("\n")
            : analysisError instanceof Error
              ? analysisError.message
              : "No se pudo analizar la lógica de la estrategia.";
      })
      .finally(() => {
        if (version === analysisVersion) loading.value = false;
      });
  },
  { immediate: true },
);

watch(
  diagramSource,
  (source) => void renderDiagram(source),
  { immediate: true },
);

onBeforeUnmount(() => {
  analysisVersion += 1;
  renderVersion += 1;
  activeController?.abort();
});

async function renderDiagram(source: string): Promise<void> {
  const version = ++renderVersion;
  diagramSvg.value = "";
  diagramError.value = "";
  if (!source) return;

  try {
    const mermaidModule = await import("mermaid");
    const mermaid = mermaidModule.default;
    if (!mermaidInitialized) {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: "base",
        themeVariables: {
          background: "transparent",
          primaryColor: "transparent",
          secondaryColor: "transparent",
          tertiaryColor: "transparent",
          primaryTextColor: "#808080",
          secondaryTextColor: "#808080",
          tertiaryTextColor: "#808080",
          textColor: "#808080",
          lineColor: "#808080",
          primaryBorderColor: "#808080",
          secondaryBorderColor: "#808080",
          tertiaryBorderColor: "#808080",
          mainBkg: "transparent",
          nodeBorder: "#808080",
          nodeTextColor: "#808080",
          clusterBkg: "transparent",
          clusterBorder: "#808080",
          edgeLabelBackground: "transparent",
          arrowheadColor: "#808080",
          defaultLinkColor: "#808080",
        },
        flowchart: { useMaxWidth: true },
      });
      mermaidInitialized = true;
    }
    const { svg } = await mermaid.render(
      `strategy-flow-${++nextRenderId}`,
      source,
    );
    if (version === renderVersion) diagramSvg.value = svg;
  } catch (renderError) {
    if (version !== renderVersion) return;
    diagramError.value =
      renderError instanceof Error
        ? renderError.message
        : "Mermaid no pudo renderizar el diagrama.";
  }
}
</script>

<template>
  <UCard
    class="agent-strategy-flow-preview"
    variant="subtle"
    :ui="{
      root: 'min-w-0 overflow-hidden',
      header: 'py-fib-4',
      body: 'min-w-0 p-fib-4',
    }"
  >
    <template #header>
      <div class="flow-preview-heading">
        <div>
          <div class="flow-preview-title">Flujo de la estrategia</div>
          <p class="flow-preview-description">
            Diagrama estático extraído del código de la propuesta.
          </p>
        </div>
        <UBadge color="info" variant="subtle" size="xs">
          Mermaid
        </UBadge>
      </div>
    </template>

    <UAlert
      v-if="loading"
      color="info"
      variant="subtle"
      title="Analizando la estrategia…"
      description="Se inspecciona el código sin ejecutarlo."
    />
    <UAlert
      v-else-if="error"
      color="warning"
      variant="subtle"
      title="No se pudo generar el diagrama"
      :description="error"
    />
    <template v-else-if="graph">
      <div
        v-if="diagramSvg"
        class="flow-preview-diagram"
        role="img"
        aria-label="Diagrama estático del flujo de la estrategia"
        v-html="diagramSvg"
      />
      <UAlert
        v-else-if="diagramError"
        color="warning"
        variant="subtle"
        title="No se pudo dibujar el diagrama"
        :description="diagramError"
      />
      <UAlert
        v-if="graph.status === 'partial'"
        color="warning"
        variant="subtle"
        title="Análisis parcial"
        :description="graph.warnings.join(' ')"
        class="flow-preview-warning"
      />
    </template>
  </UCard>
</template>

<style scoped>
.agent-strategy-flow-preview {
  width: min(100%, 760px);
  min-width: 0;
  margin: 0 auto var(--space-4);
}

.flow-preview-heading {
  display: flex;
  min-width: 0;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
}

.flow-preview-title {
  color: var(--color-foreground);
  font-size: var(--text-small);
  font-weight: 600;
}

.flow-preview-description {
  margin: var(--space-1) 0 0;
  color: var(--color-muted);
  font-size: var(--text-chart-legend);
  line-height: var(--text-chart-legend--line-height);
}

.flow-preview-diagram {
  min-width: 0;
  overflow: auto;
  padding: var(--space-4);
  color: #808080;
  background-color: transparent;
}

.flow-preview-diagram :deep(svg) {
  display: block;
  width: 100%;
  min-width: 420px;
  height: auto;
  margin: 0 auto;
  color: #808080;
  background: transparent !important;
}

.flow-preview-diagram :deep(svg .node rect),
.flow-preview-diagram :deep(svg .node circle),
.flow-preview-diagram :deep(svg .node ellipse),
.flow-preview-diagram :deep(svg .node polygon),
.flow-preview-diagram :deep(svg .node path) {
  fill: transparent !important;
  stroke: #808080 !important;
}

.flow-preview-diagram :deep(svg .edgePaths path:not(.marker)) {
  stroke: #808080 !important;
}

.flow-preview-diagram :deep(svg .marker) {
  fill: #808080 !important;
}

.flow-preview-diagram :deep(svg text),
.flow-preview-diagram :deep(svg .nodeLabel),
.flow-preview-diagram :deep(svg .edgeLabel),
.flow-preview-diagram :deep(svg foreignObject) {
  color: #808080 !important;
  fill: #808080 !important;
}

.flow-preview-diagram :deep(svg .edgeLabel .labelBkg) {
  fill: transparent !important;
}

.flow-preview-warning {
  margin-top: var(--space-4);
}
</style>
