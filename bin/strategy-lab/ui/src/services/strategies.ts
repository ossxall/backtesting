import type { DeclaredIndicator, IndicatorEntry, StrategyData } from '../blocks'
import { lucideIcons } from '../icons'

export type StrategyDocument = {
  version: 1
  declaredIndicators?: DeclaredIndicator[]
  nodes: Array<{
    id: string
    type: 'strategy'
    data: StrategyData
  }>
  edges: Array<{
    id: string
    source: string
    target: string
  }>
  initialCapital: number
}

export type StrategySummary = {
  id: string
  name: string
  revision: number
  createdAt: string
  updatedAt: string
}

export type PersistedStrategy = StrategySummary & {
  document: StrategyDocument
}

export class StrategyApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'StrategyApiError'
  }
}

const STRATEGIES_PATH = '/api/strategy-lab/strategies'

export async function listStrategies(): Promise<StrategySummary[]> {
  const payload = await requestJson(STRATEGIES_PATH)
  if (!Array.isArray(payload) || !payload.every(isStrategySummary)) {
    throw new Error('The strategy service returned an invalid strategy list.')
  }
  return payload
}

export async function getStrategy(id: string): Promise<PersistedStrategy> {
  const payload = await requestJson(`${STRATEGIES_PATH}/${encodeURIComponent(id)}`)
  if (!isPersistedStrategy(payload)) {
    throw new Error('The strategy service returned an invalid strategy.')
  }
  return payload
}

export async function createStrategy(
  name: string,
  document: StrategyDocument,
): Promise<PersistedStrategy> {
  const payload = await requestJson(STRATEGIES_PATH, {
    method: 'POST',
    body: JSON.stringify({ name, document }),
  })
  if (!isPersistedStrategy(payload)) {
    throw new Error('The strategy service returned an invalid created strategy.')
  }
  return payload
}

export async function updateStrategy(
  id: string,
  update: {
    expectedRevision: number
    name?: string
    document?: StrategyDocument
  },
): Promise<PersistedStrategy> {
  const payload = await requestJson(`${STRATEGIES_PATH}/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(update),
  })
  if (!isPersistedStrategy(payload)) {
    throw new Error('The strategy service returned an invalid updated strategy.')
  }
  return payload
}

async function requestJson(path: string, init: RequestInit = {}): Promise<unknown> {
  let response: Response
  try {
    response = await fetch(path, {
      ...init,
      headers: {
        accept: 'application/json',
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...init.headers,
      },
      cache: 'no-store',
    })
  } catch (error) {
    throw new Error(
      error instanceof Error ? error.message : 'The strategy service could not be reached.',
    )
  }

  if (response.status === 204) return null

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new Error(
      response.ok
        ? 'The strategy service returned an invalid response.'
        : `The strategy service returned HTTP ${response.status}.`,
    )
  }

  if (!response.ok) {
    const message = isRecord(payload) && typeof payload.message === 'string'
      ? payload.message
      : `The strategy service returned HTTP ${response.status}.`
    throw new StrategyApiError(message, response.status)
  }
  return payload
}

function isStrategySummary(value: unknown): value is Record<string, unknown> & StrategySummary {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    Number.isInteger(value.revision) &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string'
  )
}

function isPersistedStrategy(value: unknown): value is PersistedStrategy {
  if (!isRecord(value) || !isStrategySummary(value)) return false
  const document = value.document
  return (
    isRecord(document) &&
    document.version === 1 &&
    Array.isArray(document.nodes) &&
    document.nodes.every(
      (node) =>
        isRecord(node) &&
        typeof node.id === 'string' &&
        node.type === 'strategy' &&
        isStrategyData(node.data),
    ) &&
    Array.isArray(document.edges) &&
    document.edges.every(
      (edge) =>
        isRecord(edge) &&
        typeof edge.id === 'string' &&
        typeof edge.source === 'string' &&
        typeof edge.target === 'string',
    ) &&
    typeof document.initialCapital === 'number' &&
    Number.isFinite(document.initialCapital) &&
    document.initialCapital >= 0 &&
    (document.declaredIndicators === undefined ||
      (Array.isArray(document.declaredIndicators) && document.declaredIndicators.every(isDeclaredIndicator)))
  )
}

function isStrategyData(value: unknown): value is StrategyData {
  return (
    isRecord(value) &&
    typeof value.blockId === 'string' &&
    typeof value.eyebrow === 'string' &&
    typeof value.title === 'string' &&
    typeof value.subtitle === 'string' &&
    isLucideIconName(value.icon) &&
    typeof value.tag === 'string' &&
    typeof value.value === 'string' &&
    typeof value.acceptsInput === 'boolean' &&
    (value.datasetId === undefined || typeof value.datasetId === 'string') &&
    (value.code === undefined || typeof value.code === 'string') &&
    (value.declaredIndicators === undefined ||
      (Array.isArray(value.declaredIndicators) && value.declaredIndicators.every(isDeclaredIndicator))) &&
    (value.timeframes === undefined ||
      (Array.isArray(value.timeframes) && value.timeframes.every((item) => typeof item === 'string'))) &&
    (value.indicators === undefined ||
      (Array.isArray(value.indicators) && value.indicators.every(isIndicatorEntry)))
  )
}

function isLucideIconName(value: unknown): value is StrategyData['icon'] {
  return typeof value === 'string' && Object.hasOwn(lucideIcons, value)
}

function isIndicatorEntry(value: unknown): value is IndicatorEntry {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.indicatorId === 'string' &&
    (value.codeId === undefined || typeof value.codeId === 'string') &&
    typeof value.title === 'string' &&
    typeof value.subtitle === 'string' &&
    typeof value.tag === 'string' &&
    typeof value.timeframe === 'string'
  )
}

function isDeclaredIndicator(value: unknown): value is DeclaredIndicator {
  return (
    isRecord(value) &&
    typeof value.codeId === 'string' &&
    Array.isArray(value.timeframes) &&
    value.timeframes.every((timeframe) => typeof timeframe === 'string')
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
