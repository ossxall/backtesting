import type { StrategyData } from '../blocks'

export type BacktestConfig = {
  dataset: string
  timeframes: string[]
  indicators: Record<string, string[]>
  strategy: {
    id: string
    version: string
    source: string
  }
}

export type BacktestStrategyIdentity = {
  id: string
  version: string
}

export function buildBacktestConfig(
  blocks: readonly StrategyData[],
  identity: BacktestStrategyIdentity,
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
  const timeframes = Object.keys(indicators)

  for (const indicator of selectedIndicators) {
    const timeframeIndicators = indicators[indicator.timeframe] ??= []
    timeframeIndicators.push(indicator.indicatorId)
  }

  return {
    dataset,
    timeframes,
    indicators,
    strategy: { ...identity, source: strategySource },
  }
}
