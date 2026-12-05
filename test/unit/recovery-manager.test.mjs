import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTaskState } from '../../lib/state-store.js'
import { budgetSnapshot, decideRecovery, recordAttempt, remainingBudget } from '../../lib/recovery-manager.js'

/** Build a task state with optional overrides. */
function makeState(overrides = {}) {
  return { ...createTaskState({
    taskId: 't1',
    goal: 'test',
    cwd: '/tmp',
    sessionId: null,
    agentId: null,
    verifyCommands: [],
    requiredCommands: [],
  }), ...overrides }
}

/** Build a failure record. */
function makeFailure(overrides = {}) {
  return {
    id: 'f1',
    verificationId: 'v1',
    category: 'COMPILE_ERROR',
    command: 'tsc',
    exitCode: 2,
    stdout: '',
    stderr: 'error TS2322: bad',
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    timestamp: 1,
    fingerprint: 'COMPILE_ERROR:abc',
    classification: {
      category: 'COMPILE_ERROR',
      ruleId: 'tsc-diagnostics',
      evidence: ['error TS2322: bad'],
      confidence: 'certain',
      notes: [],
    },
    resolution: 'OPEN',
    ...overrides,
  }
}

test('first compile failure within budget retries', () => {
  const decision = decideRecovery({ state: makeState(), failure: makeFailure() })
  assert.equal(decision.action, 'RETRY')
  assert.equal(decision.ruleId, 'retry-first-attempt')
  assert.equal(decision.remainingBudget, 3)
})

test('exhausted budget stops and preserves evidence', () => {
  const state = makeState({ attempts: Array.from({ length: 3 }, (_, index) => ({
    id: `a${index}`,
    category: 'COMPILE_ERROR',
    fingerprint: 'COMPILE_ERROR:abc',
    attemptNumber: index + 1,
    action: 'RETRY',
    ruleId: 'retry-after-change',
    reason: 'r',
    decidedAt: index,
    seqWhenDecided: index,
    changedSincePreviousAttempt: true,
  })) })
  const decision = decideRecovery({ state, failure: makeFailure() })
  assert.equal(decision.action, 'STOP')
  assert.equal(decision.ruleId, 'budget-exhausted')
  assert.equal(remainingBudget(state, 'COMPILE_ERROR'), 0)
})

test('repeated signature without new evidence is refused even with budget left', () => {
  const previous = makeFailure({ id: 'f0', resolution: 'RETRIED' })
  const state = makeState({ failures: [previous], seq: 0 })
  const decision = decideRecovery({ state, failure: makeFailure({ id: 'f1' }) })
  assert.equal(decision.action, 'STOP')
  assert.equal(decision.ruleId, 'repeat-without-new-evidence')
})

test('a workspace change after the last attempt allows a retry', () => {
  const previous = makeFailure({ id: 'f0', resolution: 'RETRIED' })
  const state = makeState({
    failures: [previous],
    seq: 5,
    attempts: [{
      id: 'a1',
      category: 'COMPILE_ERROR',
      fingerprint: 'COMPILE_ERROR:abc',
      attemptNumber: 1,
      action: 'RETRY',
      ruleId: 'retry-first-attempt',
      reason: 'r',
      decidedAt: 1,
      seqWhenDecided: 2,
      changedSincePreviousAttempt: false,
    }],
  })
  const decision = decideRecovery({ state, failure: makeFailure({ id: 'f1' }) })
  assert.equal(decision.action, 'RETRY')
  assert.equal(decision.ruleId, 'retry-after-change')
})

test('environment errors route to the user instead of blind code edits', () => {
  const failure = makeFailure({ category: 'ENVIRONMENT_ERROR', fingerprint: 'ENVIRONMENT_ERROR:x' })
  const decision = decideRecovery({ state: makeState(), failure })
  assert.equal(decision.action, 'ASK_USER')
  assert.equal(decision.ruleId, 'environment-needs-human')
})

test('a still-running timed-out process blocks the retry', () => {
  const failure = makeFailure({ category: 'TIMEOUT', fingerprint: 'TIMEOUT:x', timedOut: true })
  const decision = decideRecovery({ state: makeState(), failure, processStillRunning: true })
  assert.equal(decision.action, 'STOP')
  assert.equal(decision.ruleId, 'timeout-process-alive')
})

test('command-not-found requires fixing configuration, not retrying', () => {
  const failure = makeFailure({ category: 'COMMAND_NOT_FOUND', fingerprint: 'COMMAND_NOT_FOUND:x' })
  const decision = decideRecovery({ state: makeState(), failure })
  assert.equal(decision.action, 'ASK_USER')
  assert.equal(decision.ruleId, 'command-config-needs-human')
})

test('recording an attempt persists the retry and resolves the old failure as retried', () => {
  const state = makeState()
  const failure = makeFailure()
  const decision = decideRecovery({ state, failure })
  const attempt = recordAttempt(state, failure, decision)
  assert.equal(attempt.attemptNumber, 1)
  assert.equal(state.attempts.length, 1)
  assert.equal(failure.resolution, 'RETRIED')
  assert.equal(remainingBudget(state, 'COMPILE_ERROR'), 2)
})

test('budget snapshot reports budget, used, and remaining for every category', () => {
  const state = makeState()
  const snapshot = budgetSnapshot(state)
  assert.equal(snapshot.COMPILE_ERROR.budget, 3)
  assert.equal(snapshot.COMPILE_ERROR.remaining, 3)
  assert.equal(snapshot.TIMEOUT.budget, 2)
  assert.equal(snapshot.COMMAND_NOT_FOUND.budget, 0)
})
