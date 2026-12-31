<script setup lang="ts">
import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { computed } from 'vue'

const props = defineProps<{
  title: string
  content: string
  path?: string
}>()

const open = defineModel<boolean>('open', { required: true })
const emit = defineEmits<{
  afterLeave: []
}>()

function focusDrawerControl(event: Event): void {
  const drawer = event.target
  if (!(drawer instanceof HTMLElement)) return

  const closeButton =
    drawer.querySelector<HTMLElement>('[data-slot="close"]') ??
    drawer.querySelector<HTMLElement>('button:not([disabled])')
  closeButton?.focus()
}

const renderedMarkdown = computed(() =>
  DOMPurify.sanitize(marked.parse(props.content, { async: false }), {
    USE_PROFILES: { html: true },
    RETURN_TRUSTED_TYPE: false,
  }),
)
</script>

<template>
  <UDrawer
    v-model:open="open"
    class="markdown-artifact-drawer"
    direction="right"
    :overlay="false"
    :handle="false"
    close
    :title="title"
    description="Rendered Markdown artifact."
    :content="{ onOpenAutoFocus: focusDrawerControl }"
    :ui="{ content: 'markdown-artifact-drawer-content' }"
    @after:leave="emit('afterLeave')"
  >
    <template #body>
      <div class="markdown-artifact-drawer-body">
        <p v-if="path" class="markdown-artifact-path">{{ path }}</p>
        <article class="markdown-artifact-content" v-html="renderedMarkdown" />
      </div>
    </template>

    <template #footer>
      <div class="markdown-artifact-actions">
        <UButton color="neutral" variant="outline" @click="open = false">
          Close
        </UButton>
      </div>
    </template>
  </UDrawer>
</template>

<style>
.markdown-artifact-drawer-content {
  width: min(920px, 100vw) !important;
  max-width: 100vw !important;
  height: 100dvh;
}

.markdown-artifact-drawer-body {
  display: flex;
  min-width: 0;
  min-height: 0;
  height: 100%;
  flex-direction: column;
  gap: 12px;
}

.markdown-artifact-path {
  flex: 0 0 auto;
  overflow-wrap: anywhere;
  margin: 0;
  color: var(--text-muted);
  font: 11px/1.5 var(--font-mono);
}

.markdown-artifact-content {
  min-width: 0;
  overflow: auto;
  flex: 1;
  padding: 4px 8px 24px 2px;
  color: var(--text-primary);
  font-size: 13px;
  line-height: 1.7;
  overflow-wrap: anywhere;
}

.markdown-artifact-content :is(h1, h2, h3, h4, h5, h6) {
  margin: 1.5em 0 0.65em;
  color: var(--text-primary);
  font-weight: 650;
  line-height: 1.3;
}

.markdown-artifact-content h1 {
  margin-top: 0.25em;
  font-size: 1.8em;
}

.markdown-artifact-content h2 {
  padding-bottom: 0.35em;
  border-bottom: 1px solid var(--border-subtle);
  font-size: 1.4em;
}

.markdown-artifact-content h3 {
  font-size: 1.15em;
}

.markdown-artifact-content :is(p, ul, ol, blockquote, table, pre) {
  margin: 0 0 1em;
}

.markdown-artifact-content :is(ul, ol) {
  padding-left: 1.6em;
}

.markdown-artifact-content li + li {
  margin-top: 0.3em;
}

.markdown-artifact-content a {
  color: var(--text-link);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.markdown-artifact-content :is(code, pre) {
  font-family: var(--font-mono);
}

.markdown-artifact-content :not(pre) > code {
  padding: 0.12em 0.35em;
  border: 1px solid var(--border-subtle);
  border-radius: 4px;
  background: var(--surface-raised);
  font-size: 0.9em;
}

.markdown-artifact-content pre {
  overflow: auto;
  padding: 12px;
  border: 1px solid var(--border-subtle);
  border-radius: 7px;
  background: var(--surface-raised);
  font-size: 11px;
  line-height: 1.6;
}

.markdown-artifact-content pre code {
  white-space: pre;
}

.markdown-artifact-content blockquote {
  padding: 2px 0 2px 12px;
  border-left: 3px solid var(--border-subtle);
  color: var(--text-muted);
}

.markdown-artifact-content table {
  display: block;
  overflow-x: auto;
  width: max-content;
  max-width: 100%;
  border-collapse: collapse;
}

.markdown-artifact-content :is(th, td) {
  padding: 7px 10px;
  border: 1px solid var(--border-subtle);
  text-align: left;
  vertical-align: top;
}

.markdown-artifact-content th {
  background: var(--surface-raised);
  font-weight: 600;
}

.markdown-artifact-content hr {
  margin: 1.5em 0;
  border: 0;
  border-top: 1px solid var(--border-subtle);
}

.markdown-artifact-actions {
  display: flex;
  justify-content: flex-end;
}
</style>
