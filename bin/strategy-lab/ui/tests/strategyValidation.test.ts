import assert from 'node:assert/strict'
import test from 'node:test'
import { isCurrentStrategyValidation } from '../src/services/strategyValidation.ts'

test('stale validation responses cannot replace diagnostics for newer code', () => {
  const controller = new AbortController()
  const expected = { revision: 4, source: 'old source', contextKey: 'old context' }

  assert.equal(isCurrentStrategyValidation(expected, {
    revision: 5,
    source: 'new source',
    contextKey: 'new context',
  }, controller.signal), false)
  assert.equal(isCurrentStrategyValidation(expected, {
    revision: 4,
    source: 'old source',
    contextKey: 'new context',
  }, controller.signal), false)
  assert.equal(isCurrentStrategyValidation(expected, expected, controller.signal), true)

  controller.abort()
  assert.equal(isCurrentStrategyValidation(expected, expected, controller.signal), false)
})
