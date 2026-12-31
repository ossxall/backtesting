<script setup lang="ts">
import { computed } from 'vue'
import type { SessionViewBlock } from '../services/user'

interface BlockAction {
  id: string
  label: string
}

interface ProgressStep {
  id: string
  label: string
  status: string
  message: string
  attempt?: number
  maxAttempts?: number
}

const props = defineProps<{
  block: SessionViewBlock
  active?: boolean
  allowedActions: string[]
}>()

const emit = defineEmits<{
  action: [action: BlockAction, block: SessionViewBlock]
  openMarkdown: [artifact: { title: string; content: string; path?: string }]
}>()

function stringField(name: string): string {
  const value = props.block[name]
  return typeof value === 'string' ? value : ''
}

const title = computed(() => stringField('title'))
const message = computed(() => stringField('message') || stringField('text'))
const content = computed(() => stringField('content'))
const mediaType = computed(() => stringField('mediaType'))
const path = computed(() => stringField('path'))
const isMarkdownContent = computed(
  () =>
    stringField('format').toLowerCase() === 'markdown' ||
    mediaType.value.toLowerCase() === 'text/markdown' ||
    /\.md(?:own)?$/i.test(path.value),
)
const markdownTitle = computed(() => title.value || 'Markdown artifact')
const steps = computed<ProgressStep[]>(() => {
  if (!Array.isArray(props.block.steps)) return []
  return props.block.steps.flatMap((value, index) => {
    if (!value || typeof value !== 'object') return []
    const step = value as Record<string, unknown>
    return [{
      id: typeof step.id === 'string' ? step.id : `step-${index}`,
      label: typeof step.label === 'string' ? step.label : 'Progress',
      status: typeof step.status === 'string' ? step.status : 'updated',
      message: typeof step.message === 'string' ? step.message : '',
      ...(typeof step.attempt === 'number' ? { attempt: step.attempt } : {}),
      ...(typeof step.maxAttempts === 'number' ? { maxAttempts: step.maxAttempts } : {}),
    }]
  })
})
const actions = computed<BlockAction[]>(() => {
  if (!Array.isArray(props.block.actions)) return []
  return props.block.actions.flatMap((value) => {
    if (!value || typeof value !== 'object') return []
    const action = value as Record<string, unknown>
    return typeof action.id === 'string' &&
      typeof action.label === 'string' &&
      props.allowedActions.includes(action.id)
      ? [{ id: action.id, label: action.label }]
      : []
  })
})
const loadSourceAction = computed(() =>
  actions.value.find((action) => action.id === 'load_source'),
)
const artifactActions = computed(() =>
  actions.value.filter((action) => action.id !== 'load_source'),
)
const diffActions = computed(() =>
  actions.value.filter((action) => action.id !== 'apply_edit'),
)
const hasDiffContent = computed(
  () => typeof props.block.before === 'string' && typeof props.block.after === 'string',
)
const artifactPreview = computed(() => {
  const lines = content.value.replace(/\r\n?/g, '\n').trim().split('\n')
  if (!lines[0]) return ''

  const preview = lines.slice(0, 2).join('\n')
  const truncated = lines.length > 2 || preview.length > 180
  return truncated ? `${preview.slice(0, 177)}…` : preview
})
const linkUrl = computed(() => {
  const value = stringField('url')
  if (value.startsWith('/') && !value.startsWith('//')) return value
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : ''
  } catch {
    return ''
  }
})
const fallbackJson = computed(() => JSON.stringify(props.block, null, 2))

function requestAction(action: BlockAction): void {
  emit('action', action, props.block)
}

function requestDiffReview(): void {
  emit('action', { id: 'review_diff', label: 'Review changes' }, props.block)
}

function requestMarkdownPreview(): void {
  if (!isMarkdownContent.value) return
  emit('openMarkdown', {
    title: markdownTitle.value,
    content: content.value,
    ...(path.value ? { path: path.value } : {}),
  })
}
</script>

<template>
  <section v-if="block.kind === 'progress'" class="session-block session-progress" role="status" aria-live="polite">
    <div v-if="message" class="session-progress-message">
      <UChatShimmer v-if="active" :text="message" />
      <p v-else>{{ message }}</p>
    </div>
    <ol v-if="steps.length" class="session-progress-list">
      <li
        v-for="step in steps"
        :key="step.id"
        class="session-progress-step"
        :class="`session-progress-step--${step.status}`"
        :aria-current="step.status === 'started' || step.status === 'updated' ? 'step' : undefined"
      >
        <UIcon
          class="session-progress-icon"
          :name="
            step.status === 'completed'
              ? 'i-lucide-circle-check'
              : step.status === 'failed'
                ? 'i-lucide-circle-x'
                : 'i-lucide-loader-circle'
          "
          aria-hidden="true"
        />
        <span>
          <strong>{{ step.label }}</strong>
          <span v-if="step.message || step.attempt" class="session-progress-detail">
            {{ step.message }}
            <template v-if="step.attempt && step.maxAttempts">
              (Attempt {{ step.attempt }} of {{ step.maxAttempts }})
            </template>
          </span>
        </span>
      </li>
    </ol>
  </section>

  <section v-else-if="block.kind === 'notice'" class="session-block session-notice" :data-status="block.status">
    <strong v-if="title">{{ title }}</strong>
    <p>{{ message }}</p>
  </section>

  <section v-else-if="block.kind === 'document'" class="session-block session-document">
    <strong v-if="title">{{ title }}</strong>
    <p v-if="message">{{ message }}</p>
    <UButton
      v-if="isMarkdownContent"
      class="session-markdown-card"
      block
      color="neutral"
      variant="outline"
      :aria-label="`Open ${markdownTitle} in the Markdown preview drawer`"
      @click="requestMarkdownPreview"
    >
      <span class="session-markdown-card-content">
        <span class="session-markdown-card-heading">
          <UIcon name="i-lucide-file-text" aria-hidden="true" />
          <span>
            <strong>Open rendered document</strong>
            <span>View formatted Markdown in the right drawer</span>
          </span>
        </span>
        <code v-if="artifactPreview" class="session-artifact-preview">{{ artifactPreview }}</code>
      </span>
    </UButton>
    <pre v-else>{{ content }}</pre>
  </section>

  <section v-else-if="block.kind === 'artifact'" class="session-block session-artifact">
    <div class="session-block-heading">
      <UIcon
        :name="isMarkdownContent ? 'i-lucide-file-text' : 'i-lucide-code-xml'"
        aria-hidden="true"
      />
      <strong>{{ title || 'Artifact' }}</strong>
    </div>
    <p v-if="message">{{ message }}</p>
    <p v-if="mediaType" class="session-block-meta">{{ mediaType }}</p>
    <UButton
      v-if="isMarkdownContent"
      class="session-markdown-card"
      block
      color="neutral"
      variant="outline"
      :aria-label="`Open ${markdownTitle} in the Markdown preview drawer`"
      @click="requestMarkdownPreview"
    >
      <span class="session-markdown-card-content">
        <span class="session-markdown-card-heading">
          <UIcon name="i-lucide-file-text" aria-hidden="true" />
          <span>
            <strong>Open Markdown artifact</strong>
            <span>View the rendered document in the right drawer</span>
          </span>
        </span>
        <code v-if="artifactPreview" class="session-artifact-preview">{{ artifactPreview }}</code>
      </span>
    </UButton>
    <UButton
      v-else-if="loadSourceAction"
      class="session-artifact-load-card"
      block
      color="neutral"
      variant="outline"
      :aria-label="`Load ${title || 'generated code'} into editor`"
      @click="requestAction(loadSourceAction)"
    >
      <span class="session-artifact-load-card-content">
        <span class="session-artifact-load-card-heading">
          <UIcon name="i-lucide-file-code-2" aria-hidden="true" />
          <span>
            <strong>Generated code</strong>
            <span>Click to load into the editor</span>
          </span>
        </span>
        <code v-if="artifactPreview" class="session-artifact-preview">{{ artifactPreview }}</code>
      </span>
    </UButton>
    <pre v-else-if="content" class="session-block-content">{{ content }}</pre>
    <div v-if="artifactActions.length" class="session-block-actions">
      <UButton
        v-for="action in artifactActions"
        :key="action.id"
        size="xs"
        color="neutral"
        variant="subtle"
        @click="requestAction(action)"
      >
        {{ action.label }}
      </UButton>
    </div>
  </section>

  <section v-else-if="block.kind === 'diff'" class="session-block session-diff">
    <strong v-if="title">{{ title }}</strong>
    <p v-if="message">{{ message }}</p>
    <p v-if="block.applied === true" class="session-diff-applied" role="status">
      This change has been applied.
    </p>
    <p v-else-if="block.stale === true" role="alert">
      The source changed after this result was created; applying it is disabled.
    </p>
    <UButton
      v-if="hasDiffContent"
      class="session-diff-review-card"
      block
      color="neutral"
      variant="outline"
      :aria-label="`Review changes${title ? ` for ${title}` : ''}`"
      @click="requestDiffReview"
    >
      <span class="session-diff-review-card-content">
        <span class="session-diff-review-card-icon">
          <UIcon name="i-lucide-file-diff" aria-hidden="true" />
        </span>
        <span>
          <strong>{{ block.applied === true ? 'View applied changes' : 'Review changes' }}</strong>
          <span>Open the proposed code and line-by-line diff</span>
        </span>
        <UIcon name="i-lucide-arrow-up-right" aria-hidden="true" />
      </span>
    </UButton>
    <p v-else class="session-block-meta">
      This result does not contain code to compare.
    </p>
    <div v-if="diffActions.length" class="session-block-actions">
      <UButton
        v-for="action in diffActions"
        :key="action.id"
        size="xs"
        color="neutral"
        variant="subtle"
        @click="requestAction(action)"
      >
        {{ action.label }}
      </UButton>
    </div>
  </section>

  <a
    v-else-if="block.kind === 'link' && linkUrl"
    class="session-block session-link"
    :href="linkUrl"
    target="_blank"
    rel="noopener noreferrer"
  >
    {{ stringField('label') || linkUrl }}
  </a>

  <pre v-else class="session-block session-unknown" aria-label="Unsupported session content">{{ fallbackJson }}</pre>
</template>

<style scoped>
.session-block {
  min-width: 0;
  margin: 6px 0;
  color: var(--text-primary);
}

.session-progress {
  margin-block: 4px;
  padding-inline-start: 9px;
  border-inline-start: 1px solid var(--border-subtle);
}

.session-progress-message {
  color: var(--text-muted);
  font-size: 11px;
  line-height: 1.4;
}

.session-progress-message :deep(p) {
  margin: 0;
}

.session-progress-list,
.session-diff-list {
  display: grid;
  gap: 4px;
  margin: 5px 0 0;
  padding: 0;
  list-style: none;
}

.session-progress-step {
  display: flex;
  min-width: 0;
  align-items: flex-start;
  gap: 6px;
  font-size: 11px;
  line-height: 1.4;
}

.session-progress-step > span {
  display: flex;
  min-width: 0;
  flex-wrap: wrap;
  align-items: baseline;
  column-gap: 6px;
}

.session-progress-icon {
  width: 13px;
  height: 13px;
  flex: 0 0 auto;
  margin-top: 1px;
}

.session-progress-step strong {
  color: var(--text-muted);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.025em;
  text-transform: uppercase;
}

.session-progress-step--started :deep(.session-progress-icon),
.session-progress-step--updated :deep(.session-progress-icon) {
  color: var(--status-warning);
  animation: session-progress-spin 1.4s linear infinite;
}

.session-progress-step--completed :deep(.session-progress-icon) {
  color: var(--status-success);
}

.session-progress-step--failed :deep(.session-progress-icon) {
  color: var(--status-error);
}

.session-progress-detail {
  display: inline;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}

@keyframes session-progress-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .session-progress-step--started :deep(.session-progress-icon),
  .session-progress-step--updated :deep(.session-progress-icon) {
    animation: none;
  }
}

.session-block-heading,
.session-block-actions {
  display: flex;
  align-items: center;
  gap: 7px;
}

.session-block-actions {
  flex-wrap: wrap;
  margin-top: 8px;
}

.session-block-meta {
  margin: 3px 0;
  color: var(--text-secondary);
  font-size: 11px;
}

.session-notice {
  display: grid;
  gap: 2px;
  padding: 6px 8px;
  border-inline-start: 2px solid var(--border-subtle);
  border-radius: 0 4px 4px 0;
  background: color-mix(in srgb, var(--surface-raised) 65%, transparent);
}

.session-notice strong {
  color: var(--text-muted);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.025em;
  text-transform: uppercase;
}

.session-notice p,
.session-document > p,
.session-artifact > p {
  margin: 0;
  font-size: 11px;
  line-height: 1.45;
}

.session-document > strong,
.session-diff > strong,
.session-block-heading > strong {
  font-size: 12px;
  line-height: 1.4;
}

.session-document > p,
.session-artifact > p {
  margin-block: 4px;
}

.session-artifact-load-card {
  width: 100%;
  justify-content: flex-start;
  padding: 8px;
  text-align: left;
  white-space: normal;
}

.session-markdown-card {
  width: 100%;
  justify-content: flex-start;
  padding: 8px;
  text-align: left;
  white-space: normal;
}

.session-markdown-card-content {
  display: grid;
  width: 100%;
  min-width: 0;
  gap: 6px;
}

.session-markdown-card-heading {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 7px;
}

.session-markdown-card-heading > span {
  display: grid;
  min-width: 0;
  gap: 2px;
}

.session-markdown-card-heading > span > span {
  color: var(--text-muted);
  font-size: 10px;
  font-weight: 400;
}

.session-artifact-load-card-content {
  display: grid;
  width: 100%;
  min-width: 0;
  gap: 7px;
}

.session-artifact-load-card-heading,
.session-diff-review-card-content {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 7px;
}

.session-artifact-load-card-heading > span,
.session-diff-review-card-content > span:nth-child(2) {
  display: grid;
  min-width: 0;
  gap: 2px;
}

.session-artifact-load-card-heading > span > span,
.session-diff-review-card-content > span:nth-child(2) > span {
  color: var(--text-muted);
  font-size: 10px;
  font-weight: 400;
}

.session-artifact-preview {
  display: block;
  max-height: 4.2em;
  overflow: hidden;
  margin: 0;
  color: var(--text-secondary);
  font: 10px/1.5 var(--font-mono);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.session-diff-review-card {
  width: 100%;
  justify-content: flex-start;
  padding: 8px;
  text-align: left;
  white-space: normal;
}

.session-diff-review-card-content {
  width: 100%;
}

.session-diff-review-card-content > span:nth-child(2) {
  flex: 1;
}

.session-diff > p {
  margin: 4px 0;
  font-size: 11px;
  line-height: 1.4;
}

.session-diff > .session-diff-applied {
  display: inline-flex;
  width: fit-content;
  padding: 3px 7px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--status-success) 12%, transparent);
  color: var(--status-success);
  font-size: 10px;
  font-weight: 600;
}

.session-diff-review-card-content > span:nth-child(2) > strong {
  font-size: 12px;
  line-height: 1.35;
}

.session-diff-review-card-icon {
  display: grid;
  width: 28px;
  height: 28px;
  flex: 0 0 auto;
  place-items: center;
  border: 1px solid var(--border-subtle);
  border-radius: 6px;
  color: var(--text-secondary);
}

.session-document pre,
.session-block-content,
.session-unknown {
  overflow: auto;
  max-height: 360px;
  padding: 10px;
  border: 1px solid var(--border-subtle);
  border-radius: 6px;
  background: var(--surface-raised);
  white-space: pre-wrap;
}

.session-link {
  color: var(--text-link);
  text-decoration: underline;
}

.session-unknown {
  font-size: 11px;
}
</style>
