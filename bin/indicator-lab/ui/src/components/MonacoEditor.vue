<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api.js'
import 'monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution.js'
import 'monaco-editor/esm/vs/language/typescript/monaco.contribution.js'
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker.js?worker'
import TypeScriptWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker.js?worker'

const props = defineProps<{
  modelValue: string
  quickEditApply: { source: string; id: number } | null
  status: string
  errors: string[]
}>()

const emit = defineEmits<{
  'update:modelValue': [value: string]
  save: []
  import: [source: string]
}>()

const editorElement = ref<HTMLElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const fileImportError = ref('')
let editor: monaco.editor.IStandaloneCodeEditor | undefined
let contentSubscription: monaco.IDisposable | undefined
let saveAction: monaco.IDisposable | undefined

function openImport(): void {
  fileInput.value?.click()
}

function themeColor(token: string): string {
  if (!editorElement.value) return ''
  return getComputedStyle(editorElement.value).getPropertyValue(token).trim()
}

function themeColorWithAlpha(token: string, alpha: string): string {
  const color = themeColor(token)
  return /^#[\da-f]{6}$/i.test(color) ? `${color}${alpha}` : color
}

defineExpose({ openImport })

async function importFile(event: Event): Promise<void> {
  const input = event.target
  if (!(input instanceof HTMLInputElement)) return

  const file = input.files?.[0]
  input.value = ''
  fileImportError.value = ''
  if (!file) return
  if (!file.name.toLowerCase().endsWith('.ts')) {
    fileImportError.value = 'Choose a .ts file to import.'
    return
  }

  try {
    const contents = await file.arrayBuffer()
    emit('import', new TextDecoder('utf-8', { fatal: true }).decode(contents))
  } catch (error) {
    fileImportError.value =
      error instanceof TypeError
        ? 'The selected file is not valid UTF-8.'
        : error instanceof Error
          ? `Could not read the file: ${error.message}`
          : 'Could not read the file.'
  }
}

const monacoEnvironment = self as typeof self & {
  MonacoEnvironment?: monaco.Environment
}

monacoEnvironment.MonacoEnvironment = {
  getWorker: (_workerId, label) =>
    label === 'typescript' || label === 'javascript'
      ? new TypeScriptWorker()
      : new EditorWorker(),
}

onMounted(() => {
  if (!editorElement.value) return

  monaco.editor.defineTheme('indicator-matte-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': themeColor('--workspace-background'),
      'editor.foreground': themeColor('--text-primary'),
      'editorCursor.foreground': themeColor('--accent'),
      'editor.lineHighlightBackground': themeColor('--surface-raised'),
      'editor.selectionBackground': themeColor('--ui-border-accented'),
      'editor.inactiveSelectionBackground': themeColor('--ui-border-muted'),
      'editorLineNumber.foreground': themeColor('--ui-text-dimmed'),
      'editorLineNumber.activeForeground': themeColor('--ui-text-toned'),
      'editorGutter.background': themeColor('--workspace-background'),
      'editorIndentGuide.background1': themeColor('--ui-border-muted'),
      'editorIndentGuide.activeBackground1': themeColor('--ui-border-accented'),
      'editorWidget.background': themeColor('--surface-raised'),
      'editorWidget.border': themeColor('--ui-border-accented'),
      'scrollbarSlider.background': themeColorWithAlpha('--ui-color-neutral-500', '66'),
      'scrollbarSlider.hoverBackground': themeColorWithAlpha('--ui-color-neutral-400', '66'),
      'scrollbarSlider.activeBackground': themeColorWithAlpha('--ui-color-neutral-300', '66'),
    },
  })

  editor = monaco.editor.create(editorElement.value, {
    value: props.modelValue,
    language: 'typescript',
    theme: 'indicator-matte-dark',
    automaticLayout: true,
    minimap: { enabled: false },
    fontSize: 14,
    lineHeight: 22,
    padding: { top: 18 },
    scrollBeyondLastLine: false,
    roundedSelection: false,
  })

  contentSubscription = editor.onDidChangeModelContent(() => {
    emit('update:modelValue', editor?.getValue() ?? '')
  })

  saveAction = editor.addAction({
    id: 'indicator-agent.save-source',
    label: 'Save script to server',
    keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
    run: () => emit('save'),
  })
})

watch(
  () => props.modelValue,
  (value) => {
    if (editor && editor.getValue() !== value) editor.setValue(value)
  },
)

watch(
  () => props.quickEditApply,
  (request) => {
    if (!editor || !request || editor.getValue() === request.source) return
    const model = editor.getModel()
    if (!model) return

    editor.pushUndoStop()
    editor.executeEdits('indicator-agent-quick-edit', [
      {
        range: model.getFullModelRange(),
        text: request.source,
        forceMoveMarkers: true,
      },
    ])
    editor.pushUndoStop()
  },
)

onBeforeUnmount(() => {
  contentSubscription?.dispose()
  saveAction?.dispose()
  editor?.dispose()
})
</script>

<template>
  <section class="editor-panel" aria-label="Code editor">
    <input
      ref="fileInput"
      class="file-input"
      type="file"
      accept=".ts,text/typescript"
      aria-label="Choose a TypeScript contract file"
      @change="importFile"
    >
    <div ref="editorElement" class="editor-surface"></div>
    <footer
      v-if="status || errors.length > 0 || fileImportError"
      class="editor-status"
      :class="{ 'editor-status--error': errors.length > 0 || !!fileImportError }"
      :role="errors.length > 0 || fileImportError ? 'alert' : 'status'"
      aria-live="polite"
    >
      <p v-if="status">{{ status }}</p>
      <p v-if="fileImportError">{{ fileImportError }}</p>
      <ul v-if="errors.length > 0">
        <li v-for="(error, index) in errors" :key="`${index}-${error}`">
          {{ error }}
        </li>
      </ul>
    </footer>
  </section>
</template>

<style scoped>
.editor-panel {
  display: flex;
  flex: 1 1 0;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
  border-right: 1px solid var(--border-subtle);
  background: var(--workspace-background);
}

.editor-surface {
  width: 100%;
  min-height: 0;
  flex: 1;
}

.file-input {
  display: none;
}

.editor-status {
  flex: 0 0 auto;
  max-height: 120px;
  overflow: auto;
  padding: 8px 14px;
  border-top: 1px solid var(--border-subtle);
  background: var(--surface-raised);
  color: var(--status-success);
  font-size: 12px;
}

.editor-status p {
  margin: 0;
}

.editor-status ul {
  margin: 4px 0 0;
  padding-left: 18px;
}

.editor-status--error {
  color: var(--status-error);
}

@media (max-width: 760px) {
  .editor-panel {
    min-height: 440px;
    border-right: 0;
    border-bottom: 1px solid var(--border-subtle);
  }
}

</style>
