import type { BacktestConfig } from './backtestConfig'

export type BacktestSummary = {
  id: string
  candles: Record<string, number>
  indicators: Array<{ id: string; timeframe: string; version: string }>
  decisions: number
}

export async function submitBacktest(config: BacktestConfig): Promise<BacktestSummary> {
  let response: Response
  try {
    response = await fetch('/api/strategy-lab/engine/backtests', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(config),
      signal: AbortSignal.timeout(120_000),
    })
  } catch (error) {
    throw new Error(
      error instanceof Error ? error.message : 'The backtest engine could not be reached.',
    )
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new Error(
      response.ok
        ? 'The backtest engine returned an invalid response.'
        : `The backtest engine returned HTTP ${response.status}.`,
    )
  }

  if (!response.ok) {
    const message = isRecord(payload) && typeof payload.error === 'string'
      ? payload.error
      : `The backtest engine returned HTTP ${response.status}.`
    throw new Error(message)
  }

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

function isIndicatorSummary(value: unknown): value is BacktestSummary['indicators'][number] {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.timeframe === 'string' &&
    typeof value.version === 'string'
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
