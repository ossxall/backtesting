<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, useId, watch } from 'vue'

const props = withDefaults(defineProps<{
  open: boolean
  title: string
  description?: string
  panelClass?: string
  closeLabel?: string
}>(), {
  description: '',
  panelClass: '',
  closeLabel: 'Close dialog',
})

const emit = defineEmits<{
  'update:open': [open: boolean]
}>()

interface DragState {
  pointerId: number
  startX: number
  startY: number
  offsetX: number
  offsetY: number
  left: number
  top: number
  right: number
  bottom: number
  header: HTMLElement
}

const dialog = ref<HTMLDialogElement | null>(null)
const isDragging = ref(false)
const id = useId()
const titleId = `draggable-modal-title-${id}`
const descriptionId = `draggable-modal-description-${id}`
let dragState: DragState | null = null
let dragFrame: number | null = null
let pendingPoint: { x: number; y: number } | null = null
let offset = { x: 0, y: 0 }

watch(() => props.open, async (isOpen) => {
  if (!isOpen) {
    stopDrag()
    window.removeEventListener('resize', keepWithinViewport)
    if (dialog.value?.open) dialog.value.close()
    return
  }

  offset = { x: 0, y: 0 }
  resetPosition()
  await nextTick()
  if (!props.open || !dialog.value || dialog.value.open) return

  dialog.value.showModal()
  dialog.value.querySelector<HTMLElement>('[autofocus]')?.focus()
  window.addEventListener('resize', keepWithinViewport)
}, { immediate: true, flush: 'post' })

function resetPosition() {
  if (dialog.value) dialog.value.style.translate = ''
}

function applyOffset() {
  if (!dialog.value) return
  dialog.value.style.translate =
    `calc(-50% + ${offset.x}px) calc(-50% + ${offset.y}px)`
}

function keepWithinViewport() {
  stopDrag()
  const panel = dialog.value
  if (!panel?.open) return

  const rect = panel.getBoundingClientRect()
  const minX = 12 - rect.left
  const maxX = window.innerWidth - 12 - rect.right
  const minY = 12 - rect.top
  const maxY = window.innerHeight - 12 - rect.bottom
  const deltaX = minX > maxX
    ? (window.innerWidth - rect.width) / 2 - rect.left
    : Math.max(minX, Math.min(0, maxX))
  const deltaY = minY > maxY
    ? (window.innerHeight - rect.height) / 2 - rect.top
    : Math.max(minY, Math.min(0, maxY))

  offset = { x: offset.x + deltaX, y: offset.y + deltaY }
  applyOffset()
}

function updatePosition(clientX: number, clientY: number) {
  const drag = dragState
  const panel = dialog.value
  if (!drag || !panel) return

  const deltaX = clientX - drag.startX
  const deltaY = clientY - drag.startY
  const minX = 12 - drag.left
  const maxX = window.innerWidth - 12 - drag.right
  const minY = 12 - drag.top
  const maxY = window.innerHeight - 12 - drag.bottom
  const centeredDeltaX = (window.innerWidth - (drag.right - drag.left)) / 2 - drag.left
  const centeredDeltaY = (window.innerHeight - (drag.bottom - drag.top)) / 2 - drag.top
  const boundedDeltaX = minX > maxX
    ? centeredDeltaX
    : Math.max(minX, Math.min(deltaX, maxX))
  const boundedDeltaY = minY > maxY
    ? centeredDeltaY
    : Math.max(minY, Math.min(deltaY, maxY))

  offset = {
    x: drag.offsetX + boundedDeltaX,
    y: drag.offsetY + boundedDeltaY,
  }
  applyOffset()
}

function onPointerDown(event: PointerEvent) {
  if (event.button !== 0 || !event.isPrimary || !(event.currentTarget instanceof HTMLElement)) return
  if (event.target instanceof Element && event.target.closest('button, a, input, textarea, select, [role="button"]')) return

  const panel = dialog.value
  if (!panel) return

  const header = event.currentTarget
  const rect = panel.getBoundingClientRect()
  try {
    header.setPointerCapture(event.pointerId)
  } catch {
    return
  }

  event.preventDefault()
  dragState = {
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    offsetX: offset.x,
    offsetY: offset.y,
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    header,
  }
  isDragging.value = true
}

function onPointerMove(event: PointerEvent) {
  if (!dragState || event.pointerId !== dragState.pointerId) return

  pendingPoint = { x: event.clientX, y: event.clientY }
  if (dragFrame !== null) return

  dragFrame = requestAnimationFrame(() => {
    dragFrame = null
    const point = pendingPoint
    pendingPoint = null
    if (point) updatePosition(point.x, point.y)
  })
}

function stopDrag(event?: PointerEvent) {
  const drag = dragState
  if (!drag || (event && event.pointerId !== drag.pointerId)) return

  if (dragFrame !== null) {
    cancelAnimationFrame(dragFrame)
    dragFrame = null
  }

  if (event?.type === 'pointerup') {
    updatePosition(event.clientX, event.clientY)
  } else if (pendingPoint) {
    updatePosition(pendingPoint.x, pendingPoint.y)
  }

  pendingPoint = null
  dragState = null
  isDragging.value = false
  if (drag.header.hasPointerCapture(drag.pointerId)) {
    drag.header.releasePointerCapture(drag.pointerId)
  }
}

function onClose() {
  stopDrag()
  window.removeEventListener('resize', keepWithinViewport)
  offset = { x: 0, y: 0 }
  resetPosition()
  emit('update:open', false)
}

function requestClose() {
  emit('update:open', false)
  if (dialog.value?.open) dialog.value.close()
}

onBeforeUnmount(() => {
  stopDrag()
  if (dialog.value?.open) dialog.value.close()
})
</script>

<template>
  <Teleport to="body">
    <dialog
      ref="dialog"
      class="draggable-modal"
      :class="panelClass"
      aria-modal="true"
      :aria-labelledby="titleId"
      :aria-describedby="description ? descriptionId : undefined"
      @close="onClose"
    >
      <header
        class="draggable-modal-header"
        :class="{ 'is-dragging': isDragging }"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="stopDrag"
        @pointercancel="stopDrag"
        @lostpointercapture="stopDrag"
      >
        <div class="draggable-modal-heading">
          <h2 :id="titleId">{{ title }}</h2>
          <p v-if="description" :id="descriptionId">{{ description }}</p>
        </div>
        <button
          class="draggable-modal-close"
          type="button"
          :aria-label="closeLabel"
          @click="requestClose"
        >
          <span aria-hidden="true">×</span>
        </button>
      </header>
      <div class="draggable-modal-body">
        <slot />
      </div>
      <footer v-if="$slots.footer" class="draggable-modal-footer">
        <slot name="footer" :close="requestClose" />
      </footer>
    </dialog>
  </Teleport>
</template>

<style>
.draggable-modal {
  position: fixed;
  top: 50%;
  left: 50%;
  display: flex;
  width: min(896px, calc(100vw - 32px));
  max-width: none;
  max-height: calc(100dvh - 24px);
  flex-direction: column;
  margin: 0;
  padding: 0;
  overflow: hidden;
  transform: none;
  border: 1px solid var(--ui-border-accented);
  border-radius: 10px;
  background: var(--surface-raised);
  color: var(--ui-text);
  box-shadow: 0 24px 80px color-mix(in srgb, var(--app-background) 82%, transparent);
  font-family: "InterVariable", Inter, ui-sans-serif, system-ui, sans-serif;
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
  translate: -50% -50%;
}

.draggable-modal:not([open]) {
  display: none;
}

.draggable-modal::backdrop {
  background: transparent;
}

.draggable-modal-header {
  display: flex;
  flex: 0 0 auto;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 20px 20px 16px;
  border-bottom: 1px solid var(--ui-border-muted);
  cursor: grab;
  touch-action: none;
  user-select: none;
}

.draggable-modal-header.is-dragging {
  cursor: grabbing;
}

.draggable-modal-heading {
  min-width: 0;
}

.draggable-modal-heading h2 {
  margin: 0;
  color: var(--ui-text-highlighted);
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
  font-weight: var(--text-title--font-weight);
  letter-spacing: var(--text-title--letter-spacing);
}

.draggable-modal-heading p {
  margin: 4px 0 0;
  color: var(--ui-text-muted);
  font-size: var(--text-chart-legend);
  line-height: var(--text-chart-legend--line-height);
}

.draggable-modal-close {
  display: grid;
  width: 26px;
  height: 26px;
  flex: 0 0 auto;
  place-items: center;
  margin: -2px -4px 0 0;
  padding: 0;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--ui-text-dimmed);
  cursor: pointer;
  font-size: 21px;
  line-height: 1;
  touch-action: auto;
}

.draggable-modal-close:hover {
  background: var(--surface-overlay);
  color: var(--ui-text-highlighted);
}

.draggable-modal-body {
  min-height: 0;
  flex: 1 1 auto;
  overflow: auto;
  padding: 16px 20px;
}

.draggable-modal-footer {
  display: flex;
  flex: 0 0 auto;
  justify-content: flex-end;
  padding: 0 20px 18px;
}

@media (max-width: 520px) {
  .draggable-modal {
    max-height: calc(100dvh - 16px);
  }

  .draggable-modal-header {
    padding: 16px 14px 12px;
  }

  .draggable-modal-body {
    padding: 12px 14px;
  }

  .draggable-modal-footer {
    padding: 0 14px 14px;
  }
}
</style>
