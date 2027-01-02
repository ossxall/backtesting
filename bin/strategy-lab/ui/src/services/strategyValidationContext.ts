import type { StrategyData } from '../blocks'
import type { PublishedIndicator } from './indicators'

export type StrategyValidationContext = {
  indicators: Record<string, string[]>
  codeIds: Record<string, string[]>
  editorContext: StrategyEditorContext
}

export type StrategyEditorOutputField = {
  name: string
  valueType: 'number'
  nullable: boolean
}

export type StrategyEditorIndicator = {
  indicatorId: string
  codeId: string
  name: string
  description: string
  contractSchemaVersion?: number
  metadataAvailable: boolean
  outputFields: StrategyEditorOutputField[]
}

export type StrategyEditorContext = {
  indicatorsByTimeframe: Record<string, StrategyEditorIndicator[]>
}

export function buildStrategyValidationContext(
  blocks: readonly Pick<StrategyData, 'blockId' | 'indicators'>[],
  timeframes: readonly string[],
  catalog: readonly PublishedIndicator[] = [],
): StrategyValidationContext {
  const selectedIndicators = blocks.find((block) => block.blockId === 'indicators')?.indicators ?? []
  const catalogById = new Map(catalog.map((indicator) => [indicator.id, indicator]))

  const indicators: Record<string, string[]> = Object.fromEntries(
    timeframes.map((timeframe) => [
      timeframe,
      selectedIndicators
        .filter((indicator) => indicator.timeframe === timeframe)
        .map((indicator) => indicator.indicatorId),
    ]),
  )
  const codeIds: Record<string, string[]> = Object.fromEntries(
    timeframes.map((timeframe) => [
      timeframe,
      selectedIndicators
        .filter((indicator) => indicator.timeframe === timeframe)
        .map((indicator) => indicator.codeId)
        .filter((codeId): codeId is string => !!codeId),
    ]),
  )

  const indicatorsByTimeframe: StrategyEditorContext['indicatorsByTimeframe'] = Object.fromEntries(
    timeframes.map((timeframe) => [
      timeframe,
      selectedIndicators
        .filter((indicator) => indicator.timeframe === timeframe)
        .map((selected) => {
          const published = catalogById.get(selected.indicatorId)
          const versionFromTag = /^v([123])$/.exec(selected.tag)?.[1]
          const version = published?.contractSchemaVersion ??
            (versionFromTag ? Number(versionFromTag) : undefined)

          return {
            indicatorId: selected.indicatorId,
            codeId: published?.codeId ?? selected.codeId ?? '',
            name: published?.name ?? selected.title,
            description: published?.description ?? selected.subtitle,
            ...(version ? { contractSchemaVersion: version } : {}),
            metadataAvailable: published !== undefined,
            outputFields: published &&
                [2, 3].includes(published.contractSchemaVersion) &&
                published.outputSchema
              ? Object.entries(published.outputSchema).map(([name, descriptor]) => ({
                  name,
                  valueType: descriptor.valueType,
                  nullable: descriptor.nullable,
                }))
              : [],
          }
        }),
    ]),
  )

  return { indicators, codeIds, editorContext: { indicatorsByTimeframe } }
}
