<script setup lang="ts">
import { useClipboard } from '@vueuse/core'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  agentService,
  type AgentMode,
  type AgentUiManifest,
  type SessionSnapshot,
  type SessionUpdate,
} from '../services/agent'
import {
  UserServiceError,
  userService,
  type AgentMessage,
  type ChatRecord,
  type ChatSummary,
  type SessionViewBlock,
} from '../services/user'
import DiffReviewDrawer from './DiffReviewDrawer.vue'
import MarkdownArtifactDrawer from './MarkdownArtifactDrawer.vue'
import SessionBlockRenderer from './SessionBlockRenderer.vue'

const PROMPT_HISTORY_STORAGE_KEY = 'indicator-agent.prompt-history.v1'
const PENDING_CHAT_MESSAGE_STORAGE_KEY = 'indicator-agent.pending-chat-message.v1'
const MAX_PROMPT_HISTORY = 50
const allowedSessionActions = ['load_source', 'apply_edit']

type ChatSaveState = 'saved' | 'unsaved' | 'saving' | 'error' | 'conflict'
type ChatRetryAction = 'list' | 'more' | 'create' | 'open' | 'save' | 'send' | 'delete' | 'reload' | 'resume'

interface PendingChatMessage {
  chatId: string
  message: AgentMessage
}

interface PendingAgentSend {
  chatId: string
  messageId: string
  mode: string
  inputs: Record<string, string>
}

interface ApiError {
  message?: string
}

interface SessionBlockAction {
  id: string
  label: string
}

interface DiffReview {
  before: string
  after: string
  applied: boolean
  canApply: boolean
  sourcePart?: AgentMessage['parts'][number]
}

interface MarkdownArtifact {
  title: string
  content: string
  path?: string
}

type AgentHealthStatus = 'checking' | 'healthy' | 'unavailable'

const input = ref('')
const mode = ref('')
const agentManifest = ref<AgentUiManifest | null>(null)
const promptHistory = ref<string[]>([])
const promptHistoryIndex = ref(-1)
const messages = ref<AgentMessage[]>([])
const chats = ref<ChatSummary[]>([])
const activeChatId = ref('')
const chatsNextOffset = ref<number | null>(null)
const isLoadingChats = ref(true)
const isLoadingMoreChats = ref(false)
const isChatActionBusy = ref(false)
const chatSaveState = ref<ChatSaveState>('saved')
const chatError = ref('')
const chatRetryAction = ref<ChatRetryAction>('list')
const deleteChatTarget = ref<ChatSummary | null>(null)
const isDeleteChatModalOpen = ref(false)
const isGeneratedCodeModalOpen = ref(false)
const pendingGeneratedSource = ref('')
const isHistoryOpen = ref(false)
const isHealthModalOpen = ref(false)
const isDiffReviewDrawerOpen = ref(false)
const diffReview = ref<DiffReview | null>(null)
const diffReviewError = ref('')
const diffReviewTrigger = ref<HTMLElement | null>(null)
const isMarkdownArtifactDrawerOpen = ref(false)
const markdownArtifact = ref<MarkdownArtifact | null>(null)
const markdownArtifactTrigger = ref<HTMLElement | null>(null)
const isStreaming = ref(false)
const isStopping = ref(false)
const isStopAvailable = ref(false)
const streamStatus = ref('')
const streamingMessageId = ref('')
const agentHealthStatus = ref<AgentHealthStatus>('checking')
const agentHealthLastCheckedAt = ref<number | null>(null)
const agentHealthError = ref('')
const { copy, copied } = useClipboard()
const props = defineProps<{
  contractSource: string
}>()
let activeRequest: AbortController | undefined
let activeRequestId = ''
let healthPollInterval: number | undefined
let healthRequest: AbortController | undefined
let promptHistorySaveTimer: number | undefined
let promptHistoryDraft = ''
let chatSaveTimer: number | undefined
let chatSavePromise: Promise<boolean> | undefined
let chatRevision = 0
let chatChangeVersion = 0
let savedChatVersion = 0
let failedChatId = ''
let pendingAgentSend: PendingAgentSend | undefined

const HEALTH_CHECK_INTERVAL_MS = 30_000
const HEALTH_CHECK_TIMEOUT_MS = 5_000

const selectedMode = computed(
  () => agentManifest.value?.composer.modes.find((item) => item.id === mode.value),
)

const modeItems = computed(() =>
  (agentManifest.value?.composer.modes ?? []).map((item) => ({
    label: item.label,
    value: item.id,
    disabled: !canResolveModeInputs(item),
  })),
)

const progressStageLabels = computed(
  () => new Map((agentManifest.value?.progressStages ?? []).map(({ id, label }) => [id, label])),
)

const agentHealthLabel = computed(() => {
  switch (agentHealthStatus.value) {
    case 'healthy':
      return 'Healthy'
    case 'unavailable':
      return 'Unavailable'
    default:
      return 'Checking'
  }
})

const agentHealthLastCheckedLabel = computed(() => {
  if (agentHealthLastCheckedAt.value === null) return 'Not checked yet'

  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(agentHealthLastCheckedAt.value)
})

const sortedChats = computed(() =>
  [...chats.value].sort(
    (first, second) => Date.parse(second.updatedAt) - Date.parse(first.updatedAt),
  ),
)

const displayMessages = computed<AgentMessage[]>(() => messages.value)
const diffReviewBefore = computed(() => diffReview.value?.before ?? '')
const diffReviewAfter = computed(() => diffReview.value?.after ?? '')
const diffReviewCanApply = computed(() => diffReview.value?.canApply ?? false)
const diffReviewIsApplied = computed(() => {
  const review = diffReview.value
  if (!review) return false

  if (review.sourcePart?.type === 'quick_edit') return review.sourcePart.applied
  if (review.sourcePart?.type === 'view') return review.sourcePart.block.applied === true
  return review.applied
})
const diffReviewIsStale = computed(() => {
  const review = diffReview.value
  return Boolean(
    review &&
      !diffReviewIsApplied.value &&
      props.contractSource !== review.before,
  )
})
const diffReviewCanReplace = computed(() => {
  const review = diffReview.value
  return Boolean(
    review &&
      review.canApply &&
      (diffReviewIsApplied.value || diffReviewIsStale.value) &&
      props.contractSource !== review.after,
  )
})
const diffReviewReplaceNeedsConfirmation = computed(() => {
  const review = diffReview.value
  return Boolean(
    review &&
      props.contractSource !== review.before &&
      props.contractSource !== review.after,
  )
})
const currentActivityPart = computed(() =>
  messages.value
    .find((message) => message.id === streamingMessageId.value)
    ?.parts.find((part) => part.type === 'activity'),
)

const chatSaveLabel = computed(() => {
  if (isLoadingChats.value) return 'Loading chats…'
  if (chatSaveState.value === 'saving') return 'Saving…'
  if (chatSaveState.value === 'unsaved') return 'Unsaved changes'
  if (chatSaveState.value === 'error') return 'Save failed'
  if (chatSaveState.value === 'conflict') return 'Save conflict'
  return activeChatId.value ? 'Saved' : 'No chat selected'
})

const messageActions = computed(() => [
  {
    label: copied.value ? 'Copied to clipboard' : 'Copy to clipboard',
    icon: copied.value ? 'i-lucide-copy-check' : 'i-lucide-copy',
    size: 'xs',
    onClick: (_event: MouseEvent, message: AgentMessage) => {
      void copy(getMessageContent(message))
    },
  },
])

const emit = defineEmits<{
  'generated-source': [source: string]
  'apply-edit': [source: string]
}>()

onMounted(() => {
  void loadAgentManifest()
  void loadChatHistory()
  restorePromptHistory()
  void checkAgentHealth()
  window.addEventListener('keydown', handleGlobalKeydown)
  window.addEventListener('pagehide', flushPromptHistorySave)
  window.addEventListener('pagehide', flushChatHistorySave)
  healthPollInterval = window.setInterval(() => {
    void checkAgentHealth()
  }, HEALTH_CHECK_INTERVAL_MS)
})

async function loadAgentManifest(): Promise<void> {
  try {
    const manifest = await agentService.getUiManifest()
    if (manifest.schemaVersion !== 1 || manifest.composer.modes.length === 0) {
      throw new Error('The agent returned an unsupported UI manifest.')
    }
    agentManifest.value = manifest
    if (!manifest.composer.modes.some((item) => item.id === mode.value)) {
      const defaultMode =
        manifest.composer.modes.find((item) => item.id === 'prototype') ??
        manifest.composer.modes[0]
      if (defaultMode) mode.value = defaultMode.id
    }
  } catch (error) {
    chatError.value = errorMessage(error)
  }
}

onBeforeUnmount(() => {
  if (!isStopping.value) activeRequest?.abort()
  if (healthPollInterval !== undefined) window.clearInterval(healthPollInterval)
  healthRequest?.abort()
  healthRequest = undefined
  window.removeEventListener('keydown', handleGlobalKeydown)
  window.removeEventListener('pagehide', flushPromptHistorySave)
  window.removeEventListener('pagehide', flushChatHistorySave)
  flushPromptHistorySave()
  if (chatSaveTimer !== undefined) window.clearTimeout(chatSaveTimer)
  if (activeChatId.value && chatChangeVersion !== savedChatVersion) void flushChatSave()
})

async function checkAgentHealth(): Promise<void> {
  healthRequest?.abort()
  const controller = new AbortController()
  healthRequest = controller
  agentHealthStatus.value = 'checking'
  agentHealthError.value = ''

  const timeoutId = window.setTimeout(() => controller.abort(), HEALTH_CHECK_TIMEOUT_MS)
  try {
    const response = await fetch('/api/agent/health', {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    })
    if (!response.ok) {
      throw new Error(`Health check returned HTTP ${response.status}.`)
    }
    if (healthRequest !== controller) return

    agentHealthStatus.value = 'healthy'
  } catch (error) {
    if (healthRequest !== controller) return

    agentHealthStatus.value = 'unavailable'
    agentHealthError.value = controller.signal.aborted
      ? 'The health check timed out.'
      : errorMessage(error)
  } finally {
    window.clearTimeout(timeoutId)
    if (healthRequest === controller) {
      agentHealthLastCheckedAt.value = Date.now()
      healthRequest = undefined
    }
  }
}

async function loadChatHistory(): Promise<void> {
  isLoadingChats.value = true
  chatError.value = ''
  try {
    const page = await userService.listChats()
    chats.value = page.items
    chatsNextOffset.value = page.nextOffset
    const pendingMessage = readPendingChatMessage()
    let pendingChatError: unknown
    if (pendingMessage) {
      const pendingChatSummary = page.items.find((chat) => chat.id === pendingMessage.chatId)
      if (pendingChatSummary) {
        await restoreChat(pendingChatSummary)
        return
      }

      try {
        const pendingChat = await userService.getChat(pendingMessage.chatId)
        upsertChat(pendingChat)
        activateChat(pendingChat)
        return
      } catch (error) {
        pendingChatError = error
      }
    }

    const latestChat = sortedChats.value[0]
    if (latestChat) await restoreChat(latestChat)
    else {
      activeChatId.value = ''
      messages.value = []
      chatSaveState.value = 'saved'
    }
    if (pendingChatError && pendingMessage) {
      setChatError(pendingChatError, 'open', pendingMessage.chatId)
    }
  } catch (error) {
    setChatError(error, 'list')
  } finally {
    isLoadingChats.value = false
  }
}

async function loadMoreChats(): Promise<void> {
  if (chatsNextOffset.value === null || isLoadingMoreChats.value) return
  isLoadingMoreChats.value = true
  chatError.value = ''
  try {
    const page = await userService.listChats(chatsNextOffset.value)
    chats.value = [...chats.value, ...page.items.filter(
      (item) => !chats.value.some((chat) => chat.id === item.id),
    )]
    chatsNextOffset.value = page.nextOffset
  } catch (error) {
    setChatError(error, 'more')
  } finally {
    isLoadingMoreChats.value = false
  }
}

async function createNewChat(): Promise<void> {
  if (isStreaming.value || isChatActionBusy.value || pendingAgentSend) return
  if (!(await flushChatSave())) return

  isChatActionBusy.value = true
  chatError.value = ''
  try {
    const chat = await userService.createChat()
    activateChat(chat)
    input.value = ''
    isHistoryOpen.value = false
  } catch (error) {
    setChatError(error, 'create')
  } finally {
    isChatActionBusy.value = false
  }
}

async function restoreChat(chat: ChatSummary): Promise<void> {
  if (
    isStreaming.value ||
    isChatActionBusy.value ||
    pendingAgentSend ||
    chat.id === activeChatId.value
  ) {
    isHistoryOpen.value = false
    return
  }
  if (!(await flushChatSave())) return

  isChatActionBusy.value = true
  chatError.value = ''
  try {
    activateChat(await userService.getChat(chat.id))
    input.value = ''
    isHistoryOpen.value = false
  } catch (error) {
    setChatError(error, 'open', chat.id)
  } finally {
    isChatActionBusy.value = false
  }
}

function activateChat(chat: ChatRecord): void {
  isMarkdownArtifactDrawerOpen.value = false
  markdownArtifact.value = null
  markdownArtifactTrigger.value = null
  activeChatId.value = chat.id
  chatRevision = chat.revision
  messages.value = [...chat.messages]
  chatChangeVersion = 0
  savedChatVersion = 0
  chatSaveState.value = 'saved'
  chatError.value = ''
  chatRetryAction.value = 'list'
  upsertChat(chat)

  const pendingMessage = readPendingChatMessage()
  if (pendingMessage?.chatId === chat.id) {
    if (chat.messages.some((message) => message.id === pendingMessage.message.id)) {
      clearPendingChatMessage(chat.id, chat.messages)
    } else {
      messages.value.push(pendingMessage.message)
      saveActiveChat()
    }
  }

  if (pendingAgentSend?.chatId === chat.id && messages.value.some(
    (message) => message.id === pendingAgentSend?.messageId,
  )) {
    chatRetryAction.value = 'send'
    chatError.value = 'The message is ready. Retry to save it and start the agent.'
  } else {
    void resumeActiveRun()
  }
}

function saveActiveChat(): void {
  const chat = chats.value.find((savedChat) => savedChat.id === activeChatId.value)
  if (!chat) return

  chat.updatedAt = new Date().toISOString()
  const firstUserMessage = messages.value.find((message) => message.role === 'user')
  if (firstUserMessage) {
    const firstText = firstUserMessage.parts
      .filter((part): part is Extract<(typeof firstUserMessage.parts)[number], { type: 'text' }> =>
        part.type === 'text',
      )
      .map((part) => part.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (firstText) {
      chat.title = firstText.length > 48 ? `${firstText.slice(0, 48).trimEnd()}…` : firstText
    }
  }
  chatChangeVersion += 1
  chatSaveState.value = 'unsaved'
  chatError.value = ''
  scheduleChatSave()
}

function readPendingChatMessage(): PendingChatMessage | null {
  try {
    const stored = localStorage.getItem(PENDING_CHAT_MESSAGE_STORAGE_KEY)
    if (!stored) return null

    const value: unknown = JSON.parse(stored)
    if (!value || typeof value !== 'object') return null
    const pending = value as { chatId?: unknown; message?: unknown }
    if (typeof pending.chatId !== 'string' || !pending.message || typeof pending.message !== 'object') {
      return null
    }

    const message = pending.message as Partial<AgentMessage>
    if (
      typeof message.id !== 'string' ||
      message.role !== 'user' ||
      !Array.isArray(message.parts) ||
      !message.parts.every(
        (part) =>
          part &&
          typeof part === 'object' &&
          part.type === 'text' &&
          typeof part.text === 'string',
      )
    ) {
      return null
    }

    return { chatId: pending.chatId, message: message as AgentMessage }
  } catch (error) {
    console.warn('Could not restore a pending chat message from local storage.', error)
    return null
  }
}

function persistPendingChatMessage(chatId: string, message: AgentMessage): void {
  try {
    localStorage.setItem(
      PENDING_CHAT_MESSAGE_STORAGE_KEY,
      JSON.stringify({ chatId, message } satisfies PendingChatMessage),
    )
  } catch (error) {
    console.warn('Could not preserve a pending chat message in local storage.', error)
  }
}

function clearPendingChatMessage(chatId: string, savedMessages: AgentMessage[]): void {
  const pendingMessage = readPendingChatMessage()
  if (
    pendingMessage?.chatId !== chatId ||
    !savedMessages.some((message) => message.id === pendingMessage.message.id)
  ) {
    return
  }

  try {
    localStorage.removeItem(PENDING_CHAT_MESSAGE_STORAGE_KEY)
  } catch (error) {
    console.warn('Could not clear the saved pending chat message from local storage.', error)
  }
}

function upsertChat(chat: ChatSummary): void {
  chats.value = [chat, ...chats.value.filter((savedChat) => savedChat.id !== chat.id)].sort(
    (first, second) => Date.parse(second.updatedAt) - Date.parse(first.updatedAt),
  )
}

function scheduleChatSave(): void {
  if (chatSaveTimer !== undefined) window.clearTimeout(chatSaveTimer)
  chatSaveTimer = window.setTimeout(() => {
    chatSaveTimer = undefined
    void flushChatSave()
  }, 600)
}

async function flushChatSave(): Promise<boolean> {
  if (chatSaveTimer !== undefined) window.clearTimeout(chatSaveTimer)
  chatSaveTimer = undefined
  if (!activeChatId.value || chatChangeVersion === savedChatVersion) return true

  if (chatSavePromise) {
    const succeeded = await chatSavePromise
    if (!succeeded) return false
    return chatChangeVersion === savedChatVersion ? true : flushChatSave()
  }

  const id = activeChatId.value
  const revision = chatRevision
  const version = chatChangeVersion
  const chat = chats.value.find((item) => item.id === id)
  if (!chat) return false
  const title = chat.title
  // Vue refs expose reactive proxies, which structuredClone cannot clone.
  const snapshot = JSON.parse(JSON.stringify(messages.value)) as AgentMessage[]
  chatError.value = ''
  chatSaveState.value = 'saving'

  chatSavePromise = (async () => {
    try {
      const saved = await userService.updateChat(id, {
        expectedRevision: revision,
        title,
        messages: snapshot,
      })
      if (activeChatId.value === id) {
        chatRevision = saved.revision
        savedChatVersion = version
        upsertChat(saved)
        chatSaveState.value = chatChangeVersion === version ? 'saved' : 'unsaved'
      }
      clearPendingChatMessage(id, snapshot)
      return true
    } catch (error) {
      if (activeChatId.value === id) {
        chatSaveState.value =
          error instanceof UserServiceError && error.status === 409 ? 'conflict' : 'error'
        setChatError(error, 'save')
      }
      return false
    }
  })()

  const succeeded = await chatSavePromise
  chatSavePromise = undefined
  if (!succeeded) return false
  if (activeChatId.value === id && chatChangeVersion !== savedChatVersion) {
    return flushChatSave()
  }
  return true
}

function flushChatHistorySave(): void {
  if (chatSaveTimer !== undefined) window.clearTimeout(chatSaveTimer)
  chatSaveTimer = undefined
  if (activeChatId.value && chatChangeVersion !== savedChatVersion) void flushChatSave()
}

function requestDeleteChat(chat: ChatSummary): void {
  deleteChatTarget.value = chat
  chatError.value = ''
  isDeleteChatModalOpen.value = true
}

async function confirmDeleteChat(): Promise<void> {
  const target = deleteChatTarget.value
  if (!target || isChatActionBusy.value || pendingAgentSend) return
  if (target.id === activeChatId.value && !(await flushChatSave())) return

  isChatActionBusy.value = true
  chatError.value = ''
  try {
    await userService.deleteChat(target.id)
    chats.value = chats.value.filter((chat) => chat.id !== target.id)
    isDeleteChatModalOpen.value = false
    isHistoryOpen.value = false
    if (activeChatId.value === target.id) {
      activeChatId.value = ''
      messages.value = []
      chatRevision = 0
      chatChangeVersion = 0
      savedChatVersion = 0
      const nextChat = sortedChats.value[0]
      if (nextChat) activateChat(await userService.getChat(nextChat.id))
      else chatSaveState.value = 'saved'
    }
  } catch (error) {
    setChatError(error, 'delete')
  } finally {
    isChatActionBusy.value = false
  }
}

async function reloadActiveChat(): Promise<void> {
  if (!activeChatId.value || isChatActionBusy.value) return
  isChatActionBusy.value = true
  try {
    activateChat(await userService.getChat(activeChatId.value))
  } catch (error) {
    setChatError(error, 'reload')
  } finally {
    isChatActionBusy.value = false
  }
}

function setChatError(error: unknown, action: ChatRetryAction, chatId = ''): void {
  chatError.value = errorMessage(error)
  chatRetryAction.value = action
  if (action === 'open') failedChatId = chatId
}

async function retryChatAction(): Promise<void> {
  switch (chatRetryAction.value) {
    case 'more':
      await loadMoreChats()
      break
    case 'create':
      await createNewChat()
      break
    case 'open': {
      const failedChat = chats.value.find((chat) => chat.id === failedChatId)
      if (failedChat) {
        await restoreChat(failedChat)
      } else if (failedChatId) {
        isChatActionBusy.value = true
        try {
          activateChat(await userService.getChat(failedChatId))
        } catch (error) {
          setChatError(error, 'open', failedChatId)
        } finally {
          isChatActionBusy.value = false
        }
      }
      break
    }
    case 'save':
      await flushChatSave()
      break
    case 'send': {
      const pendingSend = pendingAgentSend
      if (!pendingSend || isChatActionBusy.value) break

      isChatActionBusy.value = true
      try {
        if (!(await flushChatSave())) {
          chatRetryAction.value = 'send'
          break
        }
        pendingAgentSend = undefined
        await runAgentRequest(pendingSend.mode, pendingSend.inputs)
      } finally {
        isChatActionBusy.value = false
      }
      break
    }
    case 'delete':
      await confirmDeleteChat()
      break
    case 'reload':
      await reloadActiveChat()
      break
    case 'resume':
      await resumeActiveRun()
      break
    default:
      await loadChatHistory()
      break
  }
}

function restorePromptHistory(): void {
  try {
    const stored = localStorage.getItem(PROMPT_HISTORY_STORAGE_KEY)
    if (!stored) return

    const history: unknown = JSON.parse(stored)
    if (Array.isArray(history) && history.every((message) => typeof message === 'string')) {
      promptHistory.value = history.slice(-MAX_PROMPT_HISTORY)
    }
  } catch (error) {
    console.warn('Could not restore prompt history from local storage.', error)
  }
}

function recordPromptHistory(message: string): void {
  promptHistory.value = [...promptHistory.value, message].slice(-MAX_PROMPT_HISTORY)
  promptHistoryIndex.value = -1
  promptHistoryDraft = ''
  schedulePromptHistorySave()
}

function schedulePromptHistorySave(): void {
  if (promptHistorySaveTimer !== undefined) return

  promptHistorySaveTimer = window.setTimeout(() => {
    promptHistorySaveTimer = undefined
    persistPromptHistory()
  }, 0)
}

function flushPromptHistorySave(): void {
  if (promptHistorySaveTimer === undefined) return

  window.clearTimeout(promptHistorySaveTimer)
  promptHistorySaveTimer = undefined
  persistPromptHistory()
}

function persistPromptHistory(): void {
  try {
    localStorage.setItem(PROMPT_HISTORY_STORAGE_KEY, JSON.stringify(promptHistory.value))
  } catch (error) {
    console.warn('Could not save prompt history to local storage.', error)
  }
}

function handlePromptKeydown(event: KeyboardEvent): void {
  if (
    event.isComposing ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')
  ) {
    return
  }

  const textarea = event.target
  if (!(textarea instanceof HTMLTextAreaElement)) return

  if (event.key === 'ArrowUp') {
    if (promptHistory.value.length === 0) return
    if (
      promptHistoryIndex.value === -1 &&
      (textarea.selectionStart !== 0 || textarea.selectionEnd !== 0)
    ) {
      return
    }

    event.preventDefault()
    if (promptHistoryIndex.value === -1) {
      promptHistoryDraft = input.value
      promptHistoryIndex.value = promptHistory.value.length - 1
    } else {
      promptHistoryIndex.value = Math.max(0, promptHistoryIndex.value - 1)
    }
  } else {
    if (promptHistoryIndex.value === -1) return

    event.preventDefault()
    if (promptHistoryIndex.value === promptHistory.value.length - 1) {
      promptHistoryIndex.value = -1
      input.value = promptHistoryDraft
      promptHistoryDraft = ''
      setPromptCaret(textarea, input.value.length)
      return
    }

    promptHistoryIndex.value += 1
  }

  input.value = promptHistory.value[promptHistoryIndex.value] ?? ''
  setPromptCaret(textarea, input.value.length)
}

function handleGlobalKeydown(event: KeyboardEvent): void {
  if (
    event.key !== 'Escape' ||
    event.isComposing ||
    event.defaultPrevented ||
    isHistoryOpen.value ||
    isHealthModalOpen.value ||
    !isStreaming.value ||
    !isStopAvailable.value ||
    isStopping.value
  ) {
    return
  }

  event.preventDefault()
  void stopAgent()
}

function resetPromptHistoryNavigation(): void {
  if (promptHistoryIndex.value === -1) return

  promptHistoryIndex.value = -1
  promptHistoryDraft = ''
}

function setPromptCaret(textarea: HTMLTextAreaElement, position: number): void {
  requestAnimationFrame(() => {
    textarea.setSelectionRange(position, position)
  })
}

function getAgentConversation(): Array<{ role: AgentMessage['role']; content: string }> {
  return messages.value
    .map((message) => {
      const content = message.parts
        .filter(
          (part) =>
            part.type !== 'activity' &&
            !(part.type === 'view' && part.block.kind === 'progress'),
        )
        .map((part) => partToPlainText(part))
        .join('\n\n')
      return { role: message.role, content }
    })
    .filter((message) => message.role !== 'assistant' || message.content.trim().length > 0)
}

function getMessageContent(message: AgentMessage): string {
  return message.parts.map((part) => partToPlainText(part)).join('\n\n')
}

function partToPlainText(part: AgentMessage['parts'][number]): string {
  if (part.type === 'text') return part.text
  if (part.type === 'activity') {
    return [
      part.message,
      ...part.steps.map((step) => `${step.label ?? getProgressStageLabel(step.stage)}: ${step.message}`),
    ].join('\n')
  }
  if (part.type === 'timeline' || (part.type === 'view' && isSessionTimelineLink(part.block))) {
    return ''
  }
  return sessionBlockToText(partToViewBlock(part))
}

function isSessionTimelineLink(block: SessionViewBlock): boolean {
  return block.kind === 'link' && block.label === 'Open session timeline'
}

function sessionBlockToText(block: SessionViewBlock): string {
  const knownKinds = new Set(['progress', 'notice', 'document', 'artifact', 'diff', 'link'])
  if (!knownKinds.has(block.kind)) return JSON.stringify(block, null, 2)

  const fields = ['title', 'message', 'text', 'content', 'after', 'path', 'url']
  const values = fields.flatMap((field) => {
    const value = block[field]
    return typeof value === 'string' && value.trim() ? [value] : []
  })
  if (block.kind === 'progress' && Array.isArray(block.steps)) {
    for (const value of block.steps) {
      if (!value || typeof value !== 'object') continue
      const step = value as Record<string, unknown>
      const label =
        typeof step.label === 'string'
          ? step.label
          : typeof step.id === 'string'
            ? step.id
            : 'Progress'
      const message = typeof step.message === 'string' ? step.message : ''
      values.push(`${label}: ${message}`.trim())
    }
  }
  return values.join('\n')
}

function partToViewBlock(
  part: Exclude<AgentMessage['parts'][number], { type: 'text' | 'activity' | 'timeline' }>,
): SessionViewBlock {
  if (part.type === 'view') {
    if (part.block.kind !== 'diff') return part.block
    const before = typeof part.block.before === 'string' ? part.block.before : ''
    return {
      ...part.block,
      stale: part.block.applied !== true && props.contractSource !== before,
    }
  }
  if (part.type === 'indicator') {
    return {
      kind: 'artifact',
      title: 'Generated indicator',
      mediaType: 'text/typescript',
      content: part.source,
      actions: [{ id: 'load_source', label: 'Load into editor' }],
    }
  }
  if (part.type === 'specification') {
    return {
      kind: 'document',
      title: 'Technical specification',
      format: 'markdown',
      content: part.markdown,
      path: part.path,
    }
  }
  return {
    kind: 'diff',
    title: 'Quick Edit result',
    before: part.originalSource,
    after: part.source,
    applied: part.applied,
    stale: !part.applied && props.contractSource !== part.originalSource,
    actions: [
      { id: 'apply_edit', label: 'Review changes' },
    ],
  }
}

function activityProgressBlock(
  activity: Extract<AgentMessage['parts'][number], { type: 'activity' }>,
): SessionViewBlock {
  return {
    kind: 'progress',
    title: 'Session progress',
    steps: activity.steps.map((step) => ({
      id: step.stage,
      label: step.label ?? getProgressStageLabel(step.stage),
      status: step.status,
      message: step.message,
      ...(step.attempt !== undefined ? { attempt: step.attempt } : {}),
      ...(step.max_attempts !== undefined ? { maxAttempts: step.max_attempts } : {}),
    })),
  }
}

async function submitMessage(): Promise<void> {
  const text = input.value.trim()
  const submittedMode = selectedMode.value
  if (!text || isStreaming.value || pendingAgentSend || !submittedMode || !canResolveModeInputs(submittedMode)) {
    return
  }

  if (!activeChatId.value) await createNewChat()
  if (!activeChatId.value || !(await flushChatSave())) return

  const submittedInputs = resolveModeInputs(submittedMode)
  if (!submittedInputs) return
  const userMessage: AgentMessage = {
    id: crypto.randomUUID(),
    role: 'user',
    parts: [{ type: 'text', text }],
  }
  persistPendingChatMessage(activeChatId.value, userMessage)
  messages.value.push(userMessage)
  recordPromptHistory(text)
  input.value = ''

  pendingAgentSend = {
    chatId: activeChatId.value,
    messageId: userMessage.id,
    mode: submittedMode.id,
    inputs: submittedInputs,
  }
  isChatActionBusy.value = true
  saveActiveChat()

  let userMessageSaved = false
  try {
    userMessageSaved = await flushChatSave()
  } finally {
    isChatActionBusy.value = false
  }

  if (!userMessageSaved) {
    chatRetryAction.value = 'send'
    return
  }

  pendingAgentSend = undefined
  await runAgentRequest(submittedMode.id, submittedInputs)
}

function canResolveModeInputs(agentMode: AgentMode): boolean {
  return agentMode.inputs.every((item) => resolveAgentInput(item.source) !== undefined)
}

function resolveAgentInput(source: string): string | undefined {
  if (source === 'editor_source') {
    return props.contractSource.trim() ? props.contractSource : undefined
  }
  return undefined
}

function resolveModeInputs(agentMode: AgentMode): Record<string, string> | undefined {
  const inputs: Record<string, string> = {}
  for (const item of agentMode.inputs) {
    const value = resolveAgentInput(item.source)
    if (value === undefined) return undefined
    inputs[item.key] = value
  }
  return inputs
}

async function runAgentRequest(
  submittedMode: string,
  submittedInputs: Record<string, string>,
): Promise<void> {
  isStreaming.value = true
  isStopping.value = false
  isStopAvailable.value = false
  streamStatus.value = agentManifest.value?.composer.modes.find((item) => item.id === submittedMode)?.description
    ?? 'Starting the session…'
  streamingMessageId.value = crypto.randomUUID()
  const requestId = crypto.randomUUID()
  messages.value.push({
    id: streamingMessageId.value,
    role: 'assistant',
    parts: [{
      type: 'activity',
      message: streamStatus.value,
      steps: [],
      runId: requestId,
      lastSequence: 0,
      mode: submittedMode,
      inputs: submittedInputs,
    }],
  })
  saveActiveChat()
  activeRequestId = requestId
  if (!(await flushChatSave())) {
    chatError.value = 'The active session could not be saved before it started.'
    finishAgentTurn()
    return
  }

  await observeSessionRun(requestId, submittedMode, submittedInputs, true, 0)
}

async function resumeActiveRun(): Promise<void> {
  if (isStreaming.value || !activeChatId.value) return
  const activeMessage = [...messages.value].reverse().find(
    (message) =>
      message.role === 'assistant' &&
      message.parts.some((part) => part.type === 'activity' && Boolean(part.runId)),
  )
  const activity = activeMessage?.parts.find(
    (part): part is Extract<AgentMessage['parts'][number], { type: 'activity' }> =>
      part.type === 'activity' && Boolean(part.runId),
  )
  if (!activeMessage || !activity?.runId) return

  const runId = activity.runId
  streamingMessageId.value = activeMessage.id
  activeRequestId = runId
  isStreaming.value = true
  isStopAvailable.value = false
  streamStatus.value = activity.message
  try {
    const snapshot: SessionSnapshot | null = await agentService.getSession(runId)
    if (!snapshot) {
      activity.runId = undefined
      activity.mode = undefined
      activity.inputs = undefined
      appendAssistantMessage(
        'This session is no longer available. Start a new request to continue.',
      )
      finishAgentTurn()
      saveActiveChat()
      return
    }
    if (snapshot.schemaVersion !== 1 || snapshot.runId !== runId) {
      throw new Error('The agent returned an unsupported session snapshot.')
    }

    for (const event of snapshot.events) {
      if (event.sequence > (activity.lastSequence ?? 0)) applySessionUpdate(event)
    }

    const latestActivity = activeMessage.parts.find(
      (part): part is Extract<AgentMessage['parts'][number], { type: 'activity' }> =>
        part.type === 'activity',
    )
    if (!latestActivity?.runId || snapshot.status !== 'running') {
      if (latestActivity?.runId) {
        latestActivity.runId = undefined
        latestActivity.mode = undefined
        latestActivity.inputs = undefined
      }
      finishAgentTurn()
      saveActiveChat()
      return
    }

    await observeSessionRun(
      runId,
      undefined,
      {},
      false,
      latestActivity.lastSequence ?? snapshot.lastSequence,
    )
  } catch (error) {
    isStreaming.value = false
    isStopAvailable.value = false
    chatError.value = errorMessage(error)
    chatRetryAction.value = 'resume'
  }
}

async function observeSessionRun(
  runId: string,
  submittedMode: string | undefined,
  submittedInputs: Record<string, string>,
  start: boolean,
  afterSequence: number,
): Promise<void> {
  const request = new AbortController()
  activeRequest = request
  activeRequestId = runId
  isStreaming.value = true
  isStopping.value = false
  isStopAvailable.value = false

  try {
    const response = await fetch(
      start ? '/api/agent/chat' : agentService.eventsUrl(runId, afterSequence),
      {
        method: start ? 'POST' : 'GET',
        headers: start
          ? {
              accept: 'text/event-stream',
              'content-type': 'application/json',
            }
          : { accept: 'text/event-stream' },
        ...(start
          ? {
              body: JSON.stringify({
                request_id: runId,
                messages: getAgentConversation(),
                mode: submittedMode,
                inputs: submittedInputs,
              }),
            }
          : {}),
        signal: request.signal,
      },
    )

    if (!response.ok) {
      if (start && response.status === 409) {
        const existing = await agentService.getSession(runId)
        if (existing) {
          for (const event of existing.events) applySessionUpdate(event)
          const activity = findActivity(runId)
          if (existing.status === 'running' && activity?.runId) {
            await observeSessionRun(
              runId,
              activity.mode,
              activity.inputs ?? {},
              false,
              activity.lastSequence ?? existing.lastSequence,
            )
          } else if (activity?.runId) {
            activity.runId = undefined
            activity.mode = undefined
            activity.inputs = undefined
            saveActiveChat()
            finishAgentTurn()
          }
          return
        }
      }
      let message = `Agent returned HTTP ${response.status}.`
      try {
        const error = (await response.json()) as ApiError
        if (error.message) message = error.message
      } catch {
        // Keep the HTTP status message when the response is not JSON.
      }
      if (start) {
        const activity = findActivity(runId)
        if (activity) {
          activity.runId = undefined
          activity.mode = undefined
          activity.inputs = undefined
        }
        const latestUserMessage = [...messages.value]
          .reverse()
          .find((message) => message.role === 'user')
        if (latestUserMessage && submittedMode) {
          pendingAgentSend = {
            chatId: activeChatId.value,
            messageId: latestUserMessage.id,
            mode: submittedMode,
            inputs: submittedInputs,
          }
        }
        saveActiveChat()
      }
      throw new Error(message)
    }
    if (!response.body) throw new Error('Agent response did not include a session stream.')
    isStopAvailable.value = true

    await readServerSentEvents(response.body, applySessionUpdate)

    const stillActive = findActivity(runId)
    if (stillActive && !request.signal.aborted) {
      isStreaming.value = false
      isStopAvailable.value = false
      chatError.value = 'The session stream disconnected. Reconnect to continue watching it.'
      chatRetryAction.value = 'resume'
    }
  } catch (error) {
    if (request.signal.aborted) return
    isStreaming.value = false
    isStopAvailable.value = false
    chatError.value = errorMessage(error)
    if (pendingAgentSend) {
      finishAgentTurn()
      chatRetryAction.value = 'send'
    } else {
      chatRetryAction.value = findActivity(runId) ? 'resume' : 'send'
    }
  } finally {
    if (activeRequest === request) activeRequest = undefined
    if (request.signal.aborted) {
      isStreaming.value = false
      isStopAvailable.value = false
    }
    await flushChatSave()
  }
}

function findActivity(runId: string) {
  for (const message of messages.value) {
    const activity = message.parts.find(
      (part): part is Extract<AgentMessage['parts'][number], { type: 'activity' }> =>
        part.type === 'activity' && part.runId === runId,
    )
    if (activity) return activity
  }
  return undefined
}

function applySessionUpdate(update: SessionUpdate): void {
  if (
    update.schemaVersion !== 1 ||
    update.runId !== activeRequestId ||
    !Number.isInteger(update.sequence)
  ) {
    return
  }
  const activity = findActivity(update.runId)
  if (!activity || update.sequence <= (activity.lastSequence ?? 0)) return

  const message = messages.value.find((item) =>
    item.parts.some((part) => part.type === 'activity' && part.runId === update.runId),
  )
  for (const block of update.blocks) {
    if (block.kind === 'progress') {
      const steps = Array.isArray(block.steps) ? block.steps : []
      const latestStep = steps.at(-1)
      if (latestStep && typeof latestStep === 'object') {
        const latestMessage = (latestStep as Record<string, unknown>).message
        if (typeof latestMessage === 'string') {
          activity.message = latestMessage
          streamStatus.value = latestMessage
        }
      }
      if (message) {
        const existingProgress = message.parts.find(
          (part): part is Extract<AgentMessage['parts'][number], { type: 'view' }> =>
            part.type === 'view' && part.block.kind === 'progress',
        )
        const currentSteps = Array.isArray(existingProgress?.block.steps)
          ? existingProgress.block.steps.filter(
              (step): step is Record<string, unknown> =>
                Boolean(step) && typeof step === 'object',
            )
          : []
        const mergedSteps = [...currentSteps]
        for (const value of steps) {
          if (!value || typeof value !== 'object') continue
          const step = value as Record<string, unknown>
          if (typeof step.id !== 'string') continue
          const index = mergedSteps.findIndex((current) => current.id === step.id)
          if (index < 0) mergedSteps.push(step)
          else mergedSteps[index] = step
        }
        const progressBlock: SessionViewBlock = {
          ...block,
          steps: mergedSteps,
        }
        if (existingProgress) existingProgress.block = progressBlock
        else message.parts.push({ type: 'view', block: progressBlock })
      }
    } else {
      message?.parts.push({ type: 'view', block })
    }
  }

  activity.lastSequence = update.sequence
  saveActiveChat()
  if (update.terminal) {
    activity.runId = undefined
    activity.mode = undefined
    activity.inputs = undefined
    saveActiveChat()
    finishAgentTurn()
  }
}

async function stopAgent(): Promise<void> {
  const requestId = activeRequestId
  if (!isStreaming.value || !isStopAvailable.value || !requestId || isStopping.value) return

  isStopping.value = true
  streamStatus.value = 'Sending stop command to the agent…'
  try {
    const response = await fetch(`/api/agent/chat/${encodeURIComponent(requestId)}/stop`, {
      method: 'POST',
    })
    if (activeRequestId !== requestId) return
    if (response.status === 504) {
      isStopping.value = false
      streamStatus.value = 'Stop was requested, but completion was not confirmed.'
      appendAssistantMessage(
        'The stop request was sent, but the agent did not confirm completion in time. The OpenCode session may still be active; check its session before retrying.',
      )
      return
    }
    if (!response.ok) {
      throw new Error(`Stop command returned HTTP ${response.status}.`)
    }
  } catch (error) {
    if (activeRequestId !== requestId) return

    isStopping.value = false
    streamStatus.value = 'The stop command could not be sent.'
    appendAssistantMessage(`Could not stop the agent: ${errorMessage(error)}`)
  }
}

function finishAgentTurn(): void {
  const activity = activeRequestId ? findActivity(activeRequestId) : undefined
  if (activity?.runId) {
    activity.runId = undefined
    activity.mode = undefined
    activity.inputs = undefined
    saveActiveChat()
  }
  isStreaming.value = false
  isStopping.value = false
  isStopAvailable.value = false
  activeRequestId = ''
  streamStatus.value = ''
  streamingMessageId.value = ''
}

function appendAssistantMessage(
  text: string,
  indicatorSource?: string,
): void {
  const parts: AgentMessage['parts'] = [{ type: 'text', text }]
  if (indicatorSource) parts.push({ type: 'indicator', source: indicatorSource })

  messages.value.push({
    id: crypto.randomUUID(),
    role: 'assistant',
    parts,
  })
  saveActiveChat()
}

function downloadTextFile(source: string, filename: string): void {
  const url = URL.createObjectURL(new Blob([source], { type: 'text/plain;charset=utf-8' }))
  const link = window.document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function handleSessionBlockAction(
  action: SessionBlockAction,
  block: SessionViewBlock,
  sourcePart?: AgentMessage['parts'][number],
): void {
  const content = typeof block.content === 'string' ? block.content : ''
  const after = typeof block.after === 'string' ? block.after : ''

  switch (action.id) {
    case 'load_source':
      if (content) {
        pendingGeneratedSource.value = content
        isGeneratedCodeModalOpen.value = true
      }
      break
    case 'apply_edit':
    case 'review_diff':
      openDiffReview(block, sourcePart)
      break
    case 'download':
      if (after || content) downloadTextFile(after || content, 'agent-session-result.ts')
      break
    default:
      break
  }
}

function updateGeneratedCodeModalOpen(open: boolean): void {
  isGeneratedCodeModalOpen.value = open
  if (!open) pendingGeneratedSource.value = ''
}

function confirmGeneratedCodeReplacement(): void {
  const source = pendingGeneratedSource.value
  if (!source) return

  updateGeneratedCodeModalOpen(false)
  emit('generated-source', source)
}

function captureDrawerTrigger(): HTMLElement | null {
  const activeElement = document.activeElement
  const trigger =
    activeElement instanceof HTMLElement && activeElement !== document.body
      ? activeElement
      : null
  trigger?.blur()
  return trigger
}

function openDrawerAfterClick(
  trigger: HTMLElement | null,
  open: () => void,
): void {
  window.requestAnimationFrame(() => {
    if (trigger && document.activeElement === trigger) trigger.blur()
    open()
  })
}

function restoreDrawerTriggerFocus(trigger: HTMLElement | null): void {
  if (!trigger) return

  // Wait for UDrawer to remove its aria-hidden isolation before restoring focus.
  window.requestAnimationFrame(() => {
    if (
      trigger.isConnected &&
      !trigger.closest('[aria-hidden="true"], [inert], [hidden]')
    ) {
      trigger.focus()
    }
  })
}

function openMarkdownArtifact(artifact: MarkdownArtifact): void {
  const trigger = captureDrawerTrigger()
  markdownArtifactTrigger.value = trigger
  markdownArtifact.value = artifact

  // The browser may restore pointer focus to the clicked button after its
  // click handler. Blur it again after that default action, before UDrawer
  // applies aria-hidden to the background.
  openDrawerAfterClick(trigger, () => {
    isMarkdownArtifactDrawerOpen.value = true
  })
}

function restoreMarkdownArtifactFocus(): void {
  const trigger = markdownArtifactTrigger.value
  markdownArtifactTrigger.value = null
  restoreDrawerTriggerFocus(trigger)
}

function openDiffReview(
  block: SessionViewBlock,
  sourcePart?: AgentMessage['parts'][number],
): void {
  if (typeof block.before !== 'string' || typeof block.after !== 'string') return

  const trigger = captureDrawerTrigger()
  diffReviewTrigger.value = trigger

  const actions = Array.isArray(block.actions) ? block.actions : []
  diffReview.value = {
    before: block.before,
    after: block.after,
    applied: block.applied === true,
    canApply: actions.some(
      (value) =>
        Boolean(value) &&
        typeof value === 'object' &&
        (value as Record<string, unknown>).id === 'apply_edit',
    ),
    sourcePart,
  }
  diffReviewError.value = ''

  openDrawerAfterClick(trigger, () => {
    isDiffReviewDrawerOpen.value = true
  })
}

function restoreDiffReviewFocus(): void {
  const trigger = diffReviewTrigger.value
  diffReviewTrigger.value = null
  restoreDrawerTriggerFocus(trigger)
}

function applyDiffReview(): void {
  const review = diffReview.value
  if (!review || !review.canApply || diffReviewIsApplied.value) return

  if (diffReviewIsStale.value || props.contractSource !== review.before) {
    diffReviewError.value =
      'The editor source changed after this result was created. Reload the current code before applying.'
    return
  }

  markDiffReviewApplied(review)
  emit('apply-edit', review.after)
  saveActiveChat()
  isDiffReviewDrawerOpen.value = false
}

function replaceDiffReview(): void {
  const review = diffReview.value
  if (!review || !review.canApply || props.contractSource === review.after) return

  markDiffReviewApplied(review)
  emit('apply-edit', review.after)
  saveActiveChat()
  isDiffReviewDrawerOpen.value = false
}

function markDiffReviewApplied(review: DiffReview): void {
  if (review.sourcePart?.type === 'quick_edit') review.sourcePart.applied = true
  else if (review.sourcePart?.type === 'view') review.sourcePart.block.applied = true
  else review.applied = true
}

function downloadDiffReview(): void {
  const review = diffReview.value
  if (review) downloadTextFile(review.after, 'proposed-code.ts')
}

async function readServerSentEvents(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: SessionUpdate) => void,
): Promise<void> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  function processFrames(flush = false): void {
    while (true) {
      const boundary = /\r\n\r\n|\n\n|\r\r/.exec(buffer)
      if (!boundary || boundary.index === undefined) break
      const frame = buffer.slice(0, boundary.index)
      buffer = buffer.slice(boundary.index + boundary[0].length)
      const event = parseServerSentEvent(frame)
      if (event) onEvent(event)
    }

    if (flush && buffer.trim()) {
      const event = parseServerSentEvent(buffer)
      if (event) onEvent(event)
      buffer = ''
    }
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      processFrames()
    }
    buffer += decoder.decode()
    processFrames(true)
  } finally {
    reader.releaseLock()
  }
}

function parseServerSentEvent(frame: string): SessionUpdate | null {
  const data = frame
    .split(/\r\n|\n|\r/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n')
  if (!data) return null

  const event: unknown = JSON.parse(data)
  if (!isSessionUpdate(event)) throw new Error('Agent sent an invalid session update.')
  return event
}

function isSessionUpdate(value: unknown): value is SessionUpdate {
  if (!value || typeof value !== 'object') return false
  const event = value as Record<string, unknown>
  return (
    event.schemaVersion === 1 &&
    typeof event.runId === 'string' &&
    typeof event.sequence === 'number' &&
    Number.isInteger(event.sequence) &&
    (typeof event.sessionId === 'string' || event.sessionId === null) &&
    typeof event.status === 'string' &&
    typeof event.terminal === 'boolean' &&
    Array.isArray(event.blocks) &&
    event.blocks.every(
      (block) =>
        Boolean(block) &&
        typeof block === 'object' &&
        typeof (block as Record<string, unknown>).kind === 'string',
    )
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function getProgressStageLabel(stage: string): string {
  return progressStageLabels.value.get(stage) ?? stage
}
</script>

<template>
  <section
    class="agent-chat"
    :aria-label="`${agentManifest?.title ?? 'Agent'} chat`"
  >
    <header class="agent-chat-header">
      <div class="agent-chat-header-title">
        <h3>{{ agentManifest?.title ?? 'Agent' }}</h3>
        <span
          class="chat-save-status"
          :class="`chat-save-status--${chatSaveState}`"
          role="status"
          aria-live="polite"
        >
          {{ chatSaveLabel }}
        </span>
        <UModal
          v-model:open="isHealthModalOpen"
          title="Agent health"
          description="Live status of the agent API."
        >
          <UButton
            class="agent-health-trigger"
            size="xs"
            color="neutral"
            variant="ghost"
            :aria-label="`Agent health: ${agentHealthLabel}. Open health details.`"
            @click="isHealthModalOpen = true"
          >
            <span
              class="agent-health-dot"
              :class="`agent-health-dot--${agentHealthStatus}`"
              aria-hidden="true"
            />
            <span>{{ agentHealthLabel }}</span>
          </UButton>

          <template #body>
            <div class="agent-health-details">
              <div class="agent-health-result" role="status" aria-live="polite">
                <span
                  class="agent-health-dot agent-health-result-dot"
                  :class="`agent-health-dot--${agentHealthStatus}`"
                  aria-hidden="true"
                />
                <div>
                  <p class="agent-health-result-title">{{ agentHealthLabel }}</p>
                  <p v-if="agentHealthStatus === 'healthy'" class="agent-health-result-copy">
                    The agent API is responding.
                  </p>
                  <p
                    v-else-if="agentHealthStatus === 'unavailable'"
                    class="agent-health-result-copy"
                  >
                    The agent API could not be reached.
                  </p>
                  <p v-else class="agent-health-result-copy">
                    Checking whether the agent API is reachable…
                  </p>
                </div>
              </div>
              <p v-if="agentHealthError" class="agent-health-error">
                {{ agentHealthError }}
              </p>
              <dl class="agent-health-metadata">
                <div>
                  <dt>Health endpoint</dt>
                  <dd><code>GET /api/agent/health</code></dd>
                </div>
                <div>
                  <dt>Last checked</dt>
                  <dd>{{ agentHealthLastCheckedLabel }}</dd>
                </div>
              </dl>
              <p class="agent-health-note">
                This check confirms the agent API is reachable. It does not verify external
                model providers or other dependencies.
              </p>
            </div>
          </template>

          <template #footer>
            <div class="agent-health-modal-actions">
              <UButton
                color="neutral"
                variant="outline"
                :disabled="agentHealthStatus === 'checking'"
                @click="void checkAgentHealth()"
              >
                Refresh
              </UButton>
              <UButton color="neutral" @click="isHealthModalOpen = false">
                Close
              </UButton>
            </div>
          </template>
        </UModal>
      </div>
      <div class="agent-chat-header-actions">
        <UButton
          icon="i-lucide-plus"
          size="xs"
          color="neutral"
          variant="ghost"
          aria-label="Create a new chat"
          title="Create a new chat"
          :disabled="
            isStreaming || isChatActionBusy || isLoadingChats || Boolean(pendingAgentSend)
          "
          @click="void createNewChat()"
        />
        <UPopover
          v-model:open="isHistoryOpen"
          :content="{ align: 'end', side: 'bottom', sideOffset: 6 }"
          :ui="{ content: 'w-72 p-2' }"
        >
          <UButton
            icon="i-lucide-history"
            size="xs"
            color="neutral"
            variant="ghost"
            aria-label="Restore a previous chat"
            title="Restore a previous chat"
            :disabled="
              isStreaming || isChatActionBusy || isLoadingChats || Boolean(pendingAgentSend)
            "
          />

          <template #content>
            <div class="chat-history">
              <h4>Previous chats</h4>
              <p v-if="isLoadingChats" class="chat-history-empty">Loading chats…</p>
              <p v-else-if="sortedChats.length === 0" class="chat-history-empty">
                No saved chats yet.
              </p>
              <div
                v-for="chat in sortedChats"
                :key="chat.id"
                class="chat-history-row"
              >
                <UButton
                  class="chat-history-item"
                  size="xs"
                  color="neutral"
                  variant="ghost"
                  block
                  :aria-current="chat.id === activeChatId ? 'page' : undefined"
                  :disabled="isStreaming || isChatActionBusy || Boolean(pendingAgentSend)"
                  @click="void restoreChat(chat)"
                >
                  <span class="chat-history-title">{{ chat.title }}</span>
                </UButton>
                <UButton
                  icon="i-lucide-trash-2"
                  size="xs"
                  color="neutral"
                  variant="ghost"
                  :aria-label="`Delete chat ${chat.title}`"
                  title="Delete chat"
                  :disabled="isStreaming || isChatActionBusy || Boolean(pendingAgentSend)"
                  @click="requestDeleteChat(chat)"
                />
              </div>
              <UButton
                v-if="chatsNextOffset !== null"
                size="xs"
                color="neutral"
                variant="outline"
                block
                :loading="isLoadingMoreChats"
                :disabled="isLoadingMoreChats"
                @click="void loadMoreChats()"
              >
                Load older chats
              </UButton>
            </div>
          </template>
        </UPopover>
      </div>
    </header>

    <div v-if="chatError" class="chat-save-error" role="alert">
      <span>{{ chatError }}</span>
      <UButton
        v-if="chatSaveState === 'conflict' && activeChatId"
        size="xs"
        color="neutral"
        variant="outline"
        :disabled="isChatActionBusy"
        @click="void reloadActiveChat()"
      >
        Reload chat
      </UButton>
      <UButton
        v-else-if="
          activeChatId && (chatSaveState === 'error' || Boolean(pendingAgentSend))
        "
        size="xs"
        color="neutral"
        variant="outline"
        :disabled="isChatActionBusy"
        @click="void retryChatAction()"
      >
        {{ pendingAgentSend ? 'Retry save and send' : 'Retry save' }}
      </UButton>
      <UButton
        v-else
        size="xs"
        color="neutral"
        variant="outline"
        :disabled="isLoadingChats"
        @click="void retryChatAction()"
      >
        Retry
      </UButton>
    </div>

    <div class="agent-chat-content">
      <div v-if="isLoadingChats && displayMessages.length === 0" class="agent-chat-empty">
        <p>Loading saved chats…</p>
      </div>
      <div v-else-if="displayMessages.length === 0" class="agent-chat-empty">
        <strong>{{ agentManifest?.emptyState.title }}</strong>
        <p>{{ selectedMode?.description ?? agentManifest?.emptyState.description }}</p>
        <span v-if="!activeChatId">{{ agentManifest?.emptyState.savedChatHint }}</span>
      </div>
      <UChatMessages
        v-else
        class="agent-chat-messages"
        :messages="displayMessages"
        :auto-scroll="false"
        :should-auto-scroll="true"
        :user="{ color: 'neutral', variant: 'soft', actions: messageActions }"
        :assistant="{
          color: 'neutral',
          variant: 'subtle',
          avatar: { icon: 'i-lucide-bot' },
          actions: messageActions,
          ui: { content: 'flex flex-col leading-relaxed' },
        }"
      >
        <template #part="{ part }">
          <span
            v-if="part.type === 'text'"
            class="agent-chat-message-text"
          >
            {{ part.text }}
          </span>
          <div
            v-else-if="part.type === 'activity'"
            class="agent-chat-activity"
            role="status"
            aria-live="polite"
          >
            <div class="agent-chat-streaming">
              <UChatShimmer
                v-if="part === currentActivityPart"
                :text="part.message"
              />
              <p v-else>{{ part.message }}</p>
            </div>
            <SessionBlockRenderer
              v-if="part.steps.length > 0"
              :block="activityProgressBlock(part)"
              :allowed-actions="allowedSessionActions"
            />
          </div>
          <SessionBlockRenderer
            v-else-if="
              part.type !== 'timeline' &&
              !(part.type === 'view' && isSessionTimelineLink(part.block))
            "
            :block="partToViewBlock(part)"
            :allowed-actions="allowedSessionActions"
            :active="false"
            @action="(action, block) => handleSessionBlockAction(action, block, part)"
            @open-markdown="openMarkdownArtifact"
          />
        </template>
      </UChatMessages>

      <UChatPrompt
        v-model="input"
        class="agent-chat-prompt"
        :status="isStreaming ? 'streaming' : 'ready'"
        :disabled="
          isStreaming || isLoadingChats || isChatActionBusy || Boolean(pendingAgentSend)
        "
        color="neutral"
        variant="naked"
        :placeholder="agentManifest?.composer.placeholder ?? 'Message…'"
        :autofocus="false"
        :rows="1"
        :maxrows="4"
        @keydown="handlePromptKeydown"
        @input="resetPromptHistoryNavigation"
        @submit="submitMessage"
      >
        <template #header>
          <UToggleGroup
            v-model="mode"
            class="agent-chat-mode"
            size="xs"
            color="neutral"
            active-color="neutral"
            variant="outline"
            active-variant="subtle"
            attached
            :aria-label="`${agentManifest?.title ?? 'Agent'} mode`"
            :items="modeItems"
            :disabled="isStreaming || !agentManifest"
          />
        </template>
        <template #footer>
          <UChatPromptSubmit
            class="agent-chat-submit"
            color="neutral"
            size="xs"
            :status="isStreaming ? 'streaming' : 'ready'"
            :disabled="
              isStreaming
                ? isStopping || !isStopAvailable
                : isLoadingChats ||
                  isChatActionBusy ||
                  Boolean(pendingAgentSend) ||
                  !input.trim() ||
                   !selectedMode ||
                   !canResolveModeInputs(selectedMode)
            "
            :aria-label="
              isStreaming
                ? isStopping
                  ? 'Stopping the agent'
                  : agentManifest?.composer.stopLabel ?? 'Stop the agent'
                : agentManifest?.composer.submitLabel ?? 'Send message'
            "
            @stop="void stopAgent()"
          />
        </template>
      </UChatPrompt>
    </div>

    <DiffReviewDrawer
      v-model:open="isDiffReviewDrawerOpen"
      :before="diffReviewBefore"
      :after="diffReviewAfter"
      :stale="diffReviewIsStale"
      :applied="diffReviewIsApplied"
      :can-apply="diffReviewCanApply"
      :can-replace="diffReviewCanReplace"
      :replace-needs-confirmation="diffReviewReplaceNeedsConfirmation"
      :error="diffReviewError"
      @apply="applyDiffReview"
      @download="downloadDiffReview"
      @replace="replaceDiffReview"
      @after-leave="restoreDiffReviewFocus"
    />

    <MarkdownArtifactDrawer
      v-model:open="isMarkdownArtifactDrawerOpen"
      :title="markdownArtifact?.title ?? 'Markdown artifact'"
      :content="markdownArtifact?.content ?? ''"
      :path="markdownArtifact?.path"
      @after-leave="restoreMarkdownArtifactFocus"
    />

    <UModal
      :open="isGeneratedCodeModalOpen"
      title="Replace editor code?"
      description="The current code in the editor will be replaced with this generated code."
      @update:open="updateGeneratedCodeModalOpen"
    >
      <template #footer>
        <div class="generated-code-actions">
          <UButton
            color="neutral"
            variant="outline"
            @click="updateGeneratedCodeModalOpen(false)"
          >
            Cancel
          </UButton>
          <UButton
            color="primary"
            :disabled="!pendingGeneratedSource"
            @click="confirmGeneratedCodeReplacement"
          >
            Replace code
          </UButton>
        </div>
      </template>
    </UModal>

    <UModal
      v-model:open="isDeleteChatModalOpen"
      title="Delete chat?"
      description="This permanently removes the chat history from the server."
    >
      <template #body>
        <p class="delete-chat-copy">
          Delete <strong>{{ deleteChatTarget?.title }}</strong>? This action cannot be undone.
        </p>
        <p v-if="chatError" class="chat-delete-error" role="alert">{{ chatError }}</p>
      </template>
      <template #footer>
        <div class="chat-delete-actions">
          <UButton
            color="neutral"
            variant="outline"
            :disabled="isChatActionBusy"
            @click="isDeleteChatModalOpen = false"
          >
            Cancel
          </UButton>
          <UButton
            color="error"
            :loading="isChatActionBusy"
            :disabled="!deleteChatTarget"
            @click="void confirmDeleteChat()"
          >
            Delete chat
          </UButton>
        </div>
      </template>
    </UModal>
  </section>
</template>

<style scoped>
.agent-chat {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  background: var(--workspace-background);
}

.agent-chat-header {
  display: flex;
  height: var(--panel-header-height);
  flex: 0 0 var(--panel-header-height);
  align-items: center;
  justify-content: space-between;
  padding: 0 16px;
  border-bottom: 1px solid var(--border-subtle);
}

.agent-chat-header h3 {
  margin: 0;
  color: var(--text-primary);
  font-size: 12px;
  font-weight: 600;
}

.agent-chat-header-title {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 8px;
}

.chat-save-status {
  color: var(--text-muted);
  font-size: 10px;
  white-space: nowrap;
}

.chat-save-status--unsaved,
.chat-save-status--conflict {
  color: var(--status-warning);
}

.chat-save-status--error {
  color: var(--status-error);
}

.agent-health-trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding-inline: 6px;
  color: var(--text-muted);
  font-size: 10px;
}

.agent-health-trigger:hover {
  color: var(--text-primary);
}

.agent-health-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  flex: 0 0 auto;
  border-radius: 50%;
}

.agent-health-dot--checking {
  background: var(--status-warning);
}

.agent-health-dot--healthy {
  background: var(--status-success);
}

.agent-health-dot--unavailable {
  background: var(--status-error);
}

.agent-health-details {
  display: grid;
  gap: 16px;
}

.agent-health-result {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.agent-health-result-dot {
  margin-top: 5px;
}

.agent-health-result-title,
.agent-health-result-copy,
.agent-health-note,
.agent-health-error {
  margin: 0;
}

.agent-health-result-title {
  color: var(--text-primary);
  font-size: 13px;
  font-weight: 600;
}

.agent-health-result-copy,
.agent-health-note,
.agent-health-error {
  color: var(--text-muted);
  font-size: 12px;
  line-height: 1.5;
}

.agent-health-error {
  color: var(--status-error);
  overflow-wrap: anywhere;
}

.agent-health-metadata {
  display: grid;
  gap: 10px;
  margin: 0;
  padding: 12px 0;
  border-top: 1px solid var(--border-subtle);
  border-bottom: 1px solid var(--border-subtle);
}

.agent-health-metadata > div {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
}

.agent-health-metadata dt {
  color: var(--text-muted);
}

.agent-health-metadata dd {
  margin: 0;
  color: var(--text-primary);
  text-align: right;
}

.agent-health-metadata code {
  font: inherit;
}

.agent-health-modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.agent-chat-header-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}

.chat-save-error {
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

.chat-save-error > span {
  min-width: 0;
  flex: 1;
  overflow-wrap: anywhere;
}

.chat-history {
  display: flex;
  max-height: 320px;
  flex-direction: column;
  gap: 4px;
  overflow: auto;
}

.chat-history h4 {
  margin: 4px 8px 8px;
  color: var(--text-primary);
  font-size: 12px;
  font-weight: 600;
}

.chat-history-empty {
  margin: 4px 8px 8px;
  color: var(--text-muted);
  font-size: 12px;
}

.chat-history-row {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 2px;
}

.chat-history-item {
  min-width: 0;
  flex: 1;
  justify-content: flex-start;
  text-align: left;
}

.chat-history-title {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agent-chat-content {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  padding: 12px;
}

.agent-chat-empty {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  text-align: center;
}

.agent-chat-empty p {
  margin: 0;
  color: var(--text-primary);
  font-size: 13px;
}

.agent-chat-empty span {
  color: var(--text-muted);
  font-size: 11px;
}

.agent-chat-messages {
  min-height: 0;
  flex: 1;
  overflow: auto;
}

.agent-chat-message-text {
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.agent-chat-specification {
  max-height: 60vh;
  overflow: auto;
  margin: 8px 0 0;
  color: var(--text-primary);
  font: inherit;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.indicator-card {
  width: min(100%, 220px);
  max-width: 100%;
  margin-top: 8px;
  justify-content: flex-start;
  padding: 10px;
  text-align: left;
  white-space: normal;
}

.indicator-card-content {
  display: flex;
  align-items: center;
  gap: 8px;
}

.indicator-card-icon {
  width: 16px;
  height: 16px;
  flex: 0 0 auto;
  color: var(--text-muted);
}

.indicator-card-copy {
  min-width: 0;
}

.indicator-card-title {
  display: block;
  color: var(--text-primary);
  font-size: 12px;
  font-weight: 600;
}

.indicator-card-hint {
  display: block;
  margin-top: 3px;
  color: var(--text-muted);
  font-size: 11px;
}

.agent-chat-streaming {
  flex: 0 0 auto;
  padding: 0 0 2px;
  color: var(--text-muted);
  font-size: 11px;
  line-height: 1.4;
}

.agent-chat-streaming p {
  margin: 0;
}

.chat-delete-actions,
.generated-code-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.delete-chat-copy,
.chat-delete-error {
  margin: 0;
  font-size: 12px;
}

.delete-chat-copy {
  color: var(--text-muted);
}

.delete-chat-copy strong {
  color: var(--text-primary);
}

.chat-delete-error {
  margin-top: 8px;
  color: var(--status-error);
}

.agent-chat-activity {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.agent-chat-progress {
  max-height: min(38vh, 240px);
  flex: 0 0 auto;
  overflow: auto;
  border-top: 1px solid var(--border-subtle);
}

.agent-chat-progress-list {
  display: grid;
  gap: 7px;
  margin: 0;
  padding: 8px 0 4px;
  list-style: none;
}

.agent-chat-progress-step {
  display: flex;
  min-width: 0;
  align-items: flex-start;
  gap: 8px;
  color: var(--text-muted);
  font-size: 10px;
  line-height: 1.4;
}

.agent-chat-progress-icon {
  width: 13px;
  height: 13px;
  flex: 0 0 auto;
  margin-top: 1px;
}

.agent-chat-progress-step--completed .agent-chat-progress-icon {
  color: var(--status-success);
}

.agent-chat-progress-step--started .agent-chat-progress-icon,
.agent-chat-progress-step--updated .agent-chat-progress-icon {
  color: var(--status-warning);
  animation: agent-progress-spin 1.4s linear infinite;
}

.agent-chat-progress-step--failed .agent-chat-progress-icon {
  color: var(--status-error);
}

.agent-chat-progress-copy {
  display: grid;
  min-width: 0;
  gap: 1px;
}

.agent-chat-progress-title {
  color: var(--text-primary);
  font-weight: 600;
}

.agent-chat-progress-message {
  overflow-wrap: anywhere;
}

.agent-chat-mode {
  align-self: flex-start;
}

.agent-chat-prompt :deep([data-slot='header']) {
  align-items: flex-start;
  flex-direction: column;
}

.agent-chat-prompt {
  flex: 0 0 auto;
  border: 1px solid var(--border-subtle);
  background: var(--workspace-background);
}

.agent-chat-submit {
  margin-inline-start: auto;
}

.agent-chat-prompt:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 1px var(--accent);
}

@keyframes agent-progress-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .agent-chat-progress-step--started .agent-chat-progress-icon,
  .agent-chat-progress-step--updated .agent-chat-progress-icon {
    animation: none;
  }
}

</style>
