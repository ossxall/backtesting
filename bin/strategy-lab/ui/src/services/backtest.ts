import type { BacktestConfig } from './backtestConfig'

export type BacktestSummary = {
  id: string
  candles: Record<string, number>
  indicators: Array<{
    id: string
    timeframe: string
    version: string
    schemaVersion: number
    outputSchema?: IndicatorOutputSchema
  }>
  decisions: number
}

type IndicatorOutputSchema = Readonly<Record<string, {
  kind: 'series'
  valueType: 'number'
  nullable: boolean
}>>

export async function submitBacktest(config: BacktestConfig): Promise<BacktestSummary> {
  const response = await postBacktest(config)
  const payload = await readPayload(response)
  if (!response.ok) throw apiError(payload, response.status)
  if (response.status === 202) {
    if (!isRecord(payload) || typeof payload.jobId !== 'string') {
      throw new Error('The backtest engine returned an invalid job response.')
    }
    sessionStorage.setItem('pendingBacktestJobId', payload.jobId)
    return await waitForJob(payload.jobId)
  }
  return parseSummary(payload)
}

export function getPendingBacktestJobId(): string | null {
  const jobId = sessionStorage.getItem('pendingBacktestJobId')
  if (!jobId) return null
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(jobId)) {
    sessionStorage.removeItem('pendingBacktestJobId')
    return null
  }
  return jobId
}

export async function resumePendingBacktest(): Promise<BacktestSummary | null> {
  const jobId = getPendingBacktestJobId()
  if (!jobId) return null
  return await waitForJob(jobId)
}

async function postBacktest(config: BacktestConfig): Promise<Response> {
  try {
    return await fetch('/api/strategy-lab/engine/backtests', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify(config),
      signal: AbortSignal.timeout(15_000),
    })
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : 'The backtest engine could not be reached.')
  }
}

async function waitForJob(jobId: string): Promise<BacktestSummary> {
  const statusUrl = `/api/strategy-lab/engine/backtests/${encodeURIComponent(jobId)}`
  const deadline = Date.now() + 45 * 60_000
  while (Date.now() < deadline) {
    let response: Response
    try {
      response = await fetch(statusUrl, {
        signal: AbortSignal.timeout(10_000),
      })
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : 'Unable to query backtest status.')
    }
    const payload = await readPayload(response)
    if (!response.ok && response.status !== 202) throw apiError(payload, response.status)
    if (!isRecord(payload) || !isRecord(payload.job) || typeof payload.job.status !== 'string') {
      throw new Error('The backtest engine returned an invalid job status.')
    }
    if (payload.job.status === 'completed') {
      const result = parseSummary(payload.job.result)
      sessionStorage.removeItem('pendingBacktestJobId')
      return result
    }
    if (payload.job.status === 'failed') {
      sessionStorage.removeItem('pendingBacktestJobId')
      throw new Error(typeof payload.job.error === 'string' ? payload.job.error : 'The backtest failed.')
    }
    if (payload.job.status !== 'queued' && payload.job.status !== 'running') {
      throw new Error('The backtest engine returned an unknown job status.')
    }
    await new Promise((resolve) => window.setTimeout(resolve, 1_000))
  }
  throw new Error('The backtest is still running. Check its status again later.')
}

async function readPayload(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    throw new Error(response.ok
      ? 'The backtest engine returned an invalid response.'
      : `The backtest engine returned HTTP ${response.status}.`)
  }
}

function parseSummary(payload: unknown): BacktestSummary {
  if (
    !isRecord(payload) ||
    typeof payload.id !== 'string' ||
    !isRecord(payload.candles) ||
    !Array.isArray(payload.indicators) ||
    !payload.indicators.every(isIndicatorSummary) ||
    typeof payload.decisions !== 'number'
  ) {
    throw new Error('The backtest engine returned an invalid result.')
  }

  return payload as BacktestSummary
}

function apiError(payload: unknown, status: number): Error {
  if (
    isRecord(payload) &&
    payload.valid === false &&
    Array.isArray(payload.diagnostics)
  ) {
    const firstError = payload.diagnostics.find((diagnostic) =>
      isRecord(diagnostic) &&
      diagnostic.severity === 'error' &&
      typeof diagnostic.message === 'string'
    )
    if (isRecord(firstError) && typeof firstError.message === 'string') {
      return new Error(firstError.message)
    }
  }
  if (isRecord(payload) && typeof payload.message === 'string') {
    return new Error(payload.message)
  }
  const message = isRecord(payload) && typeof payload.error === 'string'
    ? payload.error
    : `The backtest engine returned HTTP ${status}.`
  return new Error(message)
}

function isIndicatorSummary(value: unknown): value is BacktestSummary['indicators'][number] {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    typeof value.timeframe !== 'string' ||
    typeof value.version !== 'string' ||
    ![1, 2, 3].includes(value.schemaVersion as number)
  ) {
    return false
  }
  return value.schemaVersion === 1
    ? !Object.hasOwn(value, 'outputSchema')
    : isOutputSchema(value.outputSchema)
}

function isOutputSchema(value: unknown): value is IndicatorOutputSchema {
  if (!isRecord(value)) return false
  return Object.entries(value).every(([name, descriptor]) =>
    /^[A-Za-z][A-Za-z0-9_]*$/.test(name) &&
    isRecord(descriptor) &&
    Object.keys(descriptor).length === 3 &&
    Object.hasOwn(descriptor, 'kind') &&
    Object.hasOwn(descriptor, 'valueType') &&
    Object.hasOwn(descriptor, 'nullable') &&
    descriptor.kind === 'series' &&
    descriptor.valueType === 'number' &&
    typeof descriptor.nullable === 'boolean'
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
