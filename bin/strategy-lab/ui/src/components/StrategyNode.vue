<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { Handle, Position, type Node, type NodeProps } from '@xyflow/vue'
import {
  timeframeOptions,
  type StrategyData,
} from '../blocks'
import { lucideIcons } from '../icons'
import { getPublishedIndicators, type PublishedIndicator } from '../services/indicators'
import { useDatasetsStore } from '../stores/datasets'
import { useStrategyStore } from '../stores/strategy'

type StrategyNode = Node<StrategyData, 'strategy'>

const props = defineProps<NodeProps<StrategyNode>>()
const strategyStore = useStrategyStore()
const datasetsStore = useDatasetsStore()
const isIndicatorCatalogOpen = ref(false)
const isStrategyEditorOpen = ref(false)
const isCatalogLoading = ref(false)
const catalogError = ref('')
const catalogSearch = ref('')
const selectedCatalogIndicatorId = ref('')
const targetTimeframe = ref('')
const indicatorCatalog = ref<PublishedIndicator[]>([])
const indicators = computed(() => props.data.indicators ?? [])
const timeframes = computed({
  get: () => props.data.timeframes ?? [],
  set: (selectedTimeframes: string[]) => {
    const currentTimeframes = props.data.timeframes ?? []
    currentTimeframes
      .filter((timeframe) => !selectedTimeframes.includes(timeframe))
      .forEach((timeframe) => strategyStore.removeTimeframe(props.id, timeframe))
    selectedTimeframes
      .filter((timeframe) => !currentTimeframes.includes(timeframe))
      .forEach((timeframe) => strategyStore.addTimeframe(props.id, timeframe))
  },
})
const selectedTimeframes = computed(() => {
  const timeframeNode = strategyStore.nodes.find((node) => node.data.blockId === 'timeframe')
  return timeframeNode?.data.timeframes ?? []
})
const indicatorGroups = computed(() =>
  selectedTimeframes.value.map((timeframe) => ({
    timeframe,
    indicators: indicators.value.filter((indicator) => indicator.timeframe === timeframe),
  })),
)
const activeIndicatorCount = computed(() =>
  indicatorGroups.value.reduce((count, group) => count + group.indicators.length, 0),
)
const filteredCatalog = computed(() => {
  const query = catalogSearch.value.trim().toLocaleLowerCase()
  if (!query) return indicatorCatalog.value

  return indicatorCatalog.value.filter((indicator) =>
    `${indicator.name} ${indicator.description}`.toLocaleLowerCase().includes(query),
  )
})
const datasetMetadata = computed(() => {
  const datasetId = props.data.datasetId
  return datasetId ? datasetsStore.datasetMetadata[datasetId] : undefined
})
const strategyCode = computed(() => props.data.code ?? '')
const strategyCodeLineCount = computed(() =>
  strategyCode.value ? strategyCode.value.split(/\r\n|\r|\n/).length : 0,
)
let strategyModalPanel: HTMLElement | null = null
let strategyModalDragStart: {
  x: number
  y: number
  offsetX: number
  offsetY: number
  left: number
  top: number
  right: number
  bottom: number
} | null = null
let strategyModalOffset = { x: 0, y: 0 }
let strategyModalDragFrame: number | null = null
let strategyModalPendingPoint: { x: number; y: number } | null = null
let strategyModalPointerId: number | null = null
const nodeTitle = computed(() =>
  props.data.blockId === 'dataset'
    ? (datasetMetadata.value?.symbol ?? props.data.datasetId ?? props.data.title)
    : props.data.title,
)
const nodeSubtitle = computed(() =>
  datasetMetadata.value
    ? `${datasetMetadata.value.granularity} · ${datasetMetadata.value.source}`
    : props.data.subtitle,
)

function openIndicatorCatalog(timeframe: string) {
  targetTimeframe.value = timeframe
  selectedCatalogIndicatorId.value = ''
  catalogSearch.value = ''
  catalogError.value = ''
  isIndicatorCatalogOpen.value = true
  void loadIndicatorCatalog()
}

async function loadIndicatorCatalog() {
  if (isCatalogLoading.value) return

  isCatalogLoading.value = true
  catalogError.value = ''
  try {
    indicatorCatalog.value = await getPublishedIndicators()
  } catch (error) {
    catalogError.value = error instanceof Error
      ? error.message
      : 'Unable to load the published indicator catalog.'
  } finally {
    isCatalogLoading.value = false
  }
}

function addSelectedIndicator() {
  const selectedIndicator = indicatorCatalog.value.find(
    (indicator) => indicator.id === selectedCatalogIndicatorId.value,
  )
  if (!selectedIndicator) return

  if (
    strategyStore.addIndicator(
      props.id,
      selectedCatalogIndicatorId.value,
      selectedIndicator,
      targetTimeframe.value,
    )
  ) {
    isIndicatorCatalogOpen.value = false
    selectedCatalogIndicatorId.value = ''
  }
}

function removeIndicator(indicatorId: string) {
  strategyStore.removeIndicator(props.id, indicatorId)
}

function removeTimeframe(timeframe: string) {
  strategyStore.removeTimeframe(props.id, timeframe)
}

function updateStrategyCode(event: Event) {
  const target = event.target
  if (!(target instanceof HTMLTextAreaElement)) return
  strategyStore.setStrategyCode(props.id, target.value)
}

function handleStrategyCodeKeydown(event: KeyboardEvent) {
  if (event.key !== 'Tab') return
  const target = event.target
  if (!(target instanceof HTMLTextAreaElement)) return

  event.preventDefault()
  const indent = '  '
  const start = target.selectionStart
  const end = target.selectionEnd
  strategyStore.setStrategyCode(
    props.id,
    `${target.value.slice(0, start)}${indent}${target.value.slice(end)}`,
  )
  requestAnimationFrame(() => {
    target.setSelectionRange(start + indent.length, start + indent.length)
  })
}

function startStrategyModalDrag(event: PointerEvent) {
  if (event.button !== 0 || !event.isPrimary) return
  if (!(event.target instanceof Element)) return
  const header = event.target.closest('[data-slot="header"]')
  const panel = event.target.closest<HTMLElement>('.strategy-code-modal')
  if (!header || !panel || !panel.contains(header)) return
  if (event.target.closest('button, a, input, textarea, select, [role="button"]')) return

  event.preventDefault()
  strategyModalPanel = panel
  strategyModalPointerId = event.pointerId
  const rect = panel.getBoundingClientRect()
  strategyModalDragStart = {
    x: event.clientX,
    y: event.clientY,
    offsetX: strategyModalOffset.x,
    offsetY: strategyModalOffset.y,
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
  }
  panel.classList.add('is-dragging')
  window.addEventListener('pointermove', moveStrategyModal, true)
  window.addEventListener('pointerup', stopStrategyModalDrag, true)
  window.addEventListener('pointercancel', stopStrategyModalDrag, true)
}

function moveStrategyModal(event: PointerEvent) {
  if (
    !strategyModalDragStart
    || !strategyModalPanel
    || event.pointerId !== strategyModalPointerId
  ) return

  strategyModalPendingPoint = { x: event.clientX, y: event.clientY }
  if (strategyModalDragFrame !== null) return

  strategyModalDragFrame = requestAnimationFrame(() => {
    strategyModalDragFrame = null
    const point = strategyModalPendingPoint
    strategyModalPendingPoint = null
    if (point) applyStrategyModalPosition(point.x, point.y)
  })
}

function applyStrategyModalPosition(clientX: number, clientY: number) {
  if (!strategyModalDragStart || !strategyModalPanel) return

  const deltaX = clientX - strategyModalDragStart.x
  const deltaY = clientY - strategyModalDragStart.y
  const boundedDeltaX = Math.min(
    window.innerWidth - 12 - strategyModalDragStart.right,
    Math.max(12 - strategyModalDragStart.left, deltaX),
  )
  const boundedDeltaY = Math.min(
    window.innerHeight - 12 - strategyModalDragStart.bottom,
    Math.max(12 - strategyModalDragStart.top, deltaY),
  )

  strategyModalOffset = {
    x: strategyModalDragStart.offsetX + boundedDeltaX,
    y: strategyModalDragStart.offsetY + boundedDeltaY,
  }
  strategyModalPanel.style.translate =
    `calc(-50% + ${strategyModalOffset.x}px) calc(-50% + ${strategyModalOffset.y}px)`
}

function stopStrategyModalDrag(event?: PointerEvent) {
  if (event && event.pointerId !== strategyModalPointerId) return
  if (strategyModalDragFrame !== null) {
    cancelAnimationFrame(strategyModalDragFrame)
    strategyModalDragFrame = null
  }
  if (strategyModalPendingPoint) {
    applyStrategyModalPosition(strategyModalPendingPoint.x, strategyModalPendingPoint.y)
  }
  if (event) applyStrategyModalPosition(event.clientX, event.clientY)
  strategyModalPendingPoint = null
  strategyModalDragStart = null
  strategyModalPointerId = null
  strategyModalPanel?.classList.remove('is-dragging')
  window.removeEventListener('pointermove', moveStrategyModal, true)
  window.removeEventListener('pointerup', stopStrategyModalDrag, true)
  window.removeEventListener('pointercancel', stopStrategyModalDrag, true)
}

function detachStrategyModalDrag() {
  stopStrategyModalDrag()
  window.removeEventListener('pointerdown', startStrategyModalDrag, true)
  if (strategyModalPanel) strategyModalPanel.style.translate = ''
  strategyModalPanel = null
  strategyModalOffset = { x: 0, y: 0 }
}

watch(isStrategyEditorOpen, (isOpen) => {
  if (!isOpen) {
    detachStrategyModalDrag()
    return
  }

  window.addEventListener('pointerdown', startStrategyModalDrag, true)
}, { flush: 'sync' })

onBeforeUnmount(detachStrategyModalDrag)

</script>

<template>
  <div
    class="strategy-node"
    :class="{
      'is-selected': selected,
      'strategy-node--indicators': data.blockId === 'indicators',
      'strategy-node--code': data.blockId === 'strategy',
    }"
  >
      <Handle v-if="data.acceptsInput" type="target" :position="Position.Left" />
      <div class="node-topline">
        <span class="node-type">{{ data.eyebrow }}</span>
        <span class="node-number">{{ data.value }}</span>
      </div>
      <div class="node-main">
        <span class="node-icon">
          <component :is="lucideIcons[data.icon]" :size="18" aria-hidden="true" />
        </span>
        <div class="node-copy">
          <strong>{{ nodeTitle }}</strong>
          <small>{{ nodeSubtitle }}</small>
        </div>
      </div>
      <div
        v-if="data.blockId === 'indicators'"
        class="indicator-container nodrag nopan"
        @wheel.stop
      >
        <div class="timeframe-heading">
          <span>Active indicators</span>
          <span class="timeframe-count">{{ activeIndicatorCount }}</span>
        </div>
        <div v-if="indicatorGroups.length" class="indicator-timeframe-list">
          <section
            v-for="group in indicatorGroups"
            :key="group.timeframe"
            class="indicator-timeframe-group"
          >
            <div class="indicator-timeframe-heading">
              <span class="indicator-timeframe-label">{{ group.timeframe }}</span>
              <span class="indicator-timeframe-count">
                {{ group.indicators.length }} {{ group.indicators.length === 1 ? 'indicator' : 'indicators' }}
              </span>
            </div>
            <div v-if="group.indicators.length" class="indicator-list">
              <div v-for="indicator in group.indicators" :key="indicator.id" class="indicator-row">
                <span class="indicator-row-icon"><component :is="lucideIcons.activity" :size="13" aria-hidden="true" /></span>
                <span class="indicator-row-copy">
                  <strong>{{ indicator.title }}</strong>
                  <small>{{ indicator.tag }}</small>
                </span>
                <UButton
                  class="indicator-remove nodrag nopan"
                  type="button"
                  color="neutral"
                  variant="ghost"
                  size="xs"
                  :aria-label="`Remove ${indicator.title} from ${group.timeframe}`"
                  @pointerdown.stop
                  @click.stop="removeIndicator(indicator.id)"
                ><component :is="lucideIcons.x" :size="13" aria-hidden="true" /></UButton>
              </div>
            </div>
            <p v-else class="indicator-empty">No indicators assigned yet.</p>
            <UButton
              class="indicator-catalog-trigger nodrag nopan"
              type="button"
              color="neutral"
              variant="ghost"
              size="xs"
              :aria-label="`Browse indicator catalog for ${group.timeframe}`"
              @pointerdown.stop
              @click.stop="openIndicatorCatalog(group.timeframe)"
            >
              <component :is="lucideIcons.plus" :size="15" aria-hidden="true" />
            </UButton>
          </section>
        </div>
        <p v-else class="indicator-empty">
          Select timeframes in the Timeframes block to add indicators.
        </p>
      </div>
      <UModal
        v-if="data.blockId === 'indicators'"
        v-model:open="isIndicatorCatalogOpen"
        title="Indicator catalog"
        :description="`Choose a published indicator to add to ${targetTimeframe}.`"
        :ui="{
          content: 'indicator-catalog-modal sm:max-w-2xl',
          title: 'strategy-modal-title',
          description: 'strategy-modal-description',
        }"
      >
        <template #body>
          <div class="indicator-catalog-body">
            <UInput
              v-model="catalogSearch"
              class="indicator-catalog-search"
              color="neutral"
              :ui="{ base: 'indicator-search-input' }"
              placeholder="Search published indicators"
              aria-label="Search published indicators"
            />
            <p v-if="isCatalogLoading" class="indicator-catalog-message" role="status">
              Loading published indicators…
            </p>
            <div v-else-if="catalogError" class="indicator-catalog-error" role="alert">
              <span>{{ catalogError }}</span>
              <UButton
                type="button"
                size="xs"
                color="neutral"
                variant="outline"
                @click="void loadIndicatorCatalog()"
              >
                Retry
              </UButton>
            </div>
            <div v-else-if="filteredCatalog.length" class="indicator-catalog-list">
              <UButton
                v-for="indicator in filteredCatalog"
                :key="indicator.id"
                class="indicator-catalog-item"
                :class="{ 'is-selected': selectedCatalogIndicatorId === indicator.id }"
                type="button"
                color="neutral"
                variant="ghost"
                size="xs"
                :aria-pressed="selectedCatalogIndicatorId === indicator.id"
                @click="selectedCatalogIndicatorId = indicator.id"
              >
                <span class="indicator-catalog-item-copy">
                  <span class="indicator-catalog-item-title">{{ indicator.name }}</span>
                  <span class="indicator-catalog-item-description">
                    {{ indicator.description || 'No description provided.' }}
                  </span>
                </span>
                <span class="indicator-catalog-item-version">
                  v{{ indicator.contractSchemaVersion }}
                </span>
                <span class="indicator-catalog-item-check" aria-hidden="true">
                  <component v-if="selectedCatalogIndicatorId === indicator.id" :is="lucideIcons.check" :size="12" aria-hidden="true" />
                </span>
              </UButton>
            </div>
            <p v-else class="indicator-catalog-message">
              {{ indicatorCatalog.length ? 'No published indicators match your search.' : 'No indicators have been published yet.' }}
            </p>
          </div>
        </template>
        <template #footer>
          <div class="indicator-catalog-footer">
            <span v-if="selectedCatalogIndicatorId" class="indicator-catalog-selection">
              Selected ID: {{ selectedCatalogIndicatorId }}
            </span>
            <span v-else class="indicator-catalog-selection">Select an indicator to continue.</span>
            <div class="indicator-catalog-actions">
              <UButton
                color="neutral"
                variant="outline"
                @click="isIndicatorCatalogOpen = false"
              >
                Cancel
              </UButton>
              <UButton
                color="neutral"
                :disabled="!selectedCatalogIndicatorId || isCatalogLoading"
                @click="addSelectedIndicator"
              >
                Add indicator
              </UButton>
            </div>
          </div>
        </template>
      </UModal>
      <div v-if="data.blockId === 'timeframe'" class="timeframe-container nodrag nopan">
        <USelect
          v-model="timeframes"
          class="timeframe-select w-full nodrag nopan"
          color="neutral"
          :ui="{ base: 'timeframe-select-input' }"
          :items="timeframeOptions"
          multiple
          placeholder="Choose timeframes"
          aria-label="Select timeframes"
          @pointerdown.stop
          @click.stop
        />
        <div class="timeframe-heading">
          <span>Active timeframes</span>
          <span class="timeframe-count">{{ timeframes.length }}</span>
        </div>
        <div v-if="timeframes.length" class="timeframe-list">
          <div v-for="timeframe in timeframes" :key="timeframe" class="timeframe-row">
            <span class="timeframe-row-icon" aria-hidden="true">
              <component :is="lucideIcons.clock" :size="12" aria-hidden="true" />
            </span>
            <strong>{{ timeframe }}</strong>
            <UButton
              class="indicator-remove nodrag nopan"
              type="button"
              color="neutral"
              variant="ghost"
              size="xs"
              :aria-label="`Remove ${timeframe} timeframe`"
              @pointerdown.stop
              @click.stop="removeTimeframe(timeframe)"
            ><component :is="lucideIcons.x" :size="13" aria-hidden="true" /></UButton>
          </div>
        </div>
        <p v-else class="indicator-empty">No timeframes added yet.</p>
      </div>
      <div v-if="data.blockId === 'strategy'" class="strategy-code-container nodrag nopan">
        <div class="timeframe-heading">
          <span>Strategy code</span>
          <span class="timeframe-count">
            {{ strategyCodeLineCount }} {{ strategyCodeLineCount === 1 ? 'line' : 'lines' }}
          </span>
        </div>
        <p class="strategy-code-summary">
          {{ strategyCodeLineCount ? 'Code is ready to edit.' : 'No code added yet.' }}
        </p>
        <UButton
          class="strategy-code-trigger nodrag nopan"
          block
          color="neutral"
          variant="outline"
          icon="i-lucide-code-xml"
          @pointerdown.stop
          @click.stop="isStrategyEditorOpen = true"
        >
          Open code editor
        </UButton>
      </div>
      <UModal
        v-if="data.blockId === 'strategy'"
        v-model:open="isStrategyEditorOpen"
        :overlay="false"
        title="Strategy code"
        description="Write and manage the code for this strategy."
        :ui="{
          content: 'strategy-code-modal sm:max-w-4xl',
          title: 'strategy-modal-title',
          description: 'strategy-modal-description',
        }"
      >
        <template #body>
          <div class="strategy-code-modal-body">
            <div class="strategy-code-heading">
              <label :for="`strategy-code-editor-${id}`">STRATEGY CODE</label>
              <span>{{ strategyCodeLineCount }} {{ strategyCodeLineCount === 1 ? 'line' : 'lines' }}</span>
            </div>
            <textarea
              :id="`strategy-code-editor-${id}`"
              class="strategy-code-editor"
              :value="strategyCode"
              aria-label="Strategy code"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              placeholder="// Write your strategy code here"
              @keydown="handleStrategyCodeKeydown"
              @input="updateStrategyCode"
            ></textarea>
          </div>
        </template>
        <template #footer>
          <div class="strategy-code-modal-actions">
            <UButton color="neutral" variant="outline" @click="isStrategyEditorOpen = false">
              Close
            </UButton>
          </div>
        </template>
      </UModal>
      <div class="node-bottom">
        <span class="node-status"></span>
        <span>{{ data.tag }}</span>
      </div>
      <Handle v-if="data.blockId !== 'strategy'" type="source" :position="Position.Right" />
  </div>
</template>

<style scoped>
.strategy-node {
  width: 280px;
  padding: 15px 15px 12px;
  border: 1px solid var(--ui-border-accented);
  border-radius: 8px;
  background: var(--surface-raised);
  color: var(--ui-text);
  box-shadow: 0 8px 24px color-mix(in srgb, var(--app-background) 72%, transparent);
  font-family: "InterVariable", Inter, ui-sans-serif, system-ui, sans-serif;
  font-size: var(--text-chart-legend);
  line-height: var(--text-chart-legend--line-height);
  font-optical-sizing: auto;
  transition: border-color .15s ease, box-shadow .15s ease;
}

.strategy-node--indicators { width: 440px; }
.strategy-node--code { width: 440px; }

.strategy-node:hover {
  border-color: var(--ui-border-inverted);
  box-shadow: 0 10px 28px color-mix(in srgb, var(--app-background) 82%, transparent);
}

.strategy-node.is-selected {
  border-color: var(--accent);
  box-shadow:
    0 0 0 2px color-mix(in srgb, var(--accent) 10%, transparent),
    0 9px 28px color-mix(in srgb, var(--app-background) 82%, transparent);
}

.node-topline, .node-bottom { display: flex; align-items: center; }
.node-topline { justify-content: space-between; margin-bottom: 12px; }
.node-type { color: var(--ui-text-dimmed); font-size: var(--text-chart-legend); font-weight: 700; letter-spacing: .9px; }
.node-number { color: var(--ui-color-neutral-600); font-size: var(--text-chart-legend); font-variant-numeric: tabular-nums; }
.node-main { display: flex; align-items: center; gap: 12px; padding-bottom: 13px; }
.node-icon { display: flex; width: 38px; height: 38px; flex: 0 0 auto; align-items: center; justify-content: center; box-sizing: border-box; border: 1px solid var(--ui-border-accented); border-radius: 6px; background: var(--surface-overlay); color: var(--ui-text-toned); font-size: var(--text-small); line-height: var(--text-small--line-height); text-align: center; }
.node-icon svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.8; }
.node-copy { display: flex; min-width: 0; flex-direction: column; gap: 4px; }
.node-copy strong { overflow: hidden; color: var(--ui-text-highlighted); font-size: var(--text-small); line-height: var(--text-small--line-height); font-weight: var(--text-title--font-weight); text-overflow: ellipsis; white-space: nowrap; }
.node-copy small { overflow: hidden; color: var(--ui-text-muted); font-size: var(--text-chart-legend); text-overflow: ellipsis; white-space: nowrap; }
.node-bottom { gap: 6px; padding-top: 8px; border-top: 1px solid var(--ui-border-muted); color: var(--ui-text-muted); font-size: var(--text-chart-legend); letter-spacing: .55px; }
.node-status { width: 5px; height: 5px; border-radius: 50%; background: var(--accent); }
.indicator-container { max-height: 480px; padding: 9px 0 8px; overflow-y: auto; border-top: 1px solid var(--ui-border-muted); }
.timeframe-container { padding: 9px 0 8px; border-top: 1px solid var(--ui-border-muted); }
.strategy-code-container { padding: 9px 0 8px; border-top: 1px solid var(--ui-border-muted); }
.strategy-code-heading { display: flex; align-items: center; justify-content: space-between; margin-bottom: 7px; color: var(--ui-text-dimmed); font-size: var(--text-chart-legend); font-weight: 700; letter-spacing: .75px; }
.strategy-code-heading span { color: var(--ui-text-dimmed); font-size: var(--text-chart-legend); font-weight: 500; letter-spacing: 0; }
.strategy-code-summary { margin: 0 0 8px; color: var(--ui-text-dimmed); font-size: var(--text-chart-legend); }
.strategy-code-trigger { font-size: var(--text-chart-legend); }
.strategy-code-modal-body { display: flex; flex-direction: column; gap: 8px; }
.strategy-code-editor { display: block; width: 100%; min-height: min(58vh, 480px); padding: 12px; border: 1px solid var(--ui-border-accented); border-radius: 5px; outline: 0; background: var(--workspace-background); color: var(--ui-text); font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace; font-size: var(--text-chart-legend); line-height: 1.65; resize: vertical; tab-size: 2; }
.strategy-code-editor::placeholder { color: var(--ui-text-dimmed); }
.strategy-code-editor:focus { border-color: var(--ui-border-inverted); box-shadow: 0 0 0 1px color-mix(in srgb, var(--ui-border-inverted) 20%, transparent); }
.strategy-code-modal-actions { display: flex; width: 100%; justify-content: flex-end; }

:deep(.strategy-code-modal) {
  border: 1px solid var(--ui-border-accented);
  background: var(--surface-raised);
  color: var(--ui-text);
  font-family: "InterVariable", Inter, ui-sans-serif, system-ui, sans-serif;
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
}
.indicator-timeframe-list { display: flex; flex-direction: column; gap: 8px; }
.indicator-timeframe-group { padding: 7px; border: 1px solid var(--ui-border-accented); border-radius: 6px; background: color-mix(in srgb, var(--surface-raised) 72%, var(--surface-overlay)); }
.indicator-timeframe-heading { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; }
.indicator-timeframe-label { padding: 3px 6px; border: 1px solid var(--ui-border-accented); border-radius: 4px; background: var(--ui-bg-accented); color: var(--ui-text-highlighted); font-size: var(--text-chart-legend); font-weight: 650; font-variant-numeric: tabular-nums; }
.indicator-timeframe-count { color: var(--ui-text-dimmed); font-size: var(--text-chart-legend); }
.indicator-catalog-trigger { display: grid; width: 100%; height: 28px; min-height: 28px; margin-top: 8px; padding: 0; place-items: center; border: 1px dashed var(--ui-border-accented); border-radius: 5px; background: var(--surface-raised); color: var(--ui-text-toned); line-height: 1; cursor: pointer; transition: border-color .15s ease, background .15s ease, color .15s ease; }
.indicator-catalog-trigger:hover { border-color: var(--ui-border-inverted); background: var(--surface-overlay); color: var(--ui-text-highlighted); }
.indicator-catalog-trigger:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.timeframe-heading { display: flex; align-items: center; justify-content: space-between; margin: 10px 0 7px; color: var(--ui-text-toned); font-size: var(--text-chart-legend); font-weight: 600; }
.timeframe-count { min-width: 18px; padding: 2px 5px; border: 1px solid var(--ui-border-accented); border-radius: 999px; background: var(--surface-overlay); color: var(--ui-text); font-size: var(--text-chart-legend); line-height: var(--text-chart-legend--line-height); text-align: center; font-variant-numeric: tabular-nums; }
.indicator-list { display: flex; flex-direction: column; gap: 5px; }
.indicator-row { display: flex; align-items: center; gap: 7px; min-width: 0; padding: 6px; border: 1px solid var(--ui-border-accented); border-radius: 5px; background: var(--surface-overlay); }
.indicator-row-icon { display: grid; width: 20px; height: 20px; flex: 0 0 auto; place-items: center; border: 1px solid var(--ui-border-accented); border-radius: 4px; color: var(--ui-text-toned); }
.indicator-row-icon svg { width: 13px; height: 13px; }
.indicator-row-copy { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 2px; }
.indicator-row-copy strong { overflow: hidden; color: var(--ui-text); font-size: var(--text-chart-legend); font-weight: 560; text-overflow: ellipsis; white-space: nowrap; }
.indicator-row-copy small { color: var(--ui-text-dimmed); font-size: var(--text-chart-legend); letter-spacing: .4px; }
.indicator-remove { display: grid; width: 19px; height: 19px; min-height: 19px; flex: 0 0 auto; place-items: center; padding: 0; border: 0; border-radius: 4px; background: transparent; color: var(--ui-text-dimmed); cursor: pointer; }
.indicator-remove:hover { background: var(--ui-border-accented); color: var(--ui-text-highlighted); }
.timeframe-list { display: flex; flex-direction: column; gap: 5px; }
.timeframe-row { display: flex; align-items: center; gap: 7px; min-width: 0; padding: 6px; border: 1px solid var(--ui-border-accented); border-radius: 5px; background: var(--surface-overlay); }
.timeframe-row-icon { display: flex; width: 20px; height: 20px; flex: 0 0 auto; align-self: center; align-items: center; justify-content: center; box-sizing: border-box; border: 1px solid var(--ui-border-accented); border-radius: 4px; color: var(--ui-text-toned); font-size: var(--text-chart-legend); line-height: var(--text-chart-legend--line-height); text-align: center; }
.timeframe-row-icon svg { display: block; width: 12px; height: 12px; fill: none; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.8; }
.timeframe-row strong { flex: 1; color: var(--ui-text); font-size: var(--text-chart-legend); font-weight: 560; }
.indicator-empty { margin: 0 0 8px; color: var(--ui-text-dimmed); font-size: var(--text-chart-legend); line-height: var(--text-chart-legend--line-height); }
.timeframe-select { width: 100%; }
.indicator-catalog-body { display: flex; flex-direction: column; gap: 12px; }
.indicator-catalog-search { width: 100%; }
.indicator-catalog-list { display: flex; max-height: min(52vh, 480px); flex-direction: column; gap: 7px; overflow-y: auto; padding: 1px 3px 1px 1px; }
.indicator-catalog-item { display: flex; width: 100%; align-items: center; gap: 12px; padding: 11px 12px; border: 1px solid var(--ui-border-accented); border-radius: 6px; background: var(--surface-raised); color: var(--ui-text); text-align: left; cursor: pointer; }
.indicator-catalog-item:hover { border-color: var(--ui-border-inverted); background: var(--surface-overlay); }
.indicator-catalog-item.is-selected { border-color: var(--accent); background: var(--surface-overlay); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 20%, transparent); }
.indicator-catalog-item-copy { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 4px; }
.indicator-catalog-item-title { color: var(--ui-text-highlighted); font-size: var(--text-small); line-height: var(--text-small--line-height); font-weight: var(--text-title--font-weight); }
.indicator-catalog-item-description { color: var(--ui-text-muted); font-size: var(--text-chart-legend); line-height: var(--text-chart-legend--line-height); }
.indicator-catalog-item-version { flex: 0 0 auto; padding: 3px 6px; border: 1px solid var(--ui-border-accented); border-radius: 4px; color: var(--ui-text-toned); font-size: var(--text-chart-legend); }
.indicator-catalog-item-check { display: grid; width: 17px; height: 17px; flex: 0 0 auto; place-items: center; border: 1px solid var(--ui-border-accented); border-radius: 50%; color: var(--ui-text-highlighted); font-size: var(--text-chart-legend); }
.indicator-catalog-item.is-selected .indicator-catalog-item-check { border-color: var(--accent); background: var(--ui-color-neutral-600); }
.indicator-catalog-message { margin: 0; color: var(--ui-text-dimmed); font-size: var(--text-chart-legend); line-height: var(--text-chart-legend--line-height); }
.indicator-catalog-error { display: flex; align-items: center; justify-content: space-between; gap: 12px; color: var(--ui-error); font-size: var(--text-chart-legend); }
.indicator-catalog-footer { display: flex; width: 100%; align-items: center; justify-content: space-between; gap: 12px; }
.indicator-catalog-selection { overflow: hidden; color: var(--ui-text-dimmed); font-size: var(--text-chart-legend); text-overflow: ellipsis; white-space: nowrap; }
.indicator-catalog-actions { display: flex; flex: 0 0 auto; gap: 7px; }

:deep(.indicator-catalog-modal) {
  border: 1px solid var(--ui-border-accented);
  background: var(--surface-raised);
  color: var(--ui-text);
  font-family: "InterVariable", Inter, ui-sans-serif, system-ui, sans-serif;
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
}

:deep(.strategy-modal-title) {
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
  font-weight: var(--text-title--font-weight);
  letter-spacing: var(--text-title--letter-spacing);
}

:deep(.strategy-modal-description),
:deep(.indicator-search-input),
:deep(.timeframe-select-input) {
  font-size: var(--text-chart-legend);
  line-height: var(--text-chart-legend--line-height);
}

:deep(.strategy-code-modal [data-slot="header"]) {
  cursor: grab;
  user-select: none;
  touch-action: none;
}

:deep(.strategy-code-modal.is-dragging) {
  animation: none;
}

:deep(.strategy-code-modal [data-slot="header"] button) {
  cursor: pointer;
  touch-action: auto;
}

:deep(.strategy-code-modal.is-dragging [data-slot="header"]) {
  cursor: grabbing;
}

:deep(.vue-flow__handle) {
  width: 8px;
  height: 8px;
  border: 2px solid var(--accent);
  background: var(--surface-raised);
}

:deep(.vue-flow__handle:hover) { background: var(--ui-text); }
</style>
