export type BacktestListItem = {
  id: string
  createdAt: string
  dataset: string
  status: 'complete'
  candleCount: number
  indicatorCount: number
  decisionCount: number
}

export async function loadBacktests(): Promise<BacktestListItem[]> {
  let response: Response
  try {
    response = await fetch('/api/strategy-lab/engine/backtests', {
      headers: { accept: 'application/json' },
      cache: 'no-store',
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
        ? 'The backtest engine returned an invalid backtest list.'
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
    !Array.isArray(payload.backtests) ||
    !payload.backtests.every(isBacktestListItem)
  ) {
    throw new Error('The backtest engine returned an invalid backtest list.')
  }

  return payload.backtests
}

function isBacktestListItem(value: unknown): value is BacktestListItem {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.createdAt === 'string' &&
    typeof value.dataset === 'string' &&
    value.status === 'complete' &&
    typeof value.candleCount === 'number' &&
    typeof value.indicatorCount === 'number' &&
    typeof value.decisionCount === 'number'
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
