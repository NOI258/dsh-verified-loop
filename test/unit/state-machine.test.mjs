import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ALLOWED_TRANSITIONS,
  IllegalTaskTransitionError,
  assertTransition,
  canTransition,
  isActive,
  isTerminal,
} from '../../lib/types.js'

test('declared transitions are accepted', () => {
  assert.equal(canTransition('IDLE', 'READING'), true)
  assert.equal(canTransition('READING', 'EDITING'), true)
  assert.equal(canTransition('EDITING', 'VERIFYING'), true)
  assert.equal(canTransition('VERIFYING', 'ANALYZING'), true)
  assert.equal(canTransition('ANALYZING', 'RETRYING'), true)
  assert.equal(canTransition('RETRYING', 'EDITING'), true)
  assert.equal(canTransition('VERIFYING', 'AUDITING'), true)
  assert.equal(canTransition('AUDITING', 'COMPLETED'), true)
  assert.equal(canTransition('AUDITING', 'PARTIALLY_VERIFIED'), true)
})

test('terminal states cannot transition anywhere', () => {
  for (const terminal of ['COMPLETED', 'PARTIALLY_VERIFIED', 'FAILED', 'NEEDS_USER', 'ROLLED_BACK']) {
    assert.deepEqual(ALLOWED_TRANSITIONS[terminal], [])
    assert.equal(isTerminal(terminal), true)
    assert.equal(isActive(terminal), false)
  }
})

test('illegal transitions throw a typed error', () => {
  assert.throws(() => assertTransition('IDLE', 'COMPLETED'), IllegalTaskTransitionError)
  try {
    assertTransition('COMPLETED', 'EDITING')
    assert.fail('must throw')
  } catch (error) {
    assert.equal(error.name, 'IllegalTaskTransitionError')
    assert.equal(error.from, 'COMPLETED')
    assert.equal(error.to, 'EDITING')
    assert.match(error.message, /COMPLETED -> EDITING/)
  }
})

test('isActive covers in-flight phases only', () => {
  assert.equal(isActive('IDLE'), false)
  assert.equal(isActive('READING'), true)
  assert.equal(isActive('VERIFYING'), true)
  assert.equal(isActive('AUDITING'), true)
})
