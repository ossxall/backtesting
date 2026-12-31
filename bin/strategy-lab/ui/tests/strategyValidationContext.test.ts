import assert from 'node:assert/strict'
import test from 'node:test'
import { buildStrategyValidationContext } from '../src/services/strategyValidationContext.ts'

test('validation uses indicators selected in the INDICATORS block for each timeframe', () => {
  const indicatorId = 'a2f12410-ef8b-45c2-b648-796eb4da14a3'
  const context = buildStrategyValidationContext([
    {
      blockId: 'strategy',
      indicators: [],
    },
    {
      blockId: 'indicators',
      indicators: [
        {
          id: 'indicators-indicator-1',
          indicatorId,
          codeId: 'RSI_FINAL_V1',
          title: 'RSI',
          subtitle: 'Relative strength index',
          tag: 'v1',
          timeframe: '1m',
        },
        {
          id: 'indicators-indicator-2',
          indicatorId: 'another-indicator',
          codeId: 'EMA_V1',
          title: 'EMA',
          subtitle: 'Exponential moving average',
          tag: 'v1',
          timeframe: '1h',
        },
      ],
    },
  ], ['1m', '1h'])

  assert.deepEqual(context, {
    indicators: {
      '1m': [indicatorId],
      '1h': ['another-indicator'],
    },
    codeIds: {
      '1m': ['RSI_FINAL_V1'],
      '1h': ['EMA_V1'],
    },
  })
})
