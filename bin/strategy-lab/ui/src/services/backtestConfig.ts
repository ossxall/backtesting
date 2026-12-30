import type { StrategyData } from '../blocks'

export type BacktestConfig = {
  dataset: string
  indicators: Record<string, string[]>
  strategy: {
    id: string
    version: string
  }
}

const strategyDefinition = {
  id: 'rsi-30m-confirmed-by-1h',
  version: '1.0.0',
} as const

export function buildBacktestConfig(blocks: readonly StrategyData[]): BacktestConfig {
  const dataset = blocks.find((block) => block.blockId === 'dataset')?.datasetId
  if (!dataset) throw new Error('Select a dataset before running the backtest.')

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
    strategy: { ...strategyDefinition },
  }
}
