import assert from 'node:assert/strict'
import test from 'node:test'
import {
  hasStrategyChanges,
  restoredStrategySaveState,
  strategySaveStatusText,
} from '../src/services/strategyPersistenceState.ts'

test('default draft baseline stays clean until the document or name changes', () => {
  assert.equal(hasStrategyChanges('defaults', 'defaults', 'Untitled strategy', 'Untitled strategy'), false)
  assert.equal(hasStrategyChanges('edited', 'defaults', 'Untitled strategy', 'Untitled strategy'), true)
  assert.equal(hasStrategyChanges('defaults', 'defaults', 'Named draft', 'Untitled strategy'), true)
})

test('a failed create does not make an edited draft appear clean', () => {
  // The save error is presentation state; dirty detection compares against the
  // draft baseline so opening another strategy still requires confirmation.
  assert.equal(hasStrategyChanges('edited', 'defaults', 'Untitled strategy', 'Untitled strategy'), true)
})

test('restoring a strategy with a changed dataset is unsaved', () => {
  assert.equal(
    restoredStrategySaveState('document-with-fallback-dataset', 'saved-document', 'Strategy', 'Strategy'),
    'unsaved',
  )
  assert.equal(
    restoredStrategySaveState('saved-document', 'saved-document', 'Strategy', 'Strategy'),
    'saved',
  )
})

test('a first strategy creation reports saving before it has a persisted ID', () => {
  assert.equal(strategySaveStatusText('saving', false), 'Saving…')
  assert.equal(strategySaveStatusText('draft', false), 'Draft')
})
