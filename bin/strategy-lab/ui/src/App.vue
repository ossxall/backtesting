<script setup lang="ts">
import { computed, markRaw, onMounted, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import {
  Background,
  MiniMap,
  Panel,
  VueFlow,
  type Node,
  type VueFlowInstance,
} from '@xyflow/vue'
import type { StrategyData } from './blocks'
import StrategyNode from './components/StrategyNode.vue'
import BacktestsView from './components/BacktestsView.vue'
import { lucideIcons } from './icons'
import { buildBacktestConfig } from './services/backtestConfig'
import {
  getPendingBacktestJobId,
  resumePendingBacktest as resumeBacktestJob,
  submitBacktest,
} from './services/backtest'
import { useDatasetsStore } from './stores/datasets'
import { useStrategyStore } from './stores/strategy'

type StrategyFlowNode = Node<StrategyData, 'strategy'>

const strategyStore = useStrategyStore()
const datasetsStore = useDatasetsStore()
const {
  nodes,
  edges,
  selectedNode,
  nodeCount,
  strategyName,
  initialCapital,
} = storeToRefs(strategyStore)
const {
  datasets,
  datasetMetadata,
  isLoading: datasetsLoading,
  error: datasetError,
} = storeToRefs(datasetsStore)
const nodeTypes = { strategy: markRaw(StrategyNode) }
const flowInstance = ref<VueFlowInstance<StrategyFlowNode> | null>(null)
const activeView = ref<'strategy' | 'indicator' | 'backtests'>('strategy')
const indicatorLabOpened = ref(false)
const indicatorLabUrl = 'http://indicator.localhost'
const fitViewOptions = {
  padding: { left: '1%', right: '1%', top: '2%', bottom: '2%' },
} as const
const isStrategySettingsOpen = ref(false)
const isBacktestRunning = ref(false)
const backtestMessage = ref('')
const backtestError = ref(false)
const strategySettingsDialog = ref<HTMLDialogElement | null>(null)
const selectedNodeTitle = computed(() => {
  const node = selectedNode.value
  if (!node) return ''

  const datasetId = node.data.datasetId
  const metadata = datasetId ? datasetMetadata.value[datasetId] : undefined
  return node.data.blockId === 'dataset'
    ? (metadata?.symbol ?? datasetId ?? node.data.title)
    : node.data.title
})
const selectedNodeSubtitle = computed(() => {
  const node = selectedNode.value
  if (!node) return ''

  const datasetId = node.data.datasetId
  const metadata = datasetId ? datasetMetadata.value[datasetId] : undefined
  return metadata
    ? `${metadata.granularity} · ${metadata.source}`
    : node.data.subtitle
})
const formattedInitialCapital = computed(() =>
  initialCapital.value.toLocaleString('en-US'),
)

async function initializeDatasets() {
  await datasetsStore.loadDatasets()

  const datasetNode = strategyStore.nodes.find((node) => node.data.blockId === 'dataset')
  if (!datasetNode) return

  const currentDataset = datasetNode.data.datasetId
  const nextDataset = currentDataset && datasetsStore.datasets.includes(currentDataset)
    ? currentDataset
    : (datasetsStore.datasets[0] ?? '')

  if (nextDataset !== currentDataset) strategyStore.setDataset(datasetNode.id, nextDataset)
}

onMounted(() => {
  void initializeDatasets()
  const pendingJobId = getPendingBacktestJobId()
  if (!pendingJobId) return

  isBacktestRunning.value = true
  backtestMessage.value = `Resuming backtest ${pendingJobId.slice(0, 12)}…`
  void resumeBacktestJob()
    .then((result) => {
      if (result) {
        backtestMessage.value = `Backtest ${result.id.slice(0, 12)} completed · ${result.decisions} decisions`
      }
    })
    .catch((error) => {
      backtestError.value = true
      backtestMessage.value = error instanceof Error ? error.message : 'Unable to resume the backtest.'
    })
    .finally(() => {
      isBacktestRunning.value = false
    })
})

watch(isStrategySettingsOpen, (isOpen) => {
  const dialog = strategySettingsDialog.value
  if (!dialog) return

  if (isOpen && !dialog.open) dialog.showModal()
  if (!isOpen && dialog.open) dialog.close()
})

function closeStrategySettings() {
  isStrategySettingsOpen.value = false
}

function updateSelectedDataset(event: Event) {
  const node = selectedNode.value
  if (!node) return

  strategyStore.setDataset(node.id, (event.target as HTMLSelectElement).value)
}

function updateInitialCapital(event: Event) {
  const input = event.target as HTMLInputElement
  const rawValue = input.value.replaceAll(',', '').trim()
  const value = Number(rawValue)

  if (!rawValue || !Number.isFinite(value) || value < 0) {
    input.value = formattedInitialCapital.value
    return
  }

  strategyStore.setInitialCapital(value)
}

async function runBacktest() {
  if (isBacktestRunning.value) return
  backtestMessage.value = ''
  backtestError.value = false

  try {
    if (getPendingBacktestJobId()) {
      isBacktestRunning.value = true
      const result = await resumeBacktestJob()
      if (result) {
        backtestMessage.value = `Backtest ${result.id.slice(0, 12)} completed · ${result.decisions} decisions`
      }
      return
    }
    const config = buildBacktestConfig(strategyStore.nodes.map((node) => node.data))
    isBacktestRunning.value = true
    const result = await submitBacktest(config)
    backtestMessage.value = `Backtest ${result.id.slice(0, 12)} completed · ${result.decisions} decisions`
  } catch (error) {
    backtestError.value = true
    backtestMessage.value = error instanceof Error ? error.message : 'Unable to run the backtest.'
  } finally {
    isBacktestRunning.value = false
  }
}

function fitLoadedLayout(flow: VueFlowInstance<StrategyFlowNode>) {
  flowInstance.value = flow
  void flow.fitView(fitViewOptions)
}

function zoomIn() {
  void flowInstance.value?.zoomIn()
}

function zoomOut() {
  void flowInstance.value?.zoomOut()
}

function fitView() {
  void flowInstance.value?.fitView(fitViewOptions)
}

function openIndicatorLab() {
  indicatorLabOpened.value = true
  activeView.value = 'indicator'
}

function toggleView() {
  if (activeView.value !== 'strategy') {
    activeView.value = 'strategy'
    return
  }

  openIndicatorLab()
}
</script>

<template>
  <div class="strategy-app">
    <header class="topbar">
      <a class="brand" href="#" aria-label="Strategy Lab home">
        <span class="brand-name">OPEN <span>STRATEGY</span></span>
      </a>

      <USeparator class="topbar-divider h-6" orientation="vertical" />
      <div class="breadcrumb">
        <template v-if="activeView === 'strategy'">
          <span>Workspace</span>
          <span class="breadcrumb-slash">/</span>
          <strong>{{ strategyName }}</strong>
          <UButton
            class="strategy-settings-button"
            type="button"
            color="neutral"
            variant="ghost"
            size="xs"
            aria-label="Open strategy settings"
            aria-haspopup="dialog"
            aria-controls="strategy-settings-dialog"
            :aria-expanded="isStrategySettingsOpen"
            @click="isStrategySettingsOpen = true"
          >
            <component :is="lucideIcons.settings" :size="15" aria-hidden="true" />
          </UButton>
          <span class="draft-pill">DRAFT</span>
        </template>
        <strong v-else-if="activeView === 'indicator'">Indicator Lab</strong>
        <strong v-else>Backtests</strong>
        <UButton
          class="mobile-view-toggle"
          type="button"
          color="neutral"
          variant="ghost"
          size="xs"
          :aria-label="activeView === 'strategy' ? 'Open Indicator Lab' : 'Return to Strategy Builder'"
          :title="activeView === 'strategy' ? 'Indicator Lab' : 'Strategy builder'"
          @click="toggleView"
        >
          <component
            :is="activeView === 'strategy' ? lucideIcons.code : lucideIcons.workflow"
            :size="15"
            aria-hidden="true"
          />
        </UButton>
      </div>

      <div v-if="activeView === 'strategy'" class="topbar-actions">
        <span class="saved-state"><span class="saved-dot"></span> All changes saved</span>
        <UButton class="run-button" type="button" color="neutral" variant="solid" size="xs" :disabled="isBacktestRunning" @click="runBacktest">
          <component :is="lucideIcons.play" :size="11" aria-hidden="true" />
          {{ isBacktestRunning ? 'Running…' : 'Run backtest' }}
        </UButton>
      </div>
    </header>

    <nav class="activity-rail" aria-label="Main navigation">
      <UButton
        class="rail-button"
        :class="{ active: activeView === 'strategy' }"
        type="button"
        color="neutral"
        variant="ghost"
        size="xs"
        aria-label="Strategy builder"
        title="Strategy builder"
        :aria-current="activeView === 'strategy' ? 'page' : undefined"
        @click="activeView = 'strategy'"
      >
        <component :is="lucideIcons.workflow" :size="17" aria-hidden="true" />
      </UButton>
      <UButton
        class="rail-button"
        :class="{ active: activeView === 'backtests' }"
        type="button"
        color="neutral"
        variant="ghost"
        size="xs"
        aria-label="Backtests"
        title="Backtests"
        :aria-current="activeView === 'backtests' ? 'page' : undefined"
        @click="activeView = 'backtests'"
      >
        <component :is="lucideIcons.list" :size="17" aria-hidden="true" />
      </UButton>
      <UButton
        class="rail-button"
        :class="{ active: activeView === 'indicator' }"
        type="button"
        color="neutral"
        variant="ghost"
        size="xs"
        aria-label="Indicator Lab"
        title="Indicator Lab"
        :aria-current="activeView === 'indicator' ? 'page' : undefined"
        @click="openIndicatorLab"
      >
        <component :is="lucideIcons.code" :size="17" aria-hidden="true" />
      </UButton>
      <UButton class="rail-button" type="button" color="neutral" variant="ghost" size="xs" aria-label="Strategies">
        <component :is="lucideIcons.list" :size="17" aria-hidden="true" />
      </UButton>
      <div class="rail-spacer"></div>
      <UButton class="rail-button" type="button" color="neutral" variant="ghost" size="xs" aria-label="Settings">
        <component :is="lucideIcons.settings" :size="17" aria-hidden="true" />
      </UButton>
      <UButton class="rail-button help-button" type="button" color="neutral" variant="ghost" size="xs" aria-label="Help">
        <component :is="lucideIcons.circleHelp" :size="17" aria-hidden="true" />
      </UButton>
    </nav>

    <main v-if="activeView === 'strategy'" class="workspace">
      <div class="canvas-toolbar">
        <div class="canvas-title">
          <span class="canvas-indicator"></span>
          <span>STRATEGY CANVAS</span>
          <span class="canvas-separator">·</span>
          <span class="canvas-subtitle">{{ nodeCount }} blocks</span>
        </div>
        <div class="canvas-actions">
          <UButton type="button" class="canvas-tool" color="neutral" variant="ghost" size="xs" aria-label="Undo"><component :is="lucideIcons.undo" :size="15" aria-hidden="true" /></UButton>
          <UButton type="button" class="canvas-tool" color="neutral" variant="ghost" size="xs" aria-label="Redo"><component :is="lucideIcons.redo" :size="15" aria-hidden="true" /></UButton>
          <span class="tool-divider"></span>
          <UButton type="button" class="canvas-tool canvas-menu" color="neutral" variant="ghost" size="xs" aria-label="Canvas options"><component :is="lucideIcons.more" :size="16" aria-hidden="true" /></UButton>
        </div>
      </div>

      <div class="flow-stage">
        <VueFlow
          v-model:nodes="nodes"
          v-model:edges="edges"
          :node-types="nodeTypes"
          :min-zoom="0.25"
          :max-zoom="1.5"
          :default-viewport="{ x: 40, y: 80, zoom: 0.78 }"
          @init="fitLoadedLayout"
          :nodes-connectable="true"
          :elements-selectable="true"
          :delete-key-code="['Backspace', 'Delete']"
          class="strategy-flow"
        >
          <Background pattern-color="var(--ui-border-muted)" :gap="22" :size="1" />
          <Panel position="bottom-left" label="Canvas controls">
            <div class="flow-controls">
              <UButton class="flow-control-button" type="button" color="neutral" variant="ghost" size="xs" aria-label="Zoom in" @click="zoomIn">
                <component :is="lucideIcons.zoomIn" :size="14" aria-hidden="true" />
              </UButton>
              <UButton class="flow-control-button" type="button" color="neutral" variant="ghost" size="xs" aria-label="Zoom out" @click="zoomOut">
                <component :is="lucideIcons.zoomOut" :size="14" aria-hidden="true" />
              </UButton>
              <UButton class="flow-control-button" type="button" color="neutral" variant="ghost" size="xs" aria-label="Fit view" @click="fitView">
                <component :is="lucideIcons.maximize" :size="14" aria-hidden="true" />
              </UButton>
            </div>
          </Panel>
          <MiniMap
            position="bottom-right"
            :pannable="true"
            :zoomable="true"
            node-color="var(--ui-color-neutral-600)"
            mask-color="color-mix(in srgb, var(--app-background) 72%, transparent)"
          />
        </VueFlow>
        <div class="canvas-hint"><component :is="lucideIcons.move" class="mouse-hint" :size="13" aria-hidden="true" /> Drag to pan <span>·</span> Scroll to zoom</div>
      </div>

      <footer class="workspace-status">
        <span v-if="!backtestMessage"><span class="status-light"></span> Ready to backtest</span>
        <span v-else class="backtest-status" :class="{ 'backtest-status-error': backtestError }" role="status" aria-live="polite">{{ backtestMessage }}</span>
        <span class="status-right">Last edited just now <span class="status-divider">·</span> v1.0</span>
      </footer>
    </main>

    <BacktestsView v-else-if="activeView === 'backtests'" />

    <section
      v-if="indicatorLabOpened"
      v-show="activeView === 'indicator'"
      class="indicator-embed"
      aria-label="Indicator Lab"
    >
      <iframe
        :src="indicatorLabUrl"
        title="Indicator Lab workspace"
        loading="lazy"
      ></iframe>
    </section>

    <aside v-if="activeView === 'strategy'" class="inspector">
      <template v-if="selectedNode">
        <div class="inspector-heading">
          <div>
            <p class="eyebrow">CONFIGURATION</p>
            <h2>Block settings</h2>
          </div>
          <UButton class="subtle-icon-button" type="button" color="neutral" variant="ghost" size="xs" aria-label="More settings">
            <component :is="lucideIcons.more" :size="16" aria-hidden="true" />
          </UButton>
        </div>
        <div class="selected-block">
          <span class="selected-icon">
            <component :is="lucideIcons[selectedNode.data.icon]" :size="16" aria-hidden="true" />
          </span>
          <div><small>{{ selectedNode.data.eyebrow }}</small><strong>{{ selectedNodeTitle }}</strong></div>
        </div>
        <div class="settings-section">
          <label class="field-label" for="block-name">Block name</label>
          <input id="block-name" class="text-input" :value="selectedNodeTitle" readonly />
          <label class="field-label field-label-spaced" for="block-description">Description</label>
          <textarea id="block-description" class="text-input text-area" :value="selectedNodeSubtitle" readonly></textarea>
          <template v-if="selectedNode.data.tag === 'DATASET'">
            <label class="field-label field-label-spaced" for="dataset">Dataset</label>
            <select
              id="dataset"
              :value="selectedNode.data.datasetId ?? ''"
              class="select-input"
              :disabled="datasetsLoading || datasets.length === 0"
              @change="updateSelectedDataset"
            >
              <option v-for="dataset in datasets" :key="dataset" :value="dataset">{{ dataset }}</option>
            </select>
            <p v-if="datasetsLoading" class="dataset-message">Loading datasets…</p>
            <p v-else-if="datasetError" class="dataset-message dataset-error">{{ datasetError }}</p>
            <p v-else-if="datasets.length === 0" class="dataset-message">No datasets found.</p>
          </template>
        </div>
        <div class="inspector-note">
          <span class="note-icon"><component :is="lucideIcons.info" :size="11" aria-hidden="true" /></span>
          <p>Connect this block to another node to build your strategy workflow.</p>
        </div>
      </template>

      <div class="inspector-bottom">
        <div class="section-label">
          <span>BACKTEST OVERVIEW</span>
          <UButton type="button" color="neutral" variant="ghost" size="xs" aria-label="Backtest overview info">
            <component :is="lucideIcons.info" :size="10" aria-hidden="true" />
          </UButton>
        </div>
        <div class="overview-row"><span>Data range</span><strong>—</strong></div>
        <div class="overview-row"><span>Commission</span><strong>0.10%</strong></div>
        <div class="overview-row"><span>Slippage</span><strong>0.05%</strong></div>
      </div>
    </aside>

    <dialog
      id="strategy-settings-dialog"
      ref="strategySettingsDialog"
      class="strategy-settings-dialog"
      aria-labelledby="strategy-settings-title"
      @close="isStrategySettingsOpen = false"
      @click.self="closeStrategySettings"
    >
      <div class="strategy-settings-heading">
        <div>
          <p class="eyebrow">CONFIGURATION</p>
          <h2 id="strategy-settings-title">Strategy settings</h2>
        </div>
        <UButton
          class="subtle-icon-button"
          type="button"
          color="neutral"
          variant="ghost"
          size="xs"
          aria-label="Close strategy settings"
          @click="closeStrategySettings"
        ><component :is="lucideIcons.x" :size="15" aria-hidden="true" /></UButton>
      </div>
      <div class="strategy-summary">
        <div class="summary-icon"><component :is="lucideIcons.workflow" :size="17" aria-hidden="true" /></div>
        <div><strong>{{ strategyName }}</strong><small>Not connected to a backtest</small></div>
      </div>
      <div class="settings-section">
        <label class="field-label" for="strategy-name">Strategy name</label>
        <input id="strategy-name" v-model="strategyName" class="text-input" />

        <label class="field-label field-label-spaced" for="capital">Initial capital</label>
        <div class="input-with-suffix"><span class="currency-prefix">$</span><input id="capital" :value="formattedInitialCapital" inputmode="decimal" @change="updateInitialCapital" /><span class="currency-suffix">USD</span></div>
      </div>
    </dialog>
  </div>
</template>

<style scoped>
.strategy-app {
  --fib-8: 8px;
  --fib-13: 13px;
  --fib-21: 21px;
  --fib-34: 34px;
  --fib-55: 44px;
  --layout-rail: 55px;
  --layout-panel: 233px;
  --layout-canvas-min: 377px;
  display: grid;
  grid-template-rows: var(--fib-55) minmax(0, 1fr);
  grid-template-columns:
    var(--layout-rail)
    minmax(var(--layout-canvas-min), 1fr)
    var(--layout-panel);
  width: 100%;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  background: var(--app-background);
  color: var(--ui-text);
  font-family: "InterVariable", Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
}

.topbar {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  min-width: 0;
  padding: 0 var(--fib-13);
  border-bottom: 1px solid var(--border-subtle);
  background: var(--ui-color-neutral-950);
}

.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 140px;
  color: var(--text-primary);
  text-decoration: none;
}

.brand-name { font-family: "InterVariable", Inter, ui-sans-serif, system-ui, sans-serif; font-size: var(--text-chart-legend); font-weight: 750; letter-spacing: 1.45px; }
.brand-name span { margin-left: 4px; color: var(--text-muted); font-weight: 450; }
.breadcrumb { display: flex; align-items: center; gap: 10px; min-width: 0; padding-left: 23px; color: var(--ui-text-dimmed); font-size: var(--text-chart-legend); line-height: var(--text-chart-legend--line-height); }
.breadcrumb strong { overflow: hidden; color: var(--ui-text); font-weight: 550; text-overflow: ellipsis; white-space: nowrap; }
.mobile-view-toggle { display: none; }
.strategy-settings-button { display: grid; width: 24px; height: 24px; flex: 0 0 auto; place-items: center; padding: 0; border: 1px solid var(--ui-border-accented); border-radius: 5px; background: transparent; color: var(--ui-text-toned); cursor: pointer; }
.strategy-settings-button:hover { border-color: var(--ui-border-inverted); background: var(--surface-overlay); color: var(--ui-text-highlighted); }
.strategy-settings-button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.strategy-settings-button svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.8; }
.breadcrumb-slash { color: var(--ui-color-neutral-600); }
.draft-pill { padding: 3px 6px; border: 1px solid var(--ui-border-accented); border-radius: 4px; color: var(--text-muted); font-size: var(--text-chart-legend); font-weight: 700; letter-spacing: .65px; }
.topbar-actions { display: flex; align-items: center; gap: var(--fib-8); margin-left: auto; }
.saved-state { display: flex; align-items: center; gap: 7px; color: var(--ui-text-dimmed); font-size: var(--text-chart-legend); white-space: nowrap; }
.saved-dot, .status-light { width: 6px; height: 6px; border-radius: 50%; background: var(--accent); }
.run-button { border: 0; cursor: pointer; font-family: inherit; }
.run-button:disabled { opacity: .65; cursor: wait; }
.run-button { display: flex; align-items: center; gap: 4px; padding: 2px 6px; border-radius: 6px; background: var(--accent); color: var(--ui-text-inverted); font-size: var(--text-chart-legend); line-height: var(--text-chart-legend--line-height); font-weight: 680; }
.run-button:hover { background: var(--ui-color-neutral-50); }

.activity-rail { display: flex; flex-direction: column; align-items: center; gap: 9px; padding: 17px 0 12px; border-right: 1px solid var(--border-subtle); background: var(--ui-color-neutral-950); }
.rail-button { display: grid; width: 36px; height: 36px; place-items: center; border: 1px solid transparent; border-radius: 7px; background: transparent; color: var(--ui-text-dimmed); cursor: pointer; }
.rail-button:hover { background: var(--surface-raised); color: var(--ui-text-toned); }
.rail-button.active { border-color: var(--ui-border-accented); background: var(--surface-overlay); color: var(--ui-text-highlighted); box-shadow: inset 2px 0 var(--accent); }
.rail-button svg { width: 17px; height: 17px; }
.rail-spacer { flex: 1; }
.help-button { border: 1px solid var(--ui-border-accented); border-radius: 50%; font-size: var(--text-chart-legend); }

.inspector { display: flex; min-height: 0; flex-direction: column; background: var(--workspace-background); }
.inspector-heading { display: flex; align-items: center; justify-content: space-between; padding: 21px 17px 16px; }
.eyebrow { margin: 0 0 6px; color: var(--ui-text-dimmed); font-size: var(--text-chart-legend); font-weight: 700; letter-spacing: 1.25px; }
h1, h2 { margin: 0; color: var(--ui-text-highlighted); font-size: var(--text-small); line-height: var(--text-small--line-height); font-weight: var(--text-title--font-weight); letter-spacing: var(--text-title--letter-spacing); }
.subtle-icon-button { display: grid; width: 25px; height: 25px; min-height: 25px; place-items: center; padding: 0; border: 1px solid var(--ui-border-muted); border-radius: 5px; background: transparent; color: var(--ui-text-dimmed); cursor: pointer; }

.workspace { display: flex; min-width: 0; min-height: 0; flex-direction: column; background: var(--app-background); }
.indicator-embed { grid-row: 2; grid-column: 2 / -1; min-width: 0; min-height: 0; overflow: hidden; background: var(--app-background); }
.indicator-embed iframe { display: block; width: 100%; height: 100%; border: 0; }
.canvas-toolbar { display: flex; height: var(--fib-34); flex: 0 0 auto; align-items: center; justify-content: space-between; padding: 0 var(--fib-13); border-bottom: 1px solid var(--ui-border-muted); background: var(--workspace-background); }
.canvas-title { display: flex; align-items: center; gap: 8px; color: var(--ui-text-toned); font-size: var(--text-chart-legend); font-weight: 700; letter-spacing: .85px; }
.canvas-indicator { width: 6px; height: 6px; border: 1px solid var(--accent); border-radius: 2px; transform: rotate(45deg); }
.canvas-separator, .canvas-subtitle { color: var(--ui-text-dimmed); font-weight: 450; letter-spacing: 0; }
.canvas-actions { display: flex; align-items: center; gap: 3px; }
.canvas-tool { display: grid; width: 27px; height: 27px; min-height: 27px; place-items: center; padding: 0; border: 0; border-radius: 4px; background: transparent; color: var(--ui-text-dimmed); cursor: pointer; }
.canvas-tool:hover { background: var(--ui-border-muted); color: var(--ui-text); }
.canvas-menu { letter-spacing: 0; }
.flow-controls { display: flex; gap: 4px; padding: 3px; border: 1px solid var(--ui-border-accented); border-radius: 6px; background: var(--surface-raised); box-shadow: 0 5px 18px color-mix(in srgb, var(--app-background) 78%, transparent); }
.flow-control-button { display: grid; width: 24px; height: 24px; min-height: 24px; place-items: center; padding: 0; border: 0; border-radius: 4px; color: var(--ui-text-toned); }
.flow-control-button:hover { background: var(--ui-bg-accented); color: var(--ui-text-highlighted); }
.tool-divider { width: 1px; height: 17px; margin: 0 5px; background: var(--ui-border-accented); }
.flow-stage { position: relative; min-height: 0; flex: 1; }
.strategy-flow { background: var(--app-background); }
.canvas-hint { position: absolute; top: 2px; right: 2px; display: flex; align-items: center; gap: 7px; padding: 6px 9px; border: 1px solid var(--ui-border-muted); border-radius: 5px; background: color-mix(in srgb, var(--workspace-background) 88%, transparent); color: var(--ui-text-dimmed); font-size: var(--text-chart-legend); line-height: var(--text-chart-legend--line-height); pointer-events: none; }
.canvas-hint > span:not(.mouse-hint) { color: var(--ui-color-neutral-600); }
.mouse-hint { color: var(--ui-text-toned); }
:deep(.vue-flow__panel.bottom.left) { margin: 2px; }
.workspace-status { display: flex; height: var(--fib-21); flex: 0 0 auto; align-items: center; justify-content: space-between; padding: 0 var(--fib-13); border-top: 1px solid var(--ui-border-muted); background: var(--workspace-background); color: var(--ui-text-dimmed); font-size: var(--text-chart-legend); line-height: var(--text-chart-legend--line-height); }
.workspace-status > span:first-child { display: flex; align-items: center; gap: 7px; }
.status-light { width: 5px; height: 5px; background: var(--accent); }
.status-right { color: var(--ui-text-dimmed); }
.status-divider { margin: 0 5px; color: var(--ui-color-neutral-600); }
.backtest-status { overflow: hidden; max-width: min(65vw, 680px); color: var(--ui-text-toned); text-overflow: ellipsis; white-space: nowrap; }
.backtest-status-error { color: var(--ui-error); }

.inspector { border-left: 1px solid var(--border-subtle); }
.inspector-heading { padding: 21px 15px 18px; }
.inspector-heading .eyebrow { margin-bottom: 6px; }
.inspector-heading h2 { font-size: var(--text-small); }
.strategy-summary, .selected-block { display: flex; align-items: center; gap: 10px; margin: 0 14px 19px; padding: 12px 10px; border: 1px solid var(--ui-border-accented); border-radius: 7px; background: var(--surface-raised); }
.summary-icon, .selected-icon { display: grid; width: 31px; height: 31px; flex: 0 0 auto; place-items: center; border: 1px solid var(--ui-border-accented); border-radius: 6px; background: var(--surface-overlay); color: var(--ui-text-toned); font-size: var(--text-small); }
.selected-icon svg { width: 16px; height: 16px; }
.strategy-summary div:last-child, .selected-block div { display: flex; min-width: 0; flex-direction: column; gap: 4px; }
.strategy-summary strong, .selected-block strong { color: var(--ui-text); font-size: var(--text-chart-legend); font-weight: 580; }
.strategy-summary small, .selected-block small { color: var(--ui-text-dimmed); font-size: var(--text-chart-legend); }
.settings-section { padding: 0 14px 16px; }
.field-label { display: block; margin-bottom: 7px; color: var(--ui-text-muted); font-size: var(--text-chart-legend); font-weight: 520; }
.field-label-spaced { margin-top: 17px; }
.text-input, .select-input, .input-with-suffix { width: 100%; height: 34px; padding: 0 10px; border: 1px solid var(--ui-border-accented); border-radius: 5px; outline: 0; background: var(--surface-raised); color: var(--ui-text); font-family: inherit; font-size: var(--text-chart-legend); line-height: var(--text-chart-legend--line-height); }
.text-input:focus, .select-input:focus, .input-with-suffix:focus-within { border-color: var(--ui-border-inverted); }
.text-area { height: 66px; padding-top: 9px; resize: vertical; line-height: 1.5; }
.select-input { display: block; appearance: auto; cursor: pointer; }
.select-input:disabled { color: var(--ui-text-dimmed); cursor: wait; }
.select-input option { background: var(--surface-raised); color: var(--ui-text); }
.dataset-message { margin: 7px 0 0; color: var(--ui-text-dimmed); font-size: var(--text-chart-legend); line-height: var(--text-chart-legend--line-height); }
.dataset-error { color: var(--ui-error); }
.input-with-suffix { display: flex; align-items: center; gap: 7px; padding: 0 9px; }
.input-with-suffix input { width: 100%; border: 0; outline: 0; background: transparent; color: var(--ui-text); font: inherit; }
.currency-prefix, .currency-suffix { color: var(--ui-text-dimmed); font-size: var(--text-chart-legend); }
.currency-suffix { padding-left: 7px; border-left: 1px solid var(--ui-border-accented); }
.inspector-note { display: flex; gap: 8px; margin: 3px 14px; padding: 10px; border: 1px solid var(--ui-border-muted); border-radius: 5px; background: var(--workspace-background); }
.note-icon { display: grid; width: 14px; height: 14px; flex: 0 0 auto; place-items: center; border: 1px solid var(--ui-border-inverted); border-radius: 50%; color: var(--ui-text-toned); }
.inspector-note p { margin: 0; color: var(--ui-text-muted); font-size: var(--text-chart-legend); line-height: var(--text-chart-legend--line-height); }
.inspector-bottom { margin-top: auto; padding: 14px 0 12px; border-top: 1px solid var(--ui-border-muted); }
.inspector-bottom .section-label { padding-bottom: 9px; font-size: var(--text-chart-legend); letter-spacing: .9px; }
.inspector-bottom .section-label button { display: grid; width: 14px; height: 14px; min-height: 14px; place-items: center; padding: 0; border: 1px solid var(--ui-border-accented); border-radius: 50%; color: var(--ui-text-toned); }
.overview-row { display: flex; justify-content: space-between; padding: 7px 15px; color: var(--ui-text-dimmed); font-size: var(--text-chart-legend); }
.overview-row strong { color: var(--ui-text-toned); font-weight: 500; }

.strategy-settings-dialog { width: min(440px, calc(100vw - 32px)); max-width: unset; max-height: calc(100vh - 40px); margin: auto; padding: 0; overflow: auto; border: 1px solid var(--ui-border-accented); border-radius: 10px; background: var(--surface-raised); color: var(--ui-text); box-shadow: 0 24px 80px color-mix(in srgb, var(--app-background) 82%, transparent); }
.strategy-settings-dialog::backdrop { background: color-mix(in srgb, var(--app-background) 82%, transparent); backdrop-filter: blur(3px); }
.strategy-settings-heading { display: flex; align-items: center; justify-content: space-between; padding: 22px 20px 18px; border-bottom: 1px solid var(--ui-border-muted); }
.strategy-settings-heading .eyebrow { margin-bottom: 6px; }
.strategy-settings-heading h2 { font-size: var(--text-small); }
.strategy-settings-dialog .strategy-summary { margin: 18px 20px; }
.strategy-settings-dialog .settings-section { padding: 0 20px 22px; }

:deep(.vue-flow__minimap) { right: 2px; bottom: 2px; overflow: hidden; border: 1px solid var(--ui-border-accented); border-radius: 6px; background: var(--surface-raised); }
:deep(.vue-flow__minimap-mask) { fill: color-mix(in srgb, var(--app-background) 72%, transparent); }
:deep(.vue-flow__edge-path) { stroke: var(--ui-text-dimmed); stroke-width: 1.4; }
:deep(.vue-flow__edge.animated path) { stroke-dasharray: 4 5; animation: edge-flow 1s linear infinite; }
:deep(.vue-flow__connection-path) { stroke: var(--accent); stroke-width: 1.5; }

@keyframes edge-flow { to { stroke-dashoffset: -9; } }

@media (max-width: 1180px) {
  .strategy-app {
    grid-template-columns:
      var(--layout-rail)
      minmax(var(--layout-canvas-min), 1fr)
      var(--layout-panel);
  }
  .brand { width: var(--layout-panel); }
  .saved-state { display: none; }
}

@media (max-width: 920px) {
  .strategy-app {
    grid-template-columns:
      var(--layout-rail)
      minmax(var(--layout-canvas-min), 1fr);
  }
  .inspector { display: none; }
  .topbar-actions { gap: 9px; }
}

@media (max-width: 650px) {
  .strategy-app { grid-template-columns: minmax(0, 1fr); grid-template-rows: var(--fib-55) minmax(0, 1fr); }
  .activity-rail, .topbar-divider, .breadcrumb > span { display: none; }
  .topbar { padding: 0 12px; }
  .brand { width: auto; }
  .breadcrumb { flex: 1; gap: 7px; padding-left: 10px; }
  .mobile-view-toggle { display: grid; width: 26px; height: 26px; flex: 0 0 auto; place-items: center; padding: 0; }
  .topbar-actions { gap: 0; }
  .indicator-embed { grid-column: 1; }
  .canvas-hint, :deep(.vue-flow__minimap) { display: none; }
}
</style>
