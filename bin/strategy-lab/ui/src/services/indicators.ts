export type PublishedIndicator = {
  id: string
  codeId: string
  name: string
  description: string
  sha256: string
  contractSchemaVersion: number
  outputSchema: Readonly<Record<string, {
    kind: 'series'
    valueType: 'number'
    nullable: boolean
  }>> | null
  createdAt: string
}

let publishedIndicatorsRequest: Promise<PublishedIndicator[]> | undefined

export async function getPublishedIndicators(): Promise<PublishedIndicator[]> {
  if (!publishedIndicatorsRequest) {
    publishedIndicatorsRequest = fetchPublishedIndicators().catch((error: unknown) => {
      publishedIndicatorsRequest = undefined
      throw error
    })
  }

  return publishedIndicatorsRequest
}

async function fetchPublishedIndicators(): Promise<PublishedIndicator[]> {
  let response: Response
  try {
    response = await fetch('/api/indicator-lab/indicators/get-indicators')
  } catch (error) {
    throw new Error(
      error instanceof Error ? error.message : 'The indicator catalog could not be reached.',
    )
  }

  if (!response.ok) {
    throw new Error(`The indicator catalog returned HTTP ${response.status}.`)
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new Error('The indicator catalog returned an invalid response.')
  }

  if (!Array.isArray(payload) || !payload.every(isPublishedIndicator)) {
    throw new Error('The indicator catalog returned invalid data.')
  }

  return payload
}

function isPublishedIndicator(value: unknown): value is PublishedIndicator {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false

  const indicator = value as Record<string, unknown>
  return (
    typeof indicator.id === 'string' &&
    typeof indicator.codeId === 'string' &&
    typeof indicator.name === 'string' &&
    typeof indicator.description === 'string' &&
    typeof indicator.sha256 === 'string' &&
    [1, 2, 3].includes(indicator.contractSchemaVersion as number) &&
    (indicator.contractSchemaVersion === 1
      ? indicator.outputSchema === null
      : isOutputSchema(indicator.outputSchema)) &&
    typeof indicator.createdAt === 'string'
  )
}

function isOutputSchema(value: unknown): value is NonNullable<PublishedIndicator['outputSchema']> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  return Object.entries(value).every(([name, descriptor]) =>
    /^[A-Za-z][A-Za-z0-9_]*$/.test(name) &&
    descriptor !== null &&
    typeof descriptor === 'object' &&
    !Array.isArray(descriptor) &&
    Object.keys(descriptor).length === 3 &&
    'kind' in descriptor &&
    descriptor.kind === 'series' &&
    'valueType' in descriptor &&
    descriptor.valueType === 'number' &&
    'nullable' in descriptor &&
    typeof descriptor.nullable === 'boolean'
  )
}
