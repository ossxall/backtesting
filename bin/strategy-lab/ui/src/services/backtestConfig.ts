import type { DeclaredIndicator, StrategyData } from '../blocks'

export type BacktestConfig = {
  dataset: string
  indicators: Record<string, string[]>
  strategy: {
    source: string
    declaredIndicators: DeclaredIndicator[]
  }
}

export function buildBacktestConfig(
  blocks: readonly StrategyData[],
  declaredIndicators: DeclaredIndicator[],
): BacktestConfig {
  const dataset = blocks.find((block) => block.blockId === 'dataset')?.datasetId
  if (!dataset) throw new Error('Select a dataset before running the backtest.')

  const strategySource = blocks.find((block) => block.blockId === 'strategy')?.code ?? ''
  if (!strategySource.trim()) throw new Error('Add strategy code before running the backtest.')

  const indicatorsBlock = blocks.find((block) => block.blockId === 'indicators')
  const selectedIndicators = indicatorsBlock?.indicators ?? []
  if (selectedIndicators.some((indicator) => !indicator.codeId)) {
    throw new Error('Indicator dependency metadata is still being migrated. Reload the strategy and try again.')
  }
  const timeframeBlock = blocks.find((block) => block.blockId === 'timeframe')
  const indicators: Record<string, string[]> = Object.fromEntries(
    (timeframeBlock?.timeframes ?? []).map((timeframe) => [timeframe, []]),
  )

  for (const indicator of selectedIndicators) {
    const timeframeIndicators = indicators[indicator.timeframe] ??= []
    timeframeIndicators.push(indicator.indicatorId)
  }

  return {
    dataset,
    indicators,
    strategy: { source: strategySource, declaredIndicators },
  }
}
