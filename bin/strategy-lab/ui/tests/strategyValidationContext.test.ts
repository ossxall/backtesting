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
    editorContext: {
      indicatorsByTimeframe: {
        '1m': [{
          indicatorId,
          codeId: 'RSI_FINAL_V1',
          name: 'RSI',
          description: 'Relative strength index',
          contractSchemaVersion: 1,
          metadataAvailable: false,
          outputFields: [],
        }],
        '1h': [{
          indicatorId: 'another-indicator',
          codeId: 'EMA_V1',
          name: 'EMA',
          description: 'Exponential moving average',
          contractSchemaVersion: 1,
          metadataAvailable: false,
          outputFields: [],
        }],
      },
    },
  })
})

test('editor context uses published v2 output metadata only for selected indicators', () => {
  const context = buildStrategyValidationContext([
    {
      blockId: 'indicators',
      indicators: [
        {
          id: 'indicators-rsi',
          indicatorId: 'rsi-id',
          codeId: 'RSI_TYPED_V2',
          title: 'RSI',
          subtitle: 'Relative strength index',
          tag: 'v2',
          timeframe: '15m',
        },
        {
          id: 'indicators-ema',
          indicatorId: 'ema-id',
          codeId: 'EMA_V1',
          title: 'EMA',
          subtitle: 'Exponential moving average',
          tag: 'v1',
          timeframe: '1h',
        },
      ],
    },
  ], ['15m', '1h'], [
    {
      id: 'rsi-id',
      codeId: 'RSI_TYPED_V2',
      name: 'Relative Strength',
      description: 'Typed RSI output',
      sha256: 'rsi-hash',
      contractSchemaVersion: 2,
      outputSchema: {
        rsi: { kind: 'series', valueType: 'number', nullable: true },
        signal: { kind: 'series', valueType: 'number', nullable: false },
      },
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  ])

  assert.deepEqual(context.editorContext.indicatorsByTimeframe, {
    '15m': [{
      indicatorId: 'rsi-id',
      codeId: 'RSI_TYPED_V2',
      name: 'Relative Strength',
      description: 'Typed RSI output',
      contractSchemaVersion: 2,
      metadataAvailable: true,
      outputFields: [
        { name: 'rsi', valueType: 'number', nullable: true },
        { name: 'signal', valueType: 'number', nullable: false },
      ],
    }],
    '1h': [{
      indicatorId: 'ema-id',
      codeId: 'EMA_V1',
      name: 'EMA',
      description: 'Exponential moving average',
      contractSchemaVersion: 1,
      metadataAvailable: false,
      outputFields: [],
    }],
  })
})

test('editor context exposes published v3 output metadata', () => {
  const context = buildStrategyValidationContext([
    {
      blockId: 'indicators',
      indicators: [{
        id: 'indicators-macd',
        indicatorId: 'macd-id',
        codeId: 'MACD_V3',
        title: 'MACD',
        subtitle: 'Moving average convergence/divergence',
        tag: 'v3',
        timeframe: '1h',
      }],
    },
  ], ['1h'], [{
    id: 'macd-id',
    codeId: 'MACD_V3',
    name: 'MACD',
    description: 'Incremental MACD',
    sha256: 'macd-hash',
    contractSchemaVersion: 3,
    outputSchema: {
      macd: { kind: 'series', valueType: 'number', nullable: true },
      signal: { kind: 'series', valueType: 'number', nullable: false },
    },
    createdAt: '2026-01-01T00:00:00.000Z',
  }])

  assert.deepEqual(context.editorContext.indicatorsByTimeframe['1h'], [{
    indicatorId: 'macd-id',
    codeId: 'MACD_V3',
    name: 'MACD',
    description: 'Incremental MACD',
    contractSchemaVersion: 3,
    metadataAvailable: true,
    outputFields: [
      { name: 'macd', valueType: 'number', nullable: true },
      { name: 'signal', valueType: 'number', nullable: false },
    ],
  }])
})
