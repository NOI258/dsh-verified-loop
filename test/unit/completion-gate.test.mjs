import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTaskState } from '../../lib/state-store.js'
import { evaluateCompletion } from '../../lib/completion-gate.js'

/** Build a state with one required command named `unit`. */
function makeState(overrides = {}) {
  return {
    ...createTaskState({
      taskId: 't1',
      goal: 'make the build pass',
      cwd: '/tmp',
      sessionId: null,
      agentId: null,
      verifyCommands: [{ name: 'unit', command: 'node --test', timeoutMs: 1000 }],
      requiredCommands: ['unit'],
    }),
    ...overrides,
  }
}

/** A successful verification record. */
function success(seq = 1) {
  return {
    id: 'v1',
    commandName: 'unit',
    command: 'node --test',
    cwd: '/tmp',
    exitCode: 0,
    signal: null,
    stdout: 'ok',
    stderr: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutArtifact: null,
    stderrArtifact: null,
    timedOut: false,
    cancelled: false,
    stillRunning: null,
    durationMs: 10,
    startedAt: 10,
    finishedAt: 20,
    seq,
    success: true,
    spawnError: null,
    classification: null,
  }
}

/** A clean, fresh audit report. */
function cleanAudit(checkedAt) {
  return {
    ok: true,
    gitAvailable: true,
    checkedAt,
    baseStatus: [],
    currentStatus: [],
    changedFiles: [],
    unexpectedFiles: [],
    unverifiedFiles: [],
    dependencyChanges: [],
    openFailures: [],
    issues: [],
  }
}

test('no configured command can only be PARTIALLY_VERIFIED, never COMPLETED', () => {
  const state = makeState({ verifyCommands: [], requiredCommands: [] })
  const decision = evaluateCompletion(state)
  assert.equal(decision.verdict, 'PARTIALLY_VERIFIED')
  assert.ok(decision.reasons.some(reason => reason.includes('no verification commands')))
})

test('configured command without any run is rejected', () => {
  const decision = evaluateCompletion(makeState())
  assert.equal(decision.verdict, 'REJECTED')
})

test('successful run without an audit is rejected', () => {
  const state = makeState({ verifications: [success()] })
  const decision = evaluateCompletion(state)
  assert.equal(decision.verdict, 'REJECTED')
  assert.ok(decision.reasons.some(reason => reason.includes('audit')))
})

test('full evidence yields COMPLETED', () => {
  const state = makeState({
    verifications: [success(1)],
    modifiedFiles: [{
      path: 'a.ts',
      seq: 1,
      firstSeenAt: 1,
      lastSeenAt: 5,
      beforeSha256: null,
      afterSha256: 'x',
      beforeContent: null,
      beforeEncoding: null,
      beforeBytes: null,
      afterBytes: 1,
      rollbackable: false,
      reason: 'tool-write',
    }],
    audit: cleanAudit(10),
  })
  const decision = evaluateCompletion(state)
  assert.equal(decision.verdict, 'COMPLETED')
})

test('stale audit older than the last edit is rejected', () => {
  const state = makeState({
    verifications: [success(1)],
    modifiedFiles: [{
      path: 'a.ts',
      seq: 1,
      firstSeenAt: 1,
      lastSeenAt: 100,
      beforeSha256: null,
      afterSha256: 'x',
      beforeContent: null,
      beforeEncoding: null,
      beforeBytes: null,
      afterBytes: 1,
      rollbackable: false,
      reason: 'tool-write',
    }],
    audit: cleanAudit(10),
  })
  const decision = evaluateCompletion(state)
  assert.equal(decision.verdict, 'REJECTED')
  assert.ok(decision.reasons.some(reason => reason.includes('older than the last recorded file edit')))
})

test('an unresolved failure blocks completion', () => {
  const state = makeState({
    verifications: [success(1)],
    audit: cleanAudit(10),
    failures: [{
      id: 'f1',
      verificationId: 'v0',
      category: 'ASSERTION_FAILURE',
      command: 'node --test',
      exitCode: 1,
      stdout: '',
      stderr: 'AssertionError',
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      timestamp: 1,
      fingerprint: 'ASSERTION_FAILURE:x',
      classification: { category: 'ASSERTION_FAILURE', ruleId: 'node-test-failure', evidence: ['AssertionError'], confidence: 'certain', notes: [] },
      resolution: 'OPEN',
    }],
  })
  const decision = evaluateCompletion(state)
  assert.equal(decision.verdict, 'REJECTED')
  assert.ok(decision.reasons.some(reason => reason.includes('unresolved failure')))
})

test('a last run that failed blocks completion even after an earlier success', () => {
  const failed = { ...success(2), id: 'v2', exitCode: 1, success: false }
  const state = makeState({ verifications: [success(1), failed], audit: cleanAudit(10) })
  const decision = evaluateCompletion(state)
  assert.equal(decision.verdict, 'REJECTED')
  assert.ok(decision.reasons.some(reason => reason.includes('failed on its last run')))
})

test('a verification still in flight blocks completion', () => {
  const state = makeState({
    running: { key: 'k', commandName: 'unit', command: 'node --test', startedAt: 1, pid: 123 },
  })
  const decision = evaluateCompletion(state)
  assert.equal(decision.verdict, 'REJECTED')
  assert.ok(decision.reasons.some(reason => reason.includes('in flight')))
})

test('an empty goal is rejected', () => {
  const state = makeState({ goal: '   ', verifications: [success()], audit: cleanAudit(10) })
  const decision = evaluateCompletion(state)
  assert.equal(decision.verdict, 'REJECTED')
})
