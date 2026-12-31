export type PublishedIndicator = {
  id: string
  codeId: string
  name: string
  description: string
  sha256: string
  contractSchemaVersion: number
  createdAt: string
}

export async function getPublishedIndicators(): Promise<PublishedIndicator[]> {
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
    Number.isInteger(indicator.contractSchemaVersion) &&
    typeof indicator.createdAt === 'string'
  )
}
