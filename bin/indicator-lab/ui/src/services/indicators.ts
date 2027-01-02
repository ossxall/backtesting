export interface PublishedIndicator {
  id: string
  codeId: string
  name: string
  description: string
  sha256: string
  contractSchemaVersion: number
  outputSchema: IndicatorOutputSchema | null
  createdAt: string
}

export type IndicatorOutputSchema = Readonly<
  Record<string, {
    kind: 'series'
    valueType: 'number'
    nullable: boolean
  }>
>

export class IndicatorsServiceError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message)
    this.name = 'IndicatorsServiceError'
  }
}

export async function publishIndicator(input: {
  codeId: string
  name: string
  description: string
  contractTs: string
}): Promise<PublishedIndicator> {
  let response: Response
  try {
    response = await fetch('/api/indicator-lab/indicators/publish-indicator', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(65_000),
    })
  } catch (error) {
    throw new IndicatorsServiceError(
      error instanceof Error ? error.message : 'The indicators service could not be reached.',
      0,
    )
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new IndicatorsServiceError(
      response.ok
        ? 'The indicators service returned an invalid response.'
        : `The indicators service returned HTTP ${response.status}.`,
      response.status,
    )
  }

  if (!response.ok) {
    const body = isRecord(payload) ? payload : undefined
    throw new IndicatorsServiceError(
      typeof body?.message === 'string'
        ? body.message
        : `The indicators service returned HTTP ${response.status}.`,
      response.status,
      typeof body?.code === 'string' ? body.code : undefined,
    )
  }

  if (
    !isRecord(payload) ||
    typeof payload.id !== 'string' ||
    typeof payload.codeId !== 'string' ||
    typeof payload.name !== 'string' ||
    typeof payload.description !== 'string' ||
    typeof payload.sha256 !== 'string' ||
    ![1, 2, 3].includes(payload.contractSchemaVersion as number) ||
    (payload.contractSchemaVersion === 1 && payload.outputSchema !== null) ||
    ([2, 3].includes(payload.contractSchemaVersion as number) &&
      !isOutputSchema(payload.outputSchema)) ||
    typeof payload.createdAt !== 'string'
  ) {
    throw new IndicatorsServiceError(
      'The indicators service returned an invalid catalog record.',
      response.status,
    )
  }

  return {
    id: payload.id,
    codeId: payload.codeId,
    name: payload.name,
    description: payload.description,
    sha256: payload.sha256,
    contractSchemaVersion: payload.contractSchemaVersion as number,
    outputSchema: payload.outputSchema as IndicatorOutputSchema | null,
    createdAt: payload.createdAt,
  }
}

function isOutputSchema(value: unknown): value is IndicatorOutputSchema {
  if (!isRecord(value)) return false
  return Object.entries(value).every(([name, descriptor]) =>
    /^[A-Za-z][A-Za-z0-9_]*$/.test(name) &&
    isRecord(descriptor) &&
    Object.keys(descriptor).length === 3 &&
    descriptor.kind === 'series' &&
    descriptor.valueType === 'number' &&
    typeof descriptor.nullable === 'boolean',
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
