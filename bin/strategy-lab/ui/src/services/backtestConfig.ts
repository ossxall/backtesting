import type { StrategyData } from '../blocks'

export type BacktestConfig = {
  dataset: string
  indicators: Record<string, string[]>
  strategy: {
    source: string
  }
}

export function buildBacktestConfig(blocks: readonly StrategyData[]): BacktestConfig {
  const dataset = blocks.find((block) => block.blockId === 'dataset')?.datasetId
  if (!dataset) throw new Error('Select a dataset before running the backtest.')

  const strategySource = blocks.find((block) => block.blockId === 'strategy')?.code ?? ''
  if (!strategySource.trim()) throw new Error('Add strategy code before running the backtest.')

  const indicatorsBlock = blocks.find((block) => block.blockId === 'indicators')
  const timeframeBlock = blocks.find((block) => block.blockId === 'timeframe')
  const indicators: Record<string, string[]> = Object.fromEntries(
    (timeframeBlock?.timeframes ?? []).map((timeframe) => [timeframe, []]),
  )

  for (const indicator of indicatorsBlock?.indicators ?? []) {
    const timeframeIndicators = indicators[indicator.timeframe] ??= []
    timeframeIndicators.push(indicator.indicatorId)
  }

  return {
    dataset,
    indicators,
    strategy: { source: strategySource },
  }
}
