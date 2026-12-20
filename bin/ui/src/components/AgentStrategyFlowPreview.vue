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
      header: 'py-2.5',
      body: 'min-w-0 p-2.5',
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
  margin: 0 auto 12px;
}

.flow-preview-heading {
  display: flex;
  min-width: 0;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.flow-preview-title {
  color: var(--color-foreground);
  font-size: var(--text-small);
  font-weight: 600;
}

.flow-preview-description {
  margin: 2px 0 0;
  color: var(--color-muted);
  font-size: var(--text-chart-legend);
  line-height: var(--text-chart-legend--line-height);
}

.flow-preview-diagram {
  min-width: 0;
  overflow: auto;
  padding: 8px;
  color: var(--color-foreground);
}

.flow-preview-diagram :deep(svg) {
  display: block;
  width: 100%;
  min-width: 420px;
  height: auto;
  margin: 0 auto;
}

.flow-preview-warning {
  margin-top: 8px;
}
</style>
