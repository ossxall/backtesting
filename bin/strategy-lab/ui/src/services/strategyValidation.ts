export type StrategyDiagnosticSeverity = 'error' | 'warning' | 'info'

export type StrategyDiagnostic = {
  severity: StrategyDiagnosticSeverity
  code: string
  message: string
  start: number
  end: number
}

export type StrategyValidationResult = {
  valid: boolean
  diagnostics: StrategyDiagnostic[]
  diagnosticsTruncated?: boolean
}

export type StrategyValidationSnapshot = {
  revision: number
  source: string
  contextKey: string
}

export function isCurrentStrategyValidation(
  expected: StrategyValidationSnapshot,
  current: { revision: number; source: string | null; contextKey: string },
  signal: AbortSignal,
): boolean {
  return !signal.aborted &&
    expected.revision === current.revision &&
    expected.source === current.source &&
    expected.contextKey === current.contextKey
}

export async function validateStrategy(
  input: {
    timeframes: string[]
    indicators: Record<string, string[]>
    source: string
  },
  signal: AbortSignal,
): Promise<StrategyValidationResult> {
  let response: Response
  try {
    response = await fetch('/api/strategy-lab/engine/strategies/validate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        timeframes: input.timeframes,
        indicators: input.indicators,
        strategy: { source: input.source },
      }),
      signal,
    })
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : 'Strategy validation is unavailable.')
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new Error('Strategy validation is unavailable.')
  }
  if (!response.ok) {
    const message = isRecord(payload) && typeof payload.message === 'string'
      ? payload.message
      : 'Strategy validation is unavailable.'
    throw new Error(message)
  }
  if (
    !isRecord(payload) ||
    typeof payload.valid !== 'boolean' ||
    !Array.isArray(payload.diagnostics) ||
    payload.diagnostics.length > 100 ||
    !payload.diagnostics.every((diagnostic) =>
      isStrategyDiagnostic(diagnostic, input.source.length)
    ) ||
    payload.valid !== !payload.diagnostics.some((diagnostic) =>
      isRecord(diagnostic) && diagnostic.severity === 'error'
    ) ||
    (payload.diagnosticsTruncated !== undefined &&
      typeof payload.diagnosticsTruncated !== 'boolean')
  ) {
    throw new Error('The strategy engine returned invalid diagnostics.')
  }
  return payload as StrategyValidationResult
}

function isStrategyDiagnostic(value: unknown, sourceLength: number): value is StrategyDiagnostic {
  return (
    isRecord(value) &&
    (value.severity === 'error' || value.severity === 'warning' || value.severity === 'info') &&
    typeof value.code === 'string' &&
    typeof value.message === 'string' &&
    value.message.length <= 400 &&
    value.code.length <= 80 &&
    Number.isInteger(value.start) &&
    Number.isInteger(value.end) &&
    (value.start as number) >= 0 &&
    (value.end as number) >= (value.start as number) &&
    (value.end as number) <= sourceLength
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
