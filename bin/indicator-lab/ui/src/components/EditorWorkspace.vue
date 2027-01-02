<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useToast } from '@nuxt/ui/composables'
import type { ChartDocument } from 'open-charts/generator'
import {
  UserServiceError,
  userService,
  type ScriptRecord,
  type ScriptSummary,
} from '../services/user'
import {
  IndicatorsServiceError,
  publishIndicator,
} from '../services/indicators'
import MonacoEditor from './MonacoEditor.vue'
import PreviewPane from './PreviewPane.vue'

type IndicatorSeriesOutput = {
  kind: 'series'
  values: readonly (number | null)[]
}

type IndicatorOutputSchema = Readonly<Record<string, {
  kind: 'series'
  valueType: 'number'
  nullable: boolean
}>>

type IndicatorContractResult =
  | {
      schemaVersion: 1
      outputs: Readonly<Record<string, IndicatorSeriesOutput>>
      visual: ChartDocument | null
    }
  | {
      schemaVersion: 2 | 3
      outputSchema: IndicatorOutputSchema
      outputs: Readonly<Record<string, IndicatorSeriesOutput>>
      visual: ChartDocument | null
    }

type CompileResponse =
  | { ok: true; result: IndicatorContractResult }
  | { ok: false; errors: string[] }

type SaveState = 'empty' | 'saved' | 'unsaved' | 'saving' | 'error' | 'conflict'
type ScriptDialogMode = 'create' | 'rename'
type PendingDiscardAction =
  | { type: 'select-script'; scriptId: string }
  | { type: 'create-script'; copyCurrentSource: boolean }

const source = ref('')
const quickEditApply = ref<{ source: string; id: number } | null>(null)
const contractResult = ref<IndicatorContractResult | null>(null)
const compiledSource = ref<string | null>(null)
const isCompiling = ref(false)
const status = ref('Create a script to save source code to the server.')
const errors = ref<string[]>([])
const saveState = ref<SaveState>('empty')
const scripts = ref<ScriptSummary[]>([])
const selectedScriptId = ref('')
const isLoadingScripts = ref(true)
const isScriptBusy = ref(false)
const scriptError = ref('')
const isScriptDialogOpen = ref(false)
const isDeleteDialogOpen = ref(false)
const isDiscardChangesDialogOpen = ref(false)
const isPublishDialogOpen = ref(false)
const isPublishing = ref(false)
const publishCodeId = ref('')
const publishName = ref('')
const publishDescription = ref('')
const publishError = ref('')
const pendingDiscardAction = ref<PendingDiscardAction | null>(null)
const scriptDialogMode = ref<ScriptDialogMode>('create')
const scriptNameInput = ref('')
const scriptNameError = ref('')
const monacoEditor = ref<InstanceType<typeof MonacoEditor> | null>(null)
const toast = useToast()

const saveStatus = {
  empty: 'No script selected',
  saved: 'Saved',
  unsaved: 'Unsaved changes',
  saving: 'Saving…',
  error: 'Could not save',
  conflict: 'Save conflict',
}

const canCompile = computed(() => source.value.trim().length > 0)
const selectedScript = computed(() =>
  scripts.value.find((script) => script.id === selectedScriptId.value),
)
const scriptOptions = computed(() =>
  scripts.value.map((script) => ({ label: script.name, value: script.id })),
)
const isNameValid = computed(
  () => scriptNameInput.value.trim().length > 0 && scriptNameInput.value.trim().length <= 120,
)
const canPublish = computed(
  () =>
    compiledSource.value !== null &&
    compiledSource.value === source.value &&
    !isCompiling.value &&
    !isPublishing.value,
)
const isPublishNameValid = computed(
  () => publishName.value.trim().length > 0 && publishName.value.trim().length <= 120,
)
const isPublishCodeIdValid = computed(
  () =>
    publishCodeId.value.length <= 120 &&
    /^[A-Z](?:[A-Z0-9_]*[A-Z0-9])?(?![\s\S])/.test(publishCodeId.value),
)

let savedSource: string | null = null
let selectedRevision = 0
let savePromise: Promise<boolean> | undefined
let ignoreNextSourceChange = false
let pendingCreateSource = ''

onMounted(() => {
  void loadScripts()
})

watch(source, (value) => {
  if (ignoreNextSourceChange) {
    ignoreNextSourceChange = false
    return
  }
  if (!selectedScriptId.value) return
  saveState.value = value === savedSource ? 'saved' : 'unsaved'
})

async function loadScripts(): Promise<void> {
  isLoadingScripts.value = true
  scriptError.value = ''
  try {
    scripts.value = await userService.listScripts()
    if (scripts.value.length === 0) {
      setActiveScript(null)
      status.value = 'No scripts are saved yet. Create a script to save your source code.'
      return
    }

    const mostRecent = scripts.value[0]
    if (mostRecent) await loadScript(mostRecent.id)
  } catch (error) {
    scriptError.value = errorMessage(error)
    status.value = 'Could not load scripts from the user service.'
    saveState.value = 'error'
  } finally {
    isLoadingScripts.value = false
  }
}

async function loadScript(id: string): Promise<boolean> {
  isScriptBusy.value = true
  scriptError.value = ''
  try {
    const script = await userService.getScript(id)
    setActiveScript(script)
    status.value = `Loaded “${script.name}” from the server.`
    errors.value = []
    return true
  } catch (error) {
    scriptError.value = errorMessage(error)
    if (!selectedScriptId.value) {
      saveState.value = 'error'
    }
    return false
  } finally {
    isScriptBusy.value = false
  }
}

function setActiveScript(script: ScriptRecord | null): void {
  selectedScriptId.value = script?.id ?? ''
  selectedRevision = script?.revision ?? 0
  savedSource = script?.source ?? null
  if (source.value !== (script?.source ?? '')) {
    ignoreNextSourceChange = true
    source.value = script?.source ?? ''
    void nextTick(() => {
      ignoreNextSourceChange = false
    })
  }
  saveState.value = script ? 'saved' : 'empty'
}

async function handleScriptSelection(id: string | undefined): Promise<void> {
  if (!id || id === selectedScriptId.value || isScriptBusy.value) return
  if (source.value !== savedSource) {
    pendingDiscardAction.value = { type: 'select-script', scriptId: id }
    isDiscardChangesDialogOpen.value = true
    return
  }
  await loadScript(id)
}

function openCreateScript(copyCurrentSource = false): void {
  if (
    selectedScriptId.value &&
    source.value !== savedSource &&
    !copyCurrentSource
  ) {
    pendingDiscardAction.value = {
      type: 'create-script',
      copyCurrentSource,
    }
    isDiscardChangesDialogOpen.value = true
    return
  }
  configureCreateScript(copyCurrentSource)
}

function configureCreateScript(copyCurrentSource: boolean): void {
  scriptDialogMode.value = 'create'
  scriptNameInput.value = ''
  scriptNameError.value = ''
  scriptError.value = ''
  pendingCreateSource = copyCurrentSource || !selectedScriptId.value ? source.value : ''
  isScriptDialogOpen.value = true
}

async function confirmDiscardChanges(): Promise<void> {
  const action = pendingDiscardAction.value
  pendingDiscardAction.value = null
  isDiscardChangesDialogOpen.value = false
  if (!action) return

  if (action.type === 'select-script') {
    await loadScript(action.scriptId)
    return
  }
  configureCreateScript(action.copyCurrentSource)
}

function openRenameScript(): void {
  if (!selectedScript.value) return
  scriptDialogMode.value = 'rename'
  scriptNameInput.value = selectedScript.value.name
  scriptNameError.value = ''
  scriptError.value = ''
  isScriptDialogOpen.value = true
}

async function submitScriptDialog(): Promise<void> {
  const name = scriptNameInput.value.trim()
  if (!name || name.length > 120) {
    scriptNameError.value = 'Enter a script name between 1 and 120 characters.'
    return
  }

  isScriptBusy.value = true
  scriptNameError.value = ''
  scriptError.value = ''
  try {
    if (scriptDialogMode.value === 'create') {
      const created = await userService.createScript({ name, source: pendingCreateSource })
      upsertScript(created)
      setActiveScript(created)
      status.value = `Created “${created.name}”.`
    } else {
      const current = selectedScript.value
      if (!current) return
      const renamed = await userService.updateScript(current.id, {
        expectedRevision: selectedRevision,
        name,
      })
      upsertScript(renamed)
      selectedRevision = renamed.revision
      status.value = `Renamed script to “${renamed.name}”.`
    }
    isScriptDialogOpen.value = false
  } catch (error) {
    if (error instanceof UserServiceError && error.status === 409) {
      saveState.value = 'conflict'
    }
    scriptError.value = errorMessage(error)
  } finally {
    isScriptBusy.value = false
  }
}

async function deleteSelectedScript(): Promise<void> {
  const current = selectedScript.value
  if (!current || isScriptBusy.value) return

  isScriptBusy.value = true
  scriptError.value = ''
  try {
    await userService.deleteScript(current.id)
    scripts.value = scripts.value.filter((script) => script.id !== current.id)
    isDeleteDialogOpen.value = false
    if (scripts.value.length > 0) {
      const next = scripts.value[0]
      if (next) await loadScript(next.id)
    } else {
      setActiveScript(null)
      status.value = 'No scripts are saved yet. Create a script to save your source code.'
    }
  } catch (error) {
    scriptError.value = errorMessage(error)
  } finally {
    isScriptBusy.value = false
  }
}

function upsertScript(script: ScriptSummary): void {
  scripts.value = [script, ...scripts.value.filter((item) => item.id !== script.id)].sort(
    (first, second) => Date.parse(second.updatedAt) - Date.parse(first.updatedAt),
  )
}

function saveSource(): void {
  if (!selectedScriptId.value) {
    openCreateScript()
    return
  }
  void persistSource()
}

async function persistSource(): Promise<boolean> {
  if (!selectedScriptId.value) {
    saveState.value = 'empty'
    return true
  }

  if (savePromise) {
    const succeeded = await savePromise
    if (!succeeded) return false
    return source.value === savedSource ? true : persistSource()
  }
  if (source.value === savedSource && saveState.value === 'saved') return true

  const id = selectedScriptId.value
  const revision = selectedRevision
  const snapshot = source.value
  saveState.value = 'saving'
  scriptError.value = ''
  savePromise = (async () => {
    try {
      const updated = await userService.updateScript(id, {
        expectedRevision: revision,
        source: snapshot,
      })
      if (selectedScriptId.value === id) {
        selectedRevision = updated.revision
        savedSource = snapshot
        upsertScript(updated)
        if (source.value === snapshot) {
          saveState.value = 'saved'
          status.value = `Saved “${updated.name}” to the server.`
        } else {
          saveState.value = 'unsaved'
        }
      }
      return true
    } catch (error) {
      if (selectedScriptId.value === id) {
        saveState.value = error instanceof UserServiceError && error.status === 409
          ? 'conflict'
          : 'error'
        scriptError.value = errorMessage(error)
      }
      return false
    }
  })()

  const succeeded = await savePromise
  savePromise = undefined
  return succeeded
}

async function reloadSelectedScript(): Promise<void> {
  if (!selectedScriptId.value) return
  await loadScript(selectedScriptId.value)
}

function saveAsNewScript(): void {
  openCreateScript(true)
  scriptNameInput.value = selectedScript.value
    ? `${selectedScript.value.name} copy`
    : 'Script copy'
}

function importSource(importedSource: string): void {
  source.value = importedSource
  status.value = selectedScriptId.value
    ? 'Imported contract into the editor. The original file was not changed.'
    : 'Imported source is not saved yet. Create a named script to persist it.'
  errors.value = []
}

function downloadSource(): void {
  downloadTypeScript(source.value, 'contract.ts')
}

async function openPublishDialog(): Promise<void> {
  if (!canCompile.value || isCompiling.value || isPublishing.value) return

  const compiled = await compile()
  if (!compiled || !canPublish.value) return

  publishName.value = selectedScript.value?.name ?? ''
  publishCodeId.value = ''
  publishDescription.value = ''
  publishError.value = ''
  isPublishDialogOpen.value = true
}

async function submitPublish(): Promise<void> {
  const name = publishName.value.trim()
  const codeId = publishCodeId.value
  const description = publishDescription.value.trim()
  if (
    isPublishing.value ||
    !canCompile.value ||
    !isPublishCodeIdValid.value ||
    !name ||
    name.length > 120 ||
    description.length > 2_000
  ) {
    return
  }

  if (!canPublish.value) {
    publishError.value = ''
    const compiled = await compile()
    if (!compiled || !canPublish.value) {
      publishError.value =
        errors.value.join('\n') || 'Compile the current contract before publishing.'
      return
    }
  }

  isPublishing.value = true
  publishError.value = ''
  try {
    const published = await publishIndicator({
      codeId,
      name,
      description,
      contractTs: source.value,
    })
    toast.add({
      title: `Published “${published.name}” (${published.codeId}) to the indicator catalog.`,
      color: 'success',
    })
    isPublishDialogOpen.value = false
  } catch (error) {
    if (error instanceof IndicatorsServiceError && error.status === 409) {
      if (error.code === 'duplicate_name') {
        publishError.value = 'An indicator with this name is already published.'
      } else if (error.code === 'duplicate_code_id') {
        publishError.value = 'This codeId is already in use. Choose a unique codeId.'
      } else if (error.code === 'duplicate_hash') {
        publishError.value = 'This contract source is already published.'
      } else {
        publishError.value = 'An indicator with this name or source is already published.'
      }
    } else {
      publishError.value = errorMessage(error)
    }
  } finally {
    isPublishing.value = false
  }
}

function applyQuickEditSource(editedSource: string): void {
  quickEditApply.value = {
    source: editedSource,
    id: (quickEditApply.value?.id ?? 0) + 1,
  }
}

function downloadTypeScript(contents: string, fileName: string): void {
  const url = URL.createObjectURL(new Blob([contents], { type: 'text/typescript;charset=utf-8' }))
  const link = window.document.createElement('a')
  link.href = url
  link.download = fileName
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

async function compile(): Promise<boolean> {
  if (!canCompile.value || isCompiling.value) return false

  const sourceSnapshot = source.value
  isCompiling.value = true
  compiledSource.value = null
  status.value = 'Compiling contract…'
  errors.value = []

  try {
    const response = await fetch('/api/compile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: sourceSnapshot }),
    })
    const result = (await response.json()) as CompileResponse | { error: string }

    if (!response.ok) {
      const message = 'error' in result ? result.error : `Compiler returned HTTP ${response.status}.`
      throw new Error(message)
    }
    if (!('ok' in result)) throw new Error('Compiler returned an invalid response.')
    if (!result.ok) {
      errors.value = result.errors
      status.value = 'Compilation failed.'
      return false
    }

    contractResult.value = result.result
    compiledSource.value = sourceSnapshot
    if (source.value !== sourceSnapshot) {
      status.value = 'The source changed during compilation. Compile it again before publishing.'
      return false
    }
    status.value = 'Compiled successfully.'
    return true
  } catch (error) {
    status.value = 'Could not compile the contract.'
    errors.value = [errorMessage(error)]
    return false
  } finally {
    isCompiling.value = false
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
</script>

<template>
  <section class="workspace" aria-label="Code workspace">
    <div class="editor-column">
      <div class="script-manager" aria-label="Saved scripts">
        <div class="script-management">
          <template v-if="scripts.length > 0">
            <USelect
              :model-value="selectedScriptId"
              :items="scriptOptions"
              value-key="value"
              size="xs"
              color="neutral"
              :disabled="isLoadingScripts || isScriptBusy || saveState === 'saving'"
              aria-label="Select a saved script"
              class="script-select"
              @update:model-value="handleScriptSelection"
            />
            <div class="script-manager-actions">
              <UButton
                icon="i-lucide-plus"
                size="xs"
                color="neutral"
                variant="ghost"
                aria-label="Create a new script"
                title="Create a new script"
                :disabled="isScriptBusy || saveState === 'saving'"
                @click="openCreateScript()"
              />
              <UButton
                icon="i-lucide-pencil"
                size="xs"
                color="neutral"
                variant="ghost"
                aria-label="Rename selected script"
                title="Rename selected script"
                :disabled="!selectedScript || isScriptBusy || saveState === 'saving'"
                @click="openRenameScript"
              />
              <UButton
                icon="i-lucide-trash-2"
                size="xs"
                color="neutral"
                variant="ghost"
                aria-label="Delete selected script"
                title="Delete selected script"
                :disabled="!selectedScript || isScriptBusy || saveState === 'saving'"
                @click="isDeleteDialogOpen = true"
              />
            </div>
          </template>
          <template v-else>
            <p v-if="isLoadingScripts" class="script-manager-message" role="status">
              Loading saved scripts…
            </p>
            <p v-else class="script-manager-message">
              No saved scripts yet.
            </p>
            <UButton
              v-if="!isLoadingScripts"
              size="xs"
              color="neutral"
              variant="outline"
              :disabled="isScriptBusy"
              @click="openCreateScript()"
            >
              New Script
            </UButton>
            <UButton
              v-if="scriptError && !selectedScriptId"
              size="xs"
              color="neutral"
              variant="ghost"
              @click="void loadScripts()"
            >
              Retry
            </UButton>
          </template>
        </div>
        <div class="editor-toolbar-actions">
          <span
            class="toolbar-save-status"
            :class="`toolbar-save-status--${saveState}`"
            role="status"
            aria-live="polite"
          >
            {{ saveStatus[saveState] }}
          </span>
          <UButton
            icon="i-lucide-upload"
            size="xs"
            color="neutral"
            variant="outline"
            aria-label="Import a TypeScript contract"
            @click="monacoEditor?.openImport()"
          >
            <span class="toolbar-button-label">Import</span>
          </UButton>
          <UButton
            icon="i-lucide-download"
            size="xs"
            color="neutral"
            variant="outline"
            aria-label="Download current contract as a TypeScript file"
            :disabled="!source"
            @click="downloadSource"
          >
            <span class="toolbar-button-label">Download</span>
          </UButton>
          <UButton
            icon="i-lucide-save"
            size="xs"
            color="neutral"
            variant="outline"
            aria-label="Save script to server (Ctrl or Command + S)"
            :disabled="
              (selectedScriptId && saveState === 'saved') ||
              saveState === 'saving' ||
              saveState === 'conflict'
            "
            @click="saveSource"
          >
            <span class="toolbar-button-label">Save</span>
          </UButton>
          <USeparator
            orientation="vertical"
            decorative
            style="
              box-sizing: border-box;
              flex: 0 0 1px;
              width: 1px;
              height: 16px;
              border-left: 1px solid var(--ui-border-accented);
            "
          />
          <UButton
            icon="i-lucide-send"
            size="xs"
            color="neutral"
            variant="outline"
            aria-label="Compile and publish indicator"
            :loading="isCompiling"
            :disabled="!canCompile || isCompiling || isPublishing"
            @click="void openPublishDialog()"
          >
            <span class="toolbar-button-label">Publish</span>
          </UButton>
          <UButton
            icon="i-lucide-play"
            size="xs"
            color="neutral"
            variant="solid"
            aria-label="Run contract"
            :loading="isCompiling"
            :disabled="!canCompile || isCompiling"
            @click="compile"
          />
        </div>
      </div>
      <div v-if="scriptError" class="script-error" role="alert">
        <span>{{ scriptError }}</span>
        <template v-if="saveState === 'conflict' && selectedScriptId">
          <UButton size="xs" color="neutral" variant="outline" @click="void reloadSelectedScript()">
            Reload
          </UButton>
          <UButton size="xs" color="neutral" variant="outline" @click="saveAsNewScript">
            Save as new
          </UButton>
        </template>
        <UButton
          v-else-if="saveState === 'error' && selectedScriptId"
          size="xs"
          color="neutral"
          variant="outline"
          @click="saveSource"
        >
          Retry save
        </UButton>
      </div>
      <MonacoEditor
        ref="monacoEditor"
        v-model="source"
        :quick-edit-apply="quickEditApply"
        :status="status"
        :errors="errors"
        @save="saveSource"
        @import="importSource"
      />
    </div>
    <PreviewPane
      :document="contractResult?.visual ?? null"
      :source="source"
      @generated-source="source = $event"
      @apply-edit="applyQuickEditSource"
    />

    <UModal
      v-model:open="isPublishDialogOpen"
      class="publish-indicator-modal-content"
      title="Publish indicator"
      description="Publish the compiled contract to the ready-to-use indicator catalog."
    >
      <template #body>
        <div class="script-dialog-body">
          <UFormField class="w-full" label="Code ID" required>
            <UInput
              id="publish-indicator-code-id"
              v-model="publishCodeId"
              class="w-full"
              autofocus
              maxlength="120"
              placeholder="For example, RSI_WITH_EMA_9_V1"
              color="neutral"
              :aria-invalid="publishCodeId.length > 0 && !isPublishCodeIdValid"
            />
            <template #help>
              Permanent ID: uppercase letters, numbers, and underscores. Start with a
              letter; end with a letter or number. Functional changes need a new version
              (e.g. <code>_V2</code>).
            </template>
          </UFormField>
          <UFormField class="w-full" label="Indicator name" required>
            <UInput
              id="publish-indicator-name"
              v-model="publishName"
              class="w-full"
              autofocus
              maxlength="120"
              placeholder="For example, MACD"
              color="neutral"
              @keydown.enter="void submitPublish()"
            />
          </UFormField>
          <UFormField class="w-full" label="Description (optional)">
            <UTextarea
              id="publish-indicator-description"
              v-model="publishDescription"
              class="w-full"
              maxlength="2000"
              :rows="4"
              placeholder="Describe what this indicator calculates."
              color="neutral"
            />
          </UFormField>
          <p
            v-show="publishError"
            class="script-error-copy text-small"
            role="alert"
            aria-live="polite"
          >
            {{ publishError }}
          </p>
        </div>
      </template>
      <template #footer>
        <div class="script-dialog-actions">
          <UButton
            color="neutral"
            variant="outline"
            :disabled="isPublishing"
            @click="isPublishDialogOpen = false"
          >
            Cancel
          </UButton>
          <UButton
            color="neutral"
            :loading="isPublishing || isCompiling"
            :disabled="
              !isPublishNameValid ||
              !isPublishCodeIdValid ||
              publishDescription.length > 2000 ||
              !canCompile ||
              isPublishing ||
              isCompiling
            "
            @click="void submitPublish()"
          >
            Publish
          </UButton>
        </div>
      </template>
    </UModal>

    <UModal
      v-model:open="isScriptDialogOpen"
      :title="scriptDialogMode === 'create' ? 'Create a script' : 'Rename script'"
      :description="
        scriptDialogMode === 'create'
          ? 'Choose a unique name for this saved script.'
          : 'Choose a new name for this script.'
      "
    >
      <template #body>
        <div class="script-dialog-body">
          <label for="script-name">Script name</label>
          <UInput
            id="script-name"
            v-model="scriptNameInput"
            autofocus
            maxlength="120"
            placeholder="For example, RSI"
            color="neutral"
            @keydown.enter="void submitScriptDialog()"
          />
          <p v-if="scriptNameError" class="script-error-copy" role="alert">
            {{ scriptNameError }}
          </p>
          <p v-else-if="scriptError" class="script-error-copy" role="alert">
            {{ scriptError }}
          </p>
        </div>
      </template>
      <template #footer>
        <div class="script-dialog-actions">
          <UButton
            color="neutral"
            variant="outline"
            :disabled="isScriptBusy"
            @click="isScriptDialogOpen = false"
          >
            Cancel
          </UButton>
          <UButton
            color="neutral"
            :loading="isScriptBusy"
            :disabled="!isNameValid"
            @click="void submitScriptDialog()"
          >
            {{ scriptDialogMode === 'create' ? 'Create script' : 'Save name' }}
          </UButton>
        </div>
      </template>
    </UModal>

    <UModal
      v-model:open="isDeleteDialogOpen"
      title="Delete script?"
      description="This permanently removes the saved script from the server."
    >
      <template #body>
        <p class="delete-script-copy">
          Delete <strong>{{ selectedScript?.name }}</strong>? This action cannot be undone.
        </p>
        <p v-if="scriptError" class="script-error-copy" role="alert">{{ scriptError }}</p>
      </template>
      <template #footer>
        <div class="script-dialog-actions">
          <UButton
            color="neutral"
            variant="outline"
            :disabled="isScriptBusy"
            @click="isDeleteDialogOpen = false"
          >
            Cancel
          </UButton>
          <UButton
            color="error"
            :loading="isScriptBusy"
            :disabled="!selectedScript"
            @click="void deleteSelectedScript()"
          >
            Delete script
          </UButton>
        </div>
      </template>
    </UModal>

    <UModal
      v-model:open="isDiscardChangesDialogOpen"
      title="Discard unsaved changes?"
      description="Your edits have not been saved to the server."
    >
      <template #body>
        <p class="delete-script-copy">
          Continue without saving these changes?
        </p>
      </template>
      <template #footer>
        <div class="script-dialog-actions">
          <UButton
            color="neutral"
            variant="outline"
            @click="isDiscardChangesDialogOpen = false"
          >
            Keep editing
          </UButton>
          <UButton color="error" @click="void confirmDiscardChanges()">
            Discard changes
          </UButton>
        </div>
      </template>
    </UModal>
  </section>
</template>

<style scoped>
.workspace {
  display: grid;
  width: 100%;
  height: 100dvh;
  min-height: 0;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  border-radius: 0;
  background: var(--workspace-background);
  box-shadow:
    0 24px 60px rgb(0 0 0 / 24%),
    0 2px 8px rgb(0 0 0 / 16%);
}

.editor-column {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
  border-right: 1px solid var(--border-subtle);
}

.script-manager {
  display: flex;
  flex-wrap: wrap;
  min-height: 42px;
  flex: 0 0 auto;
  align-items: center;
  gap: 8px;
  padding: 5px 12px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--surface-raised);
}

.script-management {
  display: flex;
  min-width: 0;
  flex: 1 1 auto;
  align-items: center;
  gap: 8px;
}

.script-select {
  width: min(320px, 55%);
  min-width: 140px;
}

.script-manager-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

.editor-toolbar-actions {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}

.toolbar-save-status {
  color: var(--text-muted);
  font-size: 11px;
  white-space: nowrap;
}

.toolbar-save-status--unsaved,
.toolbar-save-status--conflict {
  color: var(--status-warning);
}

.toolbar-save-status--error {
  color: var(--status-error);
}

.script-manager-message {
  margin: 0;
  color: var(--text-muted);
  font-size: 11px;
}

.script-error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 7px 12px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--status-error-surface);
  color: var(--status-error);
  font-size: 11px;
}

.publish-success {
  margin: 0;
  padding: 7px 12px;
  border-bottom: 1px solid var(--border-subtle);
  color: var(--status-success);
}

.script-error > span {
  min-width: 0;
  flex: 1;
  overflow-wrap: anywhere;
}

.script-dialog-body {
  display: grid;
  gap: 8px;
}

.script-dialog-body label {
  color: var(--text-primary);
  font-size: 12px;
}

.script-error-copy,
.delete-script-copy {
  margin: 0;
  color: var(--status-error);
  font-size: 12px;
}

.delete-script-copy {
  color: var(--text-muted);
}

.delete-script-copy strong {
  color: var(--text-primary);
}

.script-dialog-actions {
  display: flex;
  width: 100%;
  justify-content: flex-end;
  gap: 8px;
}

@media (max-width: 760px) {
  .workspace {
    height: auto;
    min-height: 0;
    grid-template-columns: minmax(0, 1fr);
  }

  .editor-column {
    min-height: 480px;
    border-right: 0;
    border-bottom: 1px solid var(--border-subtle);
  }
}

@media (max-width: 520px) {
  .script-manager {
    gap: 4px;
    padding-inline: 8px;
  }

  .script-management,
  .editor-toolbar-actions {
    gap: 4px;
  }

  .toolbar-button-label {
    display: none;
  }
}

@media (max-width: 420px) {
  .toolbar-save-status {
    display: none;
  }
}
</style>

<style>
.publish-indicator-modal-content {
  box-sizing: border-box;
  width: min(42rem, calc(100vw - 2rem)) !important;
  max-width: min(42rem, calc(100vw - 2rem)) !important;
  height: min(32rem, calc(100dvh - 2rem)) !important;
  max-height: calc(100dvh - 2rem) !important;
  overflow-y: auto;
}
</style>
