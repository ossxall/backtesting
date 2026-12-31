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
import {
  createStrategy,
  getStrategy,
  listStrategies,
  StrategyApiError,
  updateStrategy,
  type PersistedStrategy,
  type StrategySummary,
} from './services/strategies'
import {
  hasStrategyChanges,
  restoredStrategySaveState,
  strategySaveStatusText,
  type StrategySaveState,
} from './services/strategyPersistenceState'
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
  persistedId,
  persistedRevision,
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
const saveState = ref<StrategySaveState>('loading')
const saveError = ref('')
const savedStrategies = ref<StrategySummary[]>([])
const strategiesLoading = ref(false)
const strategiesError = ref('')
const persistenceReady = ref(false)
const isStrategyLibraryOpen = ref(false)
const isNamePromptOpen = ref(false)
const isCreatingStrategy = ref(false)
const pendingStrategyName = ref('')
const strategyLibraryDialog = ref<HTMLDialogElement | null>(null)
const namePromptDialog = ref<HTMLDialogElement | null>(null)
const strategySettingsDialog = ref<HTMLDialogElement | null>(null)
const strategyDocumentSignature = computed(() => stableJson(strategyStore.toDocument()))
const saveStatusText = computed(() =>
  strategySaveStatusText(saveState.value, persistedId.value !== null),
)
const canRetrySave = computed(
  () => saveState.value === 'error' && !saveError.value.toLowerCase().includes('changed elsewhere'),
)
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

  if (datasetsStore.datasets.length === 0) return

  const datasetNode = strategyStore.nodes.find((node) => node.data.blockId === 'dataset')
  if (!datasetNode) return

  const currentDataset = datasetNode.data.datasetId
  const nextDataset = currentDataset && datasetsStore.datasets.includes(currentDataset)
    ? currentDataset
    : (datasetsStore.datasets[0] ?? '')

  if (nextDataset !== currentDataset) strategyStore.setDataset(datasetNode.id, nextDataset)
}

let lastObservedDocument = ''
let lastObservedName = ''
let lastSavedDocument = ''
let lastSavedName = ''
let saveTimer: number | undefined
let saveInProgress: Promise<void> | null = null
let saveAgainAfterCurrent = false

function documentSnapshot(): string {
  return strategyDocumentSignature.value
}

function hasUnsavedChanges(): boolean {
  return hasStrategyChanges(
    documentSnapshot(),
    lastSavedDocument,
    strategyName.value,
    lastSavedName,
  )
}

function openNamePrompt() {
  pendingStrategyName.value =
    strategyName.value !== 'Untitled strategy' ? strategyName.value : ''
  isNamePromptOpen.value = true
}

function scheduleStrategySave(delay = 600) {
  if (saveTimer !== undefined) window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => {
    saveTimer = undefined
    void persistStrategyChanges()
  }, delay)
}

function updateSavedStrategySummary(strategy: StrategySummary) {
  savedStrategies.value = [
    strategy,
    ...savedStrategies.value.filter((saved) => saved.id !== strategy.id),
  ].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
}

async function persistStrategyChanges() {
  if (!persistenceReady.value) return
  if (!persistedId.value) {
    if (!isCreatingStrategy.value) openNamePrompt()
    return
  }
  if (saveInProgress) {
    saveAgainAfterCurrent = true
    return
  }

  const strategyId = persistedId.value
  const revision = persistedRevision.value
  if (revision === null) {
    saveError.value = 'The saved strategy revision is unavailable. Reopen the strategy before saving.'
    saveState.value = 'error'
    return
  }
  const documentJson = documentSnapshot()
  const document = JSON.parse(documentJson) as ReturnType<typeof strategyStore.toDocument>
  const name = strategyName.value.trim()
  if (!name) {
    saveError.value = 'Strategy names cannot be empty.'
    saveState.value = 'error'
    return
  }

  const update: {
    expectedRevision: number
    name?: string
    document?: ReturnType<typeof strategyStore.toDocument>
  } = { expectedRevision: revision }
  if (documentJson !== lastSavedDocument) update.document = document
  if (name !== lastSavedName) update.name = name
  if (!update.document && !update.name) {
    saveState.value = 'saved'
    saveError.value = ''
    return
  }

  saveState.value = 'saving'
  saveError.value = ''
  saveInProgress = (async () => {
    const updated = await updateStrategy(strategyId, update)
    strategyStore.setPersistedIdentity(updated.id, updated.revision)
    if (strategyName.value.trim() === name) strategyName.value = updated.name
    lastSavedDocument = stableJson(updated.document)
    lastSavedName = updated.name
    updateSavedStrategySummary(updated)
    const changedDuringSave =
      documentSnapshot() !== lastSavedDocument || strategyName.value.trim() !== lastSavedName
    saveState.value = changedDuringSave ? 'unsaved' : 'saved'
    if (changedDuringSave) saveAgainAfterCurrent = true
  })()

  try {
    await saveInProgress
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to save this strategy.'
    saveError.value =
      error instanceof StrategyApiError && error.status === 409
        ? `${message} Open the saved version to resolve the conflict.`
        : message
    saveState.value = 'error'
    saveAgainAfterCurrent = false
  } finally {
    saveInProgress = null
    if (saveAgainAfterCurrent && saveState.value !== 'error') {
      saveAgainAfterCurrent = false
      scheduleStrategySave(0)
    }
  }
}

async function createDraftStrategy() {
  const name = pendingStrategyName.value.trim()
  if (!name) {
    saveError.value = 'Enter a name for this strategy.'
    return
  }
  if (isCreatingStrategy.value) return

  isCreatingStrategy.value = true
  saveState.value = 'saving'
  saveError.value = ''
  const documentJson = documentSnapshot()
  const document = JSON.parse(documentJson) as ReturnType<typeof strategyStore.toDocument>
  try {
    const created = await createStrategy(name, document)
    strategyName.value = created.name
    strategyStore.setPersistedIdentity(created.id, created.revision)
    localStorage.setItem('strategy-lab:last-strategy-id', created.id)
    lastSavedDocument = stableJson(created.document)
    lastSavedName = created.name
    updateSavedStrategySummary(created)
    lastObservedDocument = documentSnapshot()
    lastObservedName = strategyName.value
    saveState.value =
      documentSnapshot() === lastSavedDocument && strategyName.value.trim() === lastSavedName
        ? 'saved'
        : 'unsaved'
    isNamePromptOpen.value = false
    pendingStrategyName.value = ''
    if (saveState.value === 'unsaved') scheduleStrategySave(0)
  } catch (error) {
    saveError.value = error instanceof Error ? error.message : 'Unable to save this strategy.'
    saveState.value = 'error'
  } finally {
    isCreatingStrategy.value = false
  }
}

function cancelNamePrompt() {
  isNamePromptOpen.value = false
  if (saveState.value !== 'error') saveState.value = 'unsaved'
}

function retryStrategySave() {
  if (!persistedId.value) {
    openNamePrompt()
    return
  }
  scheduleStrategySave(0)
}

async function refreshSavedStrategies() {
  strategiesLoading.value = true
  strategiesError.value = ''
  try {
    savedStrategies.value = await listStrategies()
  } catch (error) {
    strategiesError.value =
      error instanceof Error ? error.message : 'Unable to load saved strategies.'
  } finally {
    strategiesLoading.value = false
  }
}

async function openStrategyLibrary() {
  isStrategyLibraryOpen.value = true
  void refreshSavedStrategies()
}

async function openSavedStrategy(id: string) {
  if (saveInProgress) {
    strategiesError.value = 'Wait for the current save to finish before opening another strategy.'
    return
  }
  if (hasUnsavedChanges() && !window.confirm('Discard unsaved strategy changes and open another strategy?')) {
    return
  }
  if (saveTimer !== undefined) {
    window.clearTimeout(saveTimer)
    saveTimer = undefined
  }

  strategiesLoading.value = true
  strategiesError.value = ''
  try {
    const strategy = await getStrategy(id)
    restorePersistedStrategy(strategy)
    isStrategyLibraryOpen.value = false
  } catch (error) {
    strategiesError.value = error instanceof Error ? error.message : 'Unable to open this strategy.'
  } finally {
    strategiesLoading.value = false
  }
}

function restorePersistedStrategy(strategy: PersistedStrategy) {
  strategyStore.restoreStrategy(strategy)
  localStorage.setItem('strategy-lab:last-strategy-id', strategy.id)
  lastSavedDocument = stableJson(strategy.document)
  lastSavedName = strategy.name
  lastObservedDocument = lastSavedDocument
  lastObservedName = strategy.name
  saveError.value = ''
  saveState.value = 'saved'
}

async function initializeStrategyPersistence() {
  let restored = false
  try {
    savedStrategies.value = await listStrategies()
    const previousId = localStorage.getItem('strategy-lab:last-strategy-id')
    if (previousId) {
      try {
        restorePersistedStrategy(await getStrategy(previousId))
        restored = true
      } catch (error) {
        if (error instanceof StrategyApiError && error.status === 404) {
          localStorage.removeItem('strategy-lab:last-strategy-id')
        } else {
          strategiesError.value =
            error instanceof Error ? error.message : 'Unable to restore the previous strategy.'
        }
      }
    }
  } catch (error) {
    strategiesError.value =
      error instanceof Error ? error.message : 'Unable to connect to the strategy service.'
  }

  await initializeDatasets()
  lastObservedDocument = documentSnapshot()
  lastObservedName = strategyName.value
  if (restored) {
    saveState.value = restoredStrategySaveState(
      documentSnapshot(),
      lastSavedDocument,
      strategyName.value,
      lastSavedName,
    )
  } else {
    // Defaults (including the initial dataset selection) are the draft baseline,
    // not user edits that should trigger a first-save prompt.
    lastSavedDocument = documentSnapshot()
    lastSavedName = strategyName.value.trim()
    saveState.value = 'draft'
  }
  persistenceReady.value = true
  if (restored && saveState.value === 'unsaved') scheduleStrategySave()
}

watch([strategyDocumentSignature, strategyName], ([document, name]) => {
  if (!persistenceReady.value) return
  if (document === lastObservedDocument && name === lastObservedName) return
  lastObservedDocument = document
  lastObservedName = name
  if (isCreatingStrategy.value) return

  saveState.value = 'unsaved'
  saveError.value = ''
  if (!persistedId.value) {
    openNamePrompt()
    return
  }
  scheduleStrategySave()
})

onMounted(() => {
  void initializeStrategyPersistence()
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

watch(isStrategyLibraryOpen, (isOpen) => {
  const dialog = strategyLibraryDialog.value
  if (!dialog) return

  if (isOpen && !dialog.open) dialog.showModal()
  if (!isOpen && dialog.open) dialog.close()
})

watch(isNamePromptOpen, (isOpen) => {
  const dialog = namePromptDialog.value
  if (!dialog) return

  if (isOpen && !dialog.open) dialog.showModal()
  if (!isOpen && dialog.open) dialog.close()
})

watch(strategyLibraryDialog, (dialog) => {
  if (dialog && isStrategyLibraryOpen.value && !dialog.open) dialog.showModal()
})

watch(namePromptDialog, (dialog) => {
  if (dialog && isNamePromptOpen.value && !dialog.open) dialog.showModal()
})

function closeStrategyLibrary() {
  isStrategyLibraryOpen.value = false
}

function closeNamePrompt() {
  if (!isCreatingStrategy.value && isNamePromptOpen.value) cancelNamePrompt()
}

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
    if (saveState.value === 'unsaved') await persistStrategyChanges()
    while (saveState.value === 'saving' || saveState.value === 'unsaved') {
      if (saveInProgress) {
        await saveInProgress
        continue
      }
      if (saveState.value === 'unsaved' && persistedId.value && persistedRevision.value !== null) {
        await persistStrategyChanges()
        continue
      }
      break
    }
    if (!persistedId.value || persistedRevision.value === null || saveState.value !== 'saved') {
      throw new Error('Save the current strategy before running a backtest.')
    }
    const config = buildBacktestConfig(
      strategyStore.nodes.map((node) => node.data),
      { id: persistedId.value, version: String(persistedRevision.value) },
    )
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

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(',')}]`
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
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
            :is="activeView === 'strategy' ? lucideIcons.chart : lucideIcons.workflow"
            :size="15"
            aria-hidden="true"
          />
        </UButton>
      </div>

      <div v-if="activeView === 'strategy'" class="topbar-actions">
        <span class="saved-state" :class="`save-state-${saveState}`" role="status" aria-live="polite">
          <span class="saved-dot"></span>{{ saveStatusText }}
        </span>
        <span v-if="saveState === 'error'" class="save-error-detail" role="alert" :title="saveError">
          {{ saveError }}
        </span>
        <UButton
          v-if="saveState === 'unsaved' && !persistedId"
          class="save-name-button"
          type="button"
          color="neutral"
          variant="ghost"
          size="xs"
          @click="openNamePrompt"
        >Save as…</UButton>
        <UButton
          v-if="saveState === 'error' && canRetrySave"
          class="save-name-button"
          type="button"
          color="neutral"
          variant="ghost"
          size="xs"
          @click="retryStrategySave"
        >Retry</UButton>
        <UButton
          class="library-button"
          type="button"
          color="neutral"
          variant="ghost"
          size="xs"
          aria-label="Open saved strategies"
          title="Open saved strategies"
          @click="openStrategyLibrary"
        >
          <component :is="lucideIcons.list" :size="14" aria-hidden="true" />
          <span>Open</span>
        </UButton>
        <UButton class="run-button" type="button" color="neutral" variant="solid" size="xs" :disabled="isBacktestRunning" @click="runBacktest">
          <component :is="lucideIcons.play" :size="11" aria-hidden="true" />
          {{ isBacktestRunning ? 'Running…' : 'Run backtest' }}
        </UButton>
      </div>
    </header>

    <div v-if="!persistenceReady" class="workspace-loading" role="status">
      Loading Strategy Lab…
    </div>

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
        <component :is="lucideIcons.chart" :size="17" aria-hidden="true" />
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

    <dialog
      id="strategy-library-dialog"
      ref="strategyLibraryDialog"
      class="strategy-modal"
      aria-labelledby="strategy-library-title"
      @close="isStrategyLibraryOpen = false"
      @click.self="closeStrategyLibrary"
    >
      <div class="strategy-modal-heading">
        <div>
          <p class="eyebrow">WORKSPACE</p>
          <h2 id="strategy-library-title">Saved strategies</h2>
        </div>
        <UButton
          class="subtle-icon-button"
          type="button"
          color="neutral"
          variant="ghost"
          size="xs"
          aria-label="Close saved strategies"
          @click="closeStrategyLibrary"
        ><component :is="lucideIcons.x" :size="15" aria-hidden="true" /></UButton>
      </div>
      <div class="strategy-library-content">
        <p v-if="strategiesError" class="modal-error" role="alert">{{ strategiesError }}</p>
        <p v-if="strategiesLoading" class="modal-empty" role="status">Loading strategies…</p>
        <p
          v-else-if="savedStrategies.length === 0 && !strategiesError"
          class="modal-empty"
        >No saved strategies yet.</p>
        <button
          v-for="strategy in savedStrategies"
          :key="strategy.id"
          class="saved-strategy-item"
          type="button"
          :disabled="strategiesLoading"
          @click="openSavedStrategy(strategy.id)"
        >
          <span class="saved-strategy-copy">
            <strong>{{ strategy.name }}</strong>
            <small>Updated {{ new Date(strategy.updatedAt).toLocaleString() }}</small>
          </span>
          <span class="saved-strategy-revision">r{{ strategy.revision }}</span>
        </button>
        <UButton
          class="refresh-strategies-button"
          type="button"
          color="neutral"
          variant="ghost"
          size="xs"
          :disabled="strategiesLoading"
          @click="refreshSavedStrategies"
        >Refresh list</UButton>
      </div>
    </dialog>

    <dialog
      id="strategy-name-dialog"
      ref="namePromptDialog"
      class="strategy-modal strategy-name-modal"
      aria-labelledby="strategy-name-title"
      @close="closeNamePrompt"
    >
      <form class="strategy-name-form" @submit.prevent="createDraftStrategy">
        <div class="strategy-modal-heading">
          <div>
            <p class="eyebrow">SAVE STRATEGY</p>
            <h2 id="strategy-name-title">Name your strategy</h2>
          </div>
          <UButton
            class="subtle-icon-button"
            type="button"
            color="neutral"
            variant="ghost"
            size="xs"
            aria-label="Close name prompt"
            :disabled="isCreatingStrategy"
            @click="cancelNamePrompt"
          ><component :is="lucideIcons.x" :size="15" aria-hidden="true" /></UButton>
        </div>
        <div class="strategy-library-content">
          <label class="field-label" for="first-strategy-name">Strategy name</label>
          <input
            id="first-strategy-name"
            v-model="pendingStrategyName"
            class="text-input"
            maxlength="120"
            autocomplete="off"
            autofocus
            required
          />
          <p v-if="saveError" class="modal-error" role="alert">{{ saveError }}</p>
          <div class="strategy-modal-actions">
            <UButton
              type="button"
              color="neutral"
              variant="ghost"
              size="xs"
              :disabled="isCreatingStrategy"
              @click="cancelNamePrompt"
            >Not now</UButton>
            <UButton
              type="submit"
              color="neutral"
              variant="solid"
              size="xs"
              :disabled="isCreatingStrategy || !pendingStrategyName.trim()"
            >{{ isCreatingStrategy ? 'Saving…' : 'Save strategy' }}</UButton>
          </div>
        </div>
      </form>
    </dialog>
  </div>
</template>

<style scoped>
.strategy-app {
  position: relative;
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

.workspace-loading { position: absolute; z-index: 20; inset: 0; display: grid; place-items: center; background: color-mix(in srgb, var(--app-background) 86%, transparent); color: var(--ui-text-toned); font-size: var(--text-small); }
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
.topbar-actions { display: flex; align-items: center; gap: var(--fib-8); margin-left: auto; }
.saved-state { display: flex; align-items: center; gap: 7px; color: var(--ui-text-dimmed); font-size: var(--text-chart-legend); white-space: nowrap; }
.saved-dot, .status-light { width: 6px; height: 6px; border-radius: 50%; background: var(--accent); }
.save-state-saving .saved-dot { background: var(--ui-color-warning-500); }
.save-state-unsaved .saved-dot, .save-state-error .saved-dot { background: var(--ui-error); }
.save-error-detail { overflow: hidden; max-width: 190px; color: var(--ui-error); font-size: var(--text-chart-legend); text-overflow: ellipsis; white-space: nowrap; }
.save-name-button, .library-button { min-height: 27px; padding: 3px 6px; color: var(--ui-text-toned); font-size: var(--text-chart-legend); }
.library-button { display: flex; align-items: center; gap: 4px; }
.save-name-button:hover, .library-button:hover { background: var(--surface-raised); color: var(--ui-text-highlighted); }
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
.strategy-modal { width: min(460px, calc(100vw - 32px)); max-width: unset; max-height: min(620px, calc(100vh - 40px)); margin: auto; padding: 0; overflow: auto; border: 1px solid var(--ui-border-accented); border-radius: 10px; background: var(--surface-raised); color: var(--ui-text); box-shadow: 0 24px 80px color-mix(in srgb, var(--app-background) 82%, transparent); }
.strategy-modal::backdrop { background: color-mix(in srgb, var(--app-background) 82%, transparent); backdrop-filter: blur(3px); }
.strategy-modal-heading { display: flex; align-items: center; justify-content: space-between; padding: 20px 20px 16px; border-bottom: 1px solid var(--ui-border-muted); }
.strategy-modal-heading h2 { font-size: var(--text-small); }
.strategy-library-content { padding: 16px 20px 20px; }
.modal-empty, .modal-error { margin: 0 0 12px; color: var(--ui-text-dimmed); font-size: var(--text-chart-legend); }
.modal-error { color: var(--ui-error); }
.saved-strategy-item { display: flex; width: 100%; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 7px; padding: 11px 12px; border: 1px solid var(--ui-border-muted); border-radius: 6px; background: var(--workspace-background); color: var(--ui-text); text-align: left; cursor: pointer; }
.saved-strategy-item:hover:not(:disabled) { border-color: var(--ui-border-inverted); background: var(--surface-overlay); }
.saved-strategy-item:disabled { opacity: .6; cursor: wait; }
.saved-strategy-copy { display: flex; min-width: 0; flex-direction: column; gap: 4px; }
.saved-strategy-copy strong { overflow: hidden; color: var(--ui-text-highlighted); font-size: var(--text-chart-legend); font-weight: 580; text-overflow: ellipsis; white-space: nowrap; }
.saved-strategy-copy small, .saved-strategy-revision { color: var(--ui-text-dimmed); font-size: var(--text-chart-legend); }
.refresh-strategies-button { margin-top: 6px; color: var(--ui-text-toned); }
.strategy-name-form { padding: 0; }
.strategy-name-form .field-label { margin-bottom: 7px; }
.strategy-name-form .text-input { margin-bottom: 12px; }
.strategy-modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; }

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
  .library-button span { display: none; }
  .indicator-embed { grid-column: 1; }
  .canvas-hint, :deep(.vue-flow__minimap) { display: none; }
}
</style>
