<script setup lang="ts">
import { onBeforeUnmount, nextTick, ref, watch } from 'vue'
import { basicSetup } from 'codemirror'
import { javascript } from '@codemirror/lang-javascript'
import { EditorView } from '@codemirror/view'
import { githubDarkInit } from '@uiw/codemirror-theme-github'
import { tags } from '@lezer/highlight'

const githubDarkWithYellowOperators = githubDarkInit({
  styles: [{ tag: tags.operator, color: '#e3b341' }],
})

const props = defineProps<{
  modelValue: string
  open: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [value: string]
}>()

const host = ref<HTMLDivElement | null>(null)
let editor: EditorView | null = null
let mountFrame: number | null = null

function mountEditor() {
  mountFrame = null
  if (!props.open || !host.value || editor) return

  editor = new EditorView({
    doc: props.modelValue,
    extensions: [
      basicSetup,
      githubDarkWithYellowOperators,
      javascript({ typescript: true }),
      EditorView.updateListener.of(({ docChanged, state }) => {
        if (docChanged) emit('update:modelValue', state.doc.toString())
      }),
    ],
    parent: host.value,
  })
  editor.focus()
}

function destroyEditor() {
  if (mountFrame !== null) {
    cancelAnimationFrame(mountFrame)
    mountFrame = null
  }
  editor?.destroy()
  editor = null
}

watch(() => props.open, async (isOpen) => {
  if (!isOpen) {
    destroyEditor()
    return
  }

  await nextTick()
  if (props.open && mountFrame === null) {
    mountFrame = requestAnimationFrame(mountEditor)
  }
}, { flush: 'post' })

watch(() => props.modelValue, (value) => {
  if (!editor) return
  const currentValue = editor.state.doc.toString()
  if (currentValue === value) return

  editor.dispatch({
    changes: { from: 0, to: editor.state.doc.length, insert: value },
  })
})

onBeforeUnmount(destroyEditor)
</script>

<template>
  <div ref="host" class="strategy-code-editor" aria-label="Strategy code editor"></div>
</template>

<style scoped>
.strategy-code-editor {
  min-height: min(65vh, 600px);
  overflow: auto;
  border: 1px solid var(--ui-border-accented);
  border-radius: 5px;
  background: #0d1117;
}

.strategy-code-editor :deep(.cm-editor) {
  min-height: min(65vh, 600px);
  max-height: min(70vh, 640px);
  font-size: var(--text-chart-legend);
}

.strategy-code-editor :deep(.cm-editor.cm-focused) {
  outline: 1px solid var(--ui-border-inverted);
}

.strategy-code-editor :deep(.cm-scroller) {
  font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
  line-height: 1.65;
  tab-size: 2;
}
</style>
