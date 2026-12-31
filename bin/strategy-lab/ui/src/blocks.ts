import type { LucideIconName } from './icons'

export type StrategyData = {
  blockId: string
  eyebrow: string
  title: string
  subtitle: string
  icon: LucideIconName
  tag: string
  value: string
  acceptsInput: boolean
  datasetId?: string
  code?: string
  indicators?: IndicatorEntry[]
  declaredIndicators?: DeclaredIndicator[]
  timeframes?: string[]
}

export type DeclaredIndicator = {
  codeId: string
  timeframes: string[]
}

export type IndicatorEntry = {
  id: string
  indicatorId: string
  codeId?: string
  title: string
  subtitle: string
  tag: string
  timeframe: string
}

export const timeframeOptions = [
  '1m',
  '3m',
  '5m',
  '15m',
  '30m',
  '1h',
  '2h',
  '4h',
  '6h',
  '8h',
  '12h',
  '1d',
  '3d',
  '1w',
] as const

export type BlockDefinition = Omit<StrategyData, 'value' | 'indicators'> & {
  category: string
  librarySubtitle: string
  iconClass: string
  description: string
  maxInstances?: number
}

export const requiredBlockIds: string[] = ['dataset', 'timeframe', 'indicators', 'strategy']

export const blockLibrary: BlockDefinition[] = [
  {
    blockId: 'dataset',
    category: 'DATA',
    eyebrow: 'DATASET',
    title: 'Dataset',
    subtitle: 'OHLCV market data',
    librarySubtitle: 'Bars input',
    icon: 'database',
    iconClass: 'data-icon',
    tag: 'DATASET',
    acceptsInput: false,
    maxInstances: 1,
    description: 'Load candle data for a selected market and timeframe.',
  },
  {
    blockId: 'timeframe',
    category: 'TIMEFRAMES',
    eyebrow: 'TIMEFRAMES',
    title: 'Timeframes',
    subtitle: 'Multi-timeframe',
    librarySubtitle: 'Strategy timeframes',
    icon: 'clock',
    iconClass: 'data-icon',
    tag: 'TIMEFRAMES',
    acceptsInput: true,
    maxInstances: 1,
    description: 'Select and manage the candle intervals used by this strategy.',
  },
  {
    blockId: 'indicators',
    category: 'CONTAINERS',
    eyebrow: 'INDICATORS',
    title: 'Indicators',
    subtitle: 'Indicator container',
    librarySubtitle: 'Indicator container',
    icon: 'chart',
    iconClass: 'indicator-icon',
    tag: 'INDICATORS',
    acceptsInput: true,
    maxInstances: 1,
    description: 'Collect and manage the indicators used by this strategy.',
  },
  {
    blockId: 'strategy',
    category: 'STRATEGY',
    eyebrow: 'STRATEGY',
    title: 'Strategy',
    subtitle: 'Custom strategy code',
    librarySubtitle: 'Write strategy code',
    icon: 'code',
    iconClass: 'logic-icon',
    tag: 'CODE',
    acceptsInput: true,
    maxInstances: 1,
    description: 'Write and manage the code for this strategy.',
  },
]
