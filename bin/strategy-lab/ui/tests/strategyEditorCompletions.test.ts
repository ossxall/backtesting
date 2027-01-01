import assert from 'node:assert/strict'
import test from 'node:test'
import { CompletionContext } from '@codemirror/autocomplete'
import { javascript } from '@codemirror/lang-javascript'
import { EditorState } from '@codemirror/state'
import {
  getStrategyCompletions,
  getStrategyHoverInfo,
} from '../src/services/strategyEditorCompletions.ts'
import type { StrategyEditorContext } from '../src/services/strategyValidationContext.ts'

const timeframes = ['15m', '1h']
const editorContext: StrategyEditorContext = {
  indicatorsByTimeframe: {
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
      codeId: 'EMA_V2',
      name: 'Exponential Moving Average',
      description: 'Typed EMA output',
      contractSchemaVersion: 2,
      metadataAvailable: true,
      outputFields: [
        { name: 'ma', valueType: 'number', nullable: false },
      ],
    }],
  },
}

function complete(
  sourceWithCursor: string,
  explicit = false,
  context = editorContext,
) {
  const position = sourceWithCursor.indexOf('|')
  assert.notEqual(position, -1, 'test source must include a cursor marker')
  const source = sourceWithCursor.slice(0, position) + sourceWithCursor.slice(position + 1)
  const state = EditorState.create({
    doc: source,
    extensions: [javascript({ typescript: true })],
  })
  return getStrategyCompletions(
    new CompletionContext(state, position, explicit),
    timeframes,
    context,
  )
}

function labels(
  sourceWithCursor: string,
  explicit = false,
  context = editorContext,
): string[] {
  return complete(sourceWithCursor, explicit, context)?.options.map((option) => option.label) ?? []
}

function hoverInfo(sourceWithCursor: string) {
  const position = sourceWithCursor.indexOf('|')
  assert.notEqual(position, -1, 'test source must include a cursor marker')
  const source = sourceWithCursor.slice(0, position) + sourceWithCursor.slice(position + 1)
  const state = EditorState.create({
    doc: source,
    extensions: [javascript({ typescript: true })],
  })
  return getStrategyHoverInfo(state, position, editorContext)
}

test('handler parameter suggestions are limited to the destructured handler context', () => {
  const result = complete(`const onTimeframeClose = {
  "15m": ({ ca|ndle, indicators }) => undefined,
};`)

  assert.deepEqual(result?.options.map((option) => option.label), [
    'candle',
    'indicators',
    'timeframes',
    'index',
    'decisionTime',
  ])
})

test('handler keys suggest only selected, unused timeframes', () => {
  const result = complete(`const onTimeframeClose = {
  "15|": () => undefined,
  "1h": () => undefined,
};`)

  assert.deepEqual(result?.options.map((option) => option.label), ['15m'])
  assert.equal(result?.options[0]?.apply, '15m')
})

test('candle member access suggests only candle fields', () => {
  assert.deepEqual(labels(`const onTimeframeClose = {
  "15m": ({ candle }) => candle.cl|,
};`), [
    'open',
    'high',
    'low',
    'close',
    'volume',
    'time',
    'index',
  ])
})

test('indicator lookup suggestions follow the handler timeframe and preserve quotes', () => {
  const result = complete(`const onTimeframeClose = {
  "15m": ({ indicators }) => indicators.get("RS|"),
};`)

  assert.deepEqual(result?.options.map((option) => option.label), ['RSI_TYPED_V2'])
  assert.equal(result?.from, `const onTimeframeClose = {
  "15m": ({ indicators }) => indicators.get("`.length)
  assert.equal(result?.options[0]?.apply, 'RSI_TYPED_V2')
  assert.equal(result?.options[0]?.detail, 'Relative Strength')
  assert.match(String(result?.options[0]?.info), /Typed RSI output/)
})

test('timeframe lookup suggests selected timeframes inside the quoted argument', () => {
  const result = complete(`const onTimeframeClose = {
  "15m": ({ timeframes }) => timeframes.get("1|"),
};`)

  assert.deepEqual(result?.options.map((option) => option.label), ['15m', '1h'])
  assert.equal(result?.options[1]?.apply, '1h')
})

test('cross-timeframe indicator lookup uses the destination timeframe', () => {
  assert.deepEqual(labels(`const onTimeframeClose = {
  "15m": ({ timeframes }) => timeframes.get("1h")?.indicators.get("E|"),
};`), ['EMA_V2'])
})

test('indicator aliases retain the destination timeframe scope', () => {
  assert.deepEqual(labels(`const onTimeframeClose = {
  "15m": ({ timeframes }) => {
    const higherTimeframeIndicators = timeframes.get("1h")?.indicators;
    return higherTimeframeIndicators.get("E|");
  },
};`), ['EMA_V2'])
})

test('snapshot field suggestions expose only typed fields and their nullability', () => {
  const result = complete(`const onTimeframeClose = {
  "15m": ({ indicators }) => {
    const rsi = indicators.get("RSI_TYPED_V2");
    const value = rsi.current?.r|;
  },
};`)

  assert.deepEqual(result?.options.map((option) => option.label), ['rsi', 'signal'])
  assert.equal(result?.options[0]?.detail, 'number | null')
  assert.equal(result?.options[1]?.detail, 'number')
  assert.match(String(result?.options[1]?.info), /snapshot can be null/)
})

test('snapshot field suggestions resolve a local cross-timeframe snapshot', () => {
  assert.deepEqual(labels(`const onTimeframeClose = {
  "15m": ({ timeframes }) => {
    const frame = timeframes.get("1h");
    const ema = frame?.indicators.get("EMA_V2");
    const value = ema?.current?.m|;
  },
};`), ['ma'])
})

test('legacy indicators do not get inferred output field suggestions', () => {
  const legacyContext: StrategyEditorContext = {
    indicatorsByTimeframe: {
      '15m': [{
        indicatorId: 'legacy-id',
        codeId: 'RSI_V1',
        name: 'Legacy RSI',
        description: 'Untyped legacy indicator',
        contractSchemaVersion: 1,
        metadataAvailable: true,
        outputFields: [],
      }],
      '1h': [],
    },
  }
  assert.equal(complete(`const onTimeframeClose = {
  "15m": ({ indicators }) => {
    const rsi = indicators.get("RSI_V1");
    const value = rsi.current?.r|;
  },
};`, false, legacyContext), null)
})

test('hover help explains handler data, candle fields, and nullable indicator output', () => {
  const contextHelp = hoverInfo(`const onTimeframeClose = {
  "15m": ({ timeframes }) => timeframes|,
};`)
  assert.match(contextHelp?.text ?? '', /snapshot or its candle may be null/)

  const indicatorHelp = hoverInfo(`const onTimeframeClose = {
  "15m": ({ indicators }) => indicators.get("RSI_TYPED_V2|"),
};`)
  assert.match(indicatorHelp?.text ?? '', /Relative Strength \(RSI_TYPED_V2\)/)
  assert.match(indicatorHelp?.text ?? '', /Typed RSI output/)

  const candleHelp = hoverInfo(`const onTimeframeClose = {
  "15m": ({ candle }) => candle.clo|se,
};`)
  assert.match(candleHelp?.text ?? '', /Closing price/)
  assert.match(candleHelp?.text ?? '', /number/)

  const outputHelp = hoverInfo(`const onTimeframeClose = {
  "15m": ({ indicators }) => {
    const rsi = indicators.get("RSI_TYPED_V2");
    const value = rsi.current?.r|si;
  },
};`)
  assert.match(outputHelp?.text ?? '', /number \| null/)
  assert.match(outputHelp?.text ?? '', /snapshot may also be null/)
})

test('action suggestions are offered only for the action property', () => {
  assert.deepEqual(labels(`const onTimeframeClose = {
  "15m": () => ({ action: "B|" }),
};`), ['BUY', 'SELL', 'HOLD'])

  assert.equal(complete(`const onTimeframeClose = {
  "15m": () => ({ act|ion: "BUY" }),
};`), null)
  assert.equal(complete(`const onTimeframeClose = {
  "15m": () => someIdentifier|,
};`), null)
})

test('snippets require an explicit completion request', () => {
  const code = `const onTimeframeClose = {
  "15m": ({ indicators }) => {
    |
  },
};`

  assert.equal(complete(code), null)
  assert.ok(labels(code, true).includes('Check rsi is numeric'))
  assert.ok(labels(code, true).includes('Read current and previous rsi'))
  assert.ok(labels(code, true).includes('Return a decision'))
})
