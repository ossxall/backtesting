import type { StrategyData } from '../blocks'

export type StrategyValidationContext = {
  indicators: Record<string, string[]>
  codeIds: Record<string, string[]>
}

export function buildStrategyValidationContext(
  blocks: readonly Pick<StrategyData, 'blockId' | 'indicators'>[],
  timeframes: readonly string[],
): StrategyValidationContext {
  const selectedIndicators = blocks.find((block) => block.blockId === 'indicators')?.indicators ?? []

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

  return { indicators, codeIds }
}
