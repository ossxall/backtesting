<script setup lang="ts">
import { computed, ref } from 'vue'
import { diffLines } from 'open-diff'

const props = defineProps<{
  before: string
  after: string
  stale: boolean
  applied: boolean
  canApply: boolean
  canReplace: boolean
  replaceNeedsConfirmation: boolean
  error?: string
}>()

const open = defineModel<boolean>('open', { required: true })

const emit = defineEmits<{
  apply: []
  download: []
  replace: []
  afterLeave: []
}>()

const isReplaceConfirmOpen = ref(false)

function focusDrawerControl(event: Event): void {
  const drawer = event.target
  if (!(drawer instanceof HTMLElement)) return

  const closeButton =
    drawer.querySelector<HTMLElement>('[data-slot="close"]') ??
    drawer.querySelector<HTMLElement>('button:not([disabled])')
  closeButton?.focus()
}

const diffRows = computed(() =>
  diffLines(props.before, props.after).map(({ type, value }) => ({
    type: type === 'insert' ? 'added' : type === 'delete' ? 'removed' : 'unchanged',
    marker: type === 'insert' ? '+' : type === 'delete' ? '−' : ' ',
    value,
  })),
)

const addedCount = computed(() => diffRows.value.filter((row) => row.type === 'added').length)
const removedCount = computed(() => diffRows.value.filter((row) => row.type === 'removed').length)
const canApplyChanges = computed(
  () =>
    props.canApply &&
    !props.applied &&
    !props.stale &&
    !props.error,
)

function requestReplace(): void {
  if (!props.canReplace) return

  if (props.replaceNeedsConfirmation) {
    isReplaceConfirmOpen.value = true
    return
  }

  emit('replace')
}

function confirmReplace(): void {
  isReplaceConfirmOpen.value = false
  emit('replace')
}
</script>

<template>
  <UDrawer
    v-model:open="open"
    class="diff-review-drawer"
    direction="right"
    :overlay="false"
    :handle="false"
    close
    title="Review code changes"
    description="Inspect the proposed code changes before applying them to the editor."
    :content="{ onOpenAutoFocus: focusDrawerControl }"
    :ui="{ content: 'diff-review-drawer-content' }"
    @after:leave="emit('afterLeave')"
  >
    <template #body>
      <div class="diff-review-drawer-body">
        <p v-if="stale" class="diff-review-drawer-notice diff-review-drawer-notice--stale" role="alert">
          The editor source changed after this result was created. Review is available, but these
          changes can no longer be applied.
        </p>
        <p v-else-if="!canApply" class="diff-review-drawer-notice" role="status">
          This diff is available for review but does not include an apply action.
        </p>
        <p v-if="error" class="diff-review-drawer-error" role="alert">{{ error }}</p>

        <div class="diff-review-drawer-summary" aria-label="Change summary">
          <span class="diff-review-drawer-summary--added">+{{ addedCount }} added</span>
          <span class="diff-review-drawer-summary--removed">−{{ removedCount }} removed</span>
        </div>

        <p v-if="diffRows.length === 0" class="diff-review-drawer-notice">
          No line differences were found in this result.
        </p>
        <ol v-else class="diff-review-drawer-diff" aria-label="Code changes">
          <li
            v-for="(row, index) in diffRows"
            :key="`${index}-${row.type}`"
            :class="`diff-review-drawer-diff-row--${row.type}`"
          >
            <span aria-hidden="true">{{ row.marker }}</span>
            <code>{{ row.value || ' ' }}</code>
          </li>
        </ol>
      </div>
    </template>

    <template #footer>
      <div class="diff-review-drawer-actions">
        <UButton
          class="diff-review-drawer-download"
          color="neutral"
          variant="ghost"
          icon="i-lucide-download"
          @click="emit('download')"
        >
          Download
        </UButton>
        <UButton color="neutral" variant="outline" @click="open = false">
          Close
        </UButton>
        <UButton
          color="neutral"
          icon="i-lucide-check"
          :disabled="!canApplyChanges"
          @click="emit('apply')"
        >
          Apply
        </UButton>
        <UButton
          v-if="canReplace"
          color="error"
          variant="outline"
          @click="requestReplace"
        >
          Replace
        </UButton>
      </div>
    </template>
  </UDrawer>

  <UModal
    v-model:open="isReplaceConfirmOpen"
    title="Replace current code?"
    description="The proposal will replace the editor contents."
  >
    <template #body>
      <p>
        This proposal replaces the entire editor contents. Any changes made since the proposal was
        created will be lost.
      </p>
    </template>
    <template #footer>
      <div class="diff-review-drawer-actions">
        <UButton
          color="neutral"
          variant="outline"
          @click="isReplaceConfirmOpen = false"
        >
          Cancel
        </UButton>
        <UButton color="error" @click="confirmReplace">
          Replace
        </UButton>
      </div>
    </template>
  </UModal>
</template>

<style>
.diff-review-drawer-content {
  width: min(920px, 100vw) !important;
  max-width: 100vw !important;
  height: 100dvh;
}

.diff-review-drawer-body {
  display: flex;
  min-width: 0;
  min-height: 0;
  height: 100%;
  flex-direction: column;
  gap: 12px;
}

.diff-review-drawer-notice,
.diff-review-drawer-error {
  margin: 0;
  color: var(--text-secondary);
  font-size: 12px;
}

.diff-review-drawer-notice--stale {
  color: var(--status-warning);
}

.diff-review-drawer-error {
  color: var(--status-error);
}

.diff-review-drawer-summary,
.diff-review-drawer-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.diff-review-drawer-summary {
  color: var(--text-muted);
  font-size: 11px;
}

.diff-review-drawer-summary--added {
  color: var(--status-success);
}

.diff-review-drawer-summary--removed {
  color: var(--status-error);
}

.diff-review-drawer-diff {
  min-width: 0;
  flex: 1;
  overflow: auto;
  margin: 0;
  padding: 8px 0;
  border: 1px solid var(--border-subtle);
  border-radius: 6px;
  background: var(--app-background);
  color: var(--text-primary);
  font: 11px/1.55 ui-monospace, SFMono-Regular, Menlo, monospace;
  list-style: none;
}

.diff-review-drawer-diff li {
  display: flex;
  min-width: max-content;
  padding: 0 8px;
}

.diff-review-drawer-diff-row--added {
  border-inline-start: 3px solid var(--status-success);
  background: color-mix(in srgb, var(--status-success) 18%, var(--workspace-background));
  color: var(--status-success);
}

.diff-review-drawer-diff-row--removed {
  border-inline-start: 3px solid var(--status-error);
  background: color-mix(in srgb, var(--status-error) 18%, var(--workspace-background));
  color: var(--status-error);
}

.diff-review-drawer-diff li > span {
  width: 18px;
  flex: 0 0 auto;
  user-select: none;
}

.diff-review-drawer-diff code {
  color: inherit;
  white-space: pre;
}

.diff-review-drawer-actions {
  justify-content: flex-end;
  width: 100%;
}

.diff-review-drawer-download {
  margin-right: auto;
}

@media (max-width: 560px) {
  .diff-review-drawer-actions {
    justify-content: stretch;
  }

  .diff-review-drawer-actions > * {
    flex: 1;
  }
}
</style>
