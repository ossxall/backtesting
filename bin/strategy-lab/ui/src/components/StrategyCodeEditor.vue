<script setup lang="ts">
import { computed, onBeforeUnmount, nextTick, ref, watch } from 'vue'
import { basicSetup } from 'codemirror'
import { javascript } from '@codemirror/lang-javascript'
import { syntaxTree } from '@codemirror/language'
import { StateEffect } from '@codemirror/state'
import type { SyntaxNode } from '@lezer/common'
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view'
import { githubDarkInit } from '@uiw/codemirror-theme-github'
import { tags } from '@lezer/highlight'
import { autocompletion, type Completion } from '@codemirror/autocomplete'
import { lintGutter, setDiagnostics, type Diagnostic } from '@codemirror/lint'
import {
  isCurrentStrategyValidation,
  validateStrategy,
  type StrategyDiagnostic,
} from '../services/strategyValidation'

const githubDarkWithYellowOperators = githubDarkInit({
  styles: [{ tag: tags.operator, color: '#e3b341' }],
})
const refreshHandlerSuggestion = StateEffect.define<void>()

const props = defineProps<{
  modelValue: string
  open: boolean
  timeframes: string[]
  indicators: Record<string, string[]>
  codeIds: Record<string, string[]>
}>()

const emit = defineEmits<{
  'update:modelValue': [value: string]
}>()

const host = ref<HTMLDivElement | null>(null)
let editor: EditorView | null = null
let mountFrame: number | null = null
let validationTimer: number | undefined
let validationController: AbortController | null = null
let validationRevision = 0
const validationStatus = ref<'idle' | 'validating' | 'valid' | 'invalid' | 'unavailable'>('idle')
const diagnostics = ref<StrategyDiagnostic[]>([])
const diagnosticsTruncated = ref(false)
const validationMessage = ref('')
const validationContextKey = computed(() => JSON.stringify({
  timeframes: props.timeframes,
  indicators: props.indicators,
}))
const statusLabel = computed(() => ({
  idle: props.timeframes.length ? 'Waiting for code' : 'Select a timeframe to validate',
  validating: 'Validating…',
  valid: 'Code is valid',
  invalid: 'Code has errors',
  unavailable: 'Validation unavailable',
}[validationStatus.value]))

type HandlerSuggestion = {
  timeframe: string
  source: string
  insertAt: number
  insertText: string
  cursorOffset: number
}

function findHandlerSuggestion(view: EditorView): HandlerSuggestion | null {
  const tree = syntaxTree(view.state)
  let hasParseError = false
  const foundObject: { value: SyntaxNode | null } = { value: null }
  tree.iterate({
    enter(node) {
      if (node.type.isError) hasParseError = true
      if (
        node.name !== 'VariableDefinition' ||
        view.state.doc.sliceString(node.from, node.to) !== 'onTimeframeClose'
      ) return
      const declaration = node.node.parent
      if (
        !declaration ||
        declaration.name !== 'VariableDeclaration' ||
        declaration.parent?.name !== 'Script'
      ) return
      for (let child = declaration.firstChild; child; child = child.nextSibling) {
        if (child.name === 'ObjectExpression') foundObject.value = child
      }
    },
  })
  const object = foundObject.value
  if (hasParseError || !object || !props.timeframes.length) return null

  const close = object.lastChild
  const open = object.firstChild
  if (
    !open ||
    open.name !== '{' ||
    !close ||
    close.name !== '}' ||
    view.state.doc.sliceString(close.from, close.to) !== '}'
  ) return null

  const knownTimeframes = new Set<string>()
  let lastProperty: typeof object.firstChild = null
  let hasTrailingComma = false
  for (let child = open.nextSibling; child && child !== close; child = child.nextSibling) {
    if (child.name === 'Property') {
      let key = child.firstChild
      while (key && key.name !== 'String') key = key.nextSibling
      if (!key) return null
      const raw = view.state.doc.sliceString(key.from, key.to)
      if (raw.length < 2 || (raw[0] !== '"' && raw[0] !== "'")) return null
      const timeframe = raw.slice(1, -1)
      if (!props.timeframes.includes(timeframe)) return null
      knownTimeframes.add(timeframe)
      lastProperty = child
      hasTrailingComma = false
    } else if (child.name === ',') {
      if (lastProperty) hasTrailingComma = true
    } else if (
      child.name === 'Comment' ||
      child.name === 'BlockComment' ||
      child.name === 'LineComment'
    ) {
      // Avoid placing a comma or handler across comments whose position may
      // change the meaning of the insertion.
      return null
    } else if (child.name.trim()) {
      return null
    }
  }

  const timeframe = props.timeframes.find((candidate) => !knownTimeframes.has(candidate))
  if (!timeframe) return null
  const quotedTimeframe = JSON.stringify(timeframe)
  const handler = `${quotedTimeframe}: ({ indicators }) => {\n`
  const cursorSuffix = '  '
  const comment = '// Write strategy logic here.'
  const closeLine = view.state.doc.lineAt(close.from)

  if (!lastProperty) {
    const afterOpen = view.state.doc.sliceString(open.to, close.from)
    const multiline = afterOpen.includes('\n')
    const baseIndent = leadingWhitespace(closeLine.text)
    const propertyIndent = multiline ? `${baseIndent}  ` : ''
    const insertText = multiline
      ? `${propertyIndent}${handler}${propertyIndent}${cursorSuffix}${comment}\n${propertyIndent}},\n`
      : `${handler}${cursorSuffix}${comment}\n},`
    return {
      timeframe,
      source: view.state.doc.toString(),
      insertAt: multiline ? closeLine.from : close.from,
      insertText,
      cursorOffset: multiline
        ? propertyIndent.length + handler.length + propertyIndent.length + cursorSuffix.length
        : handler.length + cursorSuffix.length,
    }
  }

  const lastLine = view.state.doc.lineAt(lastProperty.from)
  const propertyIndent = leadingWhitespace(lastLine.text)
  const multiline = closeLine.number > lastLine.number
  const insertAt = hasTrailingComma
    ? lastProperty.nextSibling?.name === ',' ? lastProperty.nextSibling.to : lastProperty.to
    : lastProperty.to
  const insertionPrefix = multiline
    ? `${hasTrailingComma ? '\n' : ',\n'}${propertyIndent}`
    : `${hasTrailingComma ? ' ' : ', '}`
  const cursorStart = multiline
    ? insertionPrefix.length + handler.length + propertyIndent.length + cursorSuffix.length
    : insertionPrefix.length + handler.replaceAll('\n', ' ').length
      + propertyIndent.length + cursorSuffix.length
  const inlineComment = '/* Write strategy logic here. */'
  const nextHandler = multiline
    ? `${handler}${propertyIndent}${cursorSuffix}${comment}\n${propertyIndent}},`
    : `${handler.replaceAll('\n', ' ')}${propertyIndent}${cursorSuffix}${inlineComment} },`
  const insertText = `${insertionPrefix}${nextHandler}`
  return {
    timeframe,
    source: view.state.doc.toString(),
    insertAt,
    insertText,
    cursorOffset: cursorStart,
  }
}

function leadingWhitespace(line: string): string {
  let end = 0
  while (end < line.length && (line[end] === ' ' || line[end] === '\t')) end += 1
  return line.slice(0, end)
}

function handlerTimeframeAt(state: EditorView['state'], position: number): string | undefined {
  const result: { timeframe?: string } = {}
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name !== 'Property' || position < node.from || position > node.to) return
      const object = node.node.parent
      const declaration = object?.name === 'ObjectExpression' ? object.parent : null
      if (
        !declaration ||
        declaration.name !== 'VariableDeclaration' ||
        declaration.parent?.name !== 'Script'
      ) return
      const name = declaration.firstChild?.nextSibling
      if (!name || state.doc.sliceString(name.from, name.to) !== 'onTimeframeClose') return
      let key = node.node.firstChild
      while (key && key.name !== 'String') key = key.nextSibling
      if (!key) return
      const raw = state.doc.sliceString(key.from, key.to)
      if (raw.length >= 2 && (raw[0] === '"' || raw[0] === "'")) {
        result.timeframe = raw.slice(1, -1)
      }
    },
  })
  return result.timeframe
}

class HandlerSuggestionWidget extends WidgetType {
  constructor(private readonly suggestion: HandlerSuggestion) {
    super()
  }

  eq(other: HandlerSuggestionWidget) {
    return this.suggestion.source === other.suggestion.source &&
      this.suggestion.timeframe === other.suggestion.timeframe
  }

  toDOM(view: EditorView) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'handler-suggestion'
    button.setAttribute('aria-label', `Add ${this.suggestion.timeframe} timeframe handler`)
    const preview = document.createElement('code')
    preview.textContent = `${this.suggestion.timeframe}: ({ indicators }) => { … }`
    const action = document.createElement('span')
    action.textContent = 'Add'
    button.append(preview, action)
    button.addEventListener('mousedown', (event) => event.preventDefault())
    button.addEventListener('click', () => {
      if (view.state.doc.toString() !== this.suggestion.source) return
      const current = findHandlerSuggestion(view)
      if (!current || current.timeframe !== this.suggestion.timeframe) return
      const cursor = current.insertAt + current.cursorOffset
      view.dispatch({
        changes: {
          from: current.insertAt,
          insert: current.insertText,
        },
        selection: { anchor: cursor },
        userEvent: 'input.complete',
      })
      view.focus()
    })
    return button
  }

  ignoreEvent() {
    return true
  }
}

function handlerSuggestionExtension() {
  return ViewPlugin.fromClass(class {
    decorations: DecorationSet

    constructor(view: EditorView) {
      this.decorations = this.build(view)
    }

    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.viewportChanged ||
        update.transactions.some((transaction) =>
          transaction.effects.some((effect) => effect.is(refreshHandlerSuggestion))
        )
      ) {
        this.decorations = this.build(update.view)
      }
    }

    build(view: EditorView): DecorationSet {
      const suggestion = findHandlerSuggestion(view)
      if (!suggestion) return Decoration.none
      return Decoration.set([
        Decoration.widget({
          widget: new HandlerSuggestionWidget(suggestion),
          side: 1,
          block: true,
        }).range(suggestion.insertAt),
      ])
    }
  }, {
    decorations: (plugin) => plugin.decorations,
  })
}

function suggestions(context: import('@codemirror/autocomplete').CompletionContext): Completion[] {
  const timeframe = handlerTimeframeAt(context.state, context.pos)
  const codeIds = timeframe
    ? props.codeIds[timeframe] ?? []
    : [...new Set(Object.values(props.codeIds).flat())]
  return [
    ...props.timeframes.map((timeframe) => ({
      label: JSON.stringify(timeframe),
      apply: JSON.stringify(timeframe),
      type: 'keyword',
      info: 'Selected timeframe',
    })),
    ...codeIds.map((codeId) => ({
      label: codeId,
      apply: JSON.stringify(codeId),
      type: 'variable',
      info: 'Published indicator codeId',
    })),
  ]
}

function clearValidation() {
  if (validationTimer !== undefined) {
    window.clearTimeout(validationTimer)
    validationTimer = undefined
  }
  validationController?.abort()
  validationController = null
  validationRevision += 1
}

function publishDiagnostics(items: readonly StrategyDiagnostic[]) {
  diagnostics.value = [...items]
  if (!editor) return
  const mapped: Diagnostic[] = items.map((item) => ({
    from: Math.min(editor!.state.doc.length, item.start),
    to: Math.min(editor!.state.doc.length, Math.max(item.start, item.end)),
    severity: item.severity === 'info' ? 'info' : item.severity,
    source: 'Strategy engine',
    message: item.message,
  }))
  editor.dispatch(setDiagnostics(editor.state, mapped))
}

function scheduleValidation() {
  clearValidation()
  diagnosticsTruncated.value = false
  validationMessage.value = ''
  publishDiagnostics([])
  if (!editor) return
  const source = editor.state.doc.toString()
  if (!source.trim() || props.timeframes.length === 0) {
    validationStatus.value = 'idle'
    return
  }

  const revision = validationRevision
  validationStatus.value = 'validating'
  validationTimer = window.setTimeout(() => {
    validationTimer = undefined
    void runValidation(revision, source)
  }, 400)
}

async function runValidation(revision: number, source: string) {
  const controller = new AbortController()
  validationController = controller
  const contextKey = validationContextKey.value
  const expected = { revision, source, contextKey }
  const isCurrent = () => isCurrentStrategyValidation(expected, {
    revision: validationRevision,
    source: editor?.state.doc.toString() ?? null,
    contextKey: validationContextKey.value,
  }, controller.signal)
  try {
    const result = await validateStrategy({
      source,
      timeframes: [...props.timeframes],
      indicators: JSON.parse(contextKey).indicators as Record<string, string[]>,
    }, controller.signal)
    if (!isCurrent()) return
    diagnosticsTruncated.value = result.diagnosticsTruncated === true
    publishDiagnostics(result.diagnostics)
    validationStatus.value = result.valid ? 'valid' : 'invalid'
  } catch (error) {
    if (!isCurrent()) return
    validationMessage.value = error instanceof Error ? error.message : 'Strategy validation is unavailable.'
    validationStatus.value = 'unavailable'
    publishDiagnostics([])
  } finally {
    if (validationController === controller) validationController = null
  }
}

function mountEditor() {
  mountFrame = null
  if (!props.open || !host.value || editor) return

  editor = new EditorView({
    doc: props.modelValue,
    extensions: [
      basicSetup,
      githubDarkWithYellowOperators,
      javascript({ typescript: true }),
      lintGutter(),
      handlerSuggestionExtension(),
      autocompletion({
        override: [(context) => {
          const word = context.matchBefore(/[\w$.-]*/)
          if (!word && !context.explicit) return null
          return {
            from: word?.from ?? context.pos,
            options: suggestions(context),
          }
        }],
      }),
      EditorView.updateListener.of(({ docChanged, state }) => {
        if (docChanged) {
          const source = state.doc.toString()
          emit('update:modelValue', source)
          scheduleValidation()
        }
      }),
    ],
    parent: host.value,
  })
  editor.focus()
  scheduleValidation()
}

function destroyEditor() {
  if (mountFrame !== null) {
    cancelAnimationFrame(mountFrame)
    mountFrame = null
  }
  clearValidation()
  validationStatus.value = 'idle'
  diagnostics.value = []
  diagnosticsTruncated.value = false
  editor?.destroy()
  editor = null
}

function focusDiagnostic(item: StrategyDiagnostic) {
  if (!editor) return
  editor.dispatch({
    selection: { anchor: item.start },
    effects: EditorView.scrollIntoView(item.start, { y: 'center' }),
  })
  editor.focus()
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

watch(validationContextKey, () => {
  if (!editor) return
  editor.dispatch({ effects: refreshHandlerSuggestion.of(undefined) })
  scheduleValidation()
})

onBeforeUnmount(destroyEditor)
</script>

<template>
  <div class="strategy-code-editor-shell">
    <div class="validation-status" :class="`validation-status--${validationStatus}`" role="status" aria-live="polite">
      <span class="validation-status-icon" aria-hidden="true">
        {{ validationStatus === 'valid' ? '✓' : validationStatus === 'invalid' ? '!' : validationStatus === 'unavailable' ? '×' : '·' }}
      </span>
      <span>{{ statusLabel }}</span>
      <small v-if="validationStatus === 'unavailable'">{{ validationMessage }}</small>
    </div>
    <div ref="host" class="strategy-code-editor" aria-label="Strategy code editor"></div>
    <section v-if="diagnostics.length || diagnosticsTruncated" class="diagnostic-list" aria-label="Strategy diagnostics">
      <p v-if="diagnosticsTruncated" class="diagnostic-truncated" role="status">
        Showing the first {{ diagnostics.length }} diagnostics.
      </p>
      <ul>
        <li v-for="(diagnostic, index) in diagnostics" :key="`${diagnostic.code}-${diagnostic.start}-${index}`">
          <button type="button" class="diagnostic-item" @click="focusDiagnostic(diagnostic)">
            <span class="diagnostic-severity" :class="`diagnostic-severity--${diagnostic.severity}`">
              {{ diagnostic.severity === 'error' ? 'Error' : diagnostic.severity === 'warning' ? 'Warning' : 'Info' }}
            </span>
            <span class="diagnostic-message">{{ diagnostic.message }}</span>
          </button>
        </li>
      </ul>
    </section>
  </div>
</template>

<style scoped>
.strategy-code-editor-shell {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 8px;
}

.validation-status {
  display: flex;
  min-height: 26px;
  align-items: center;
  gap: 7px;
  color: #aab4c0;
  font-size: 12px;
}

.validation-status-icon {
  display: grid;
  width: 17px;
  height: 17px;
  flex: 0 0 auto;
  place-items: center;
  border: 1px solid currentColor;
  border-radius: 50%;
  font-size: 11px;
  font-weight: 700;
}

.validation-status--valid { color: #3fb950; }
.validation-status--invalid { color: #f85149; }
.validation-status--unavailable { color: #d29922; }
.validation-status small { overflow: hidden; color: #d29922; text-overflow: ellipsis; white-space: nowrap; }

.strategy-code-editor {
  min-height: min(75vh, 720px);
  overflow: auto;
  border: 1px solid var(--ui-border-accented);
  border-radius: 5px;
  background: #0d1117;
}

.diagnostic-list {
  max-height: 150px;
  overflow: auto;
  border: 1px solid var(--ui-border-accented);
  border-radius: 5px;
  background: #0d1117;
  color: #e6edf3;
}

.diagnostic-list ul { margin: 0; padding: 3px; list-style: none; }
.diagnostic-truncated { margin: 7px 9px; color: #d29922; font-size: 11px; }
.diagnostic-item { display: flex; width: 100%; align-items: baseline; gap: 9px; padding: 5px 7px; border: 0; border-radius: 3px; background: transparent; color: inherit; text-align: left; cursor: pointer; }
.diagnostic-item:hover, .diagnostic-item:focus-visible { background: #21262d; outline: none; }
.diagnostic-severity { min-width: 52px; font-size: 10px; font-weight: 700; text-transform: uppercase; }
.diagnostic-severity--error { color: #ff7b72; }
.diagnostic-severity--warning { color: #e3b341; }
.diagnostic-severity--info { color: #79c0ff; }
.diagnostic-message { font-size: 11px; line-height: 1.45; }

.strategy-code-editor :deep(.handler-suggestion) {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  margin-left: 2ch;
  padding: 2px 6px;
  border: 0;
  border-left: 1px solid #30363d;
  background: transparent;
  color: #8b949e;
  font: inherit;
  opacity: .7;
  cursor: pointer;
}

.strategy-code-editor :deep(.handler-suggestion:hover),
.strategy-code-editor :deep(.handler-suggestion:focus-visible) {
  color: #c9d1d9;
  opacity: 1;
  outline: 1px solid #58a6ff;
}

.strategy-code-editor :deep(.handler-suggestion code) {
  color: inherit;
  font: inherit;
}

.strategy-code-editor :deep(.handler-suggestion span) {
  color: #79c0ff;
}

.strategy-code-editor :deep(.cm-editor) {
  min-height: min(75vh, 720px);
  max-height: min(80vh, 760px);
  font-size: var(--text-small);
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
