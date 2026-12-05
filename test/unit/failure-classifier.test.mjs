import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyFailure, computeFingerprint, normalizeForFingerprint } from '../../lib/failure-classifier.js'

/** Build a classification input with sensible defaults. */
function input(overrides) {
  return {
    command: 'npm test',
    exitCode: 1,
    signal: null,
    timedOut: false,
    stdout: '',
    stderr: '',
    spawnError: null,
    ...overrides,
  }
}

test('timeout is classified from the process flag before any content rule', () => {
  const result = classifyFailure(input({ timedOut: true, exitCode: null, signal: 'SIGTERM', stderr: 'error TS2322: bad' }))
  assert.equal(result.category, 'TIMEOUT')
  assert.equal(result.ruleId, 'timeout')
  assert.equal(result.confidence, 'certain')
})

test('compile failure from TypeScript diagnostics', () => {
  const result = classifyFailure(
    input({
      command: 'npx tsc --noEmit',
      exitCode: 2,
      stdout: 'src/a.ts(3,7): error TS2322: Type \'string\' is not assignable to type \'number\'.',
    }),
  )
  assert.equal(result.category, 'COMPILE_ERROR')
  assert.equal(result.ruleId, 'tsc-diagnostics')
  assert.match(result.evidence[0], /error TS2322/)
})

test('compile failure from rustc diagnostics', () => {
  const result = classifyFailure(
    input({ command: 'cargo check', exitCode: 101, stderr: 'error[E0425]: cannot find value `x` in this scope\n' }),
  )
  assert.equal(result.category, 'COMPILE_ERROR')
})

test('assertion failure from node:test output', () => {
  const result = classifyFailure(
    input({
      command: 'npm test',
      exitCode: 1,
      stdout: 'not ok 1 - adds numbers\n# fail 1',
      stderr: 'AssertionError [ERR_ASSERTION]: 3 !== 4',
    }),
  )
  assert.equal(result.category, 'ASSERTION_FAILURE')
  assert.equal(result.ruleId, 'node-test-failure')
  assert.ok(result.evidence.some(line => line.includes('not ok 1')))
})

test('command not found from exit code 127', () => {
  const result = classifyFailure(input({ command: 'definitely-not-a-command', exitCode: 127, stderr: 'sh: 1: definitely-not-a-command: not found' }))
  assert.equal(result.category, 'COMMAND_NOT_FOUND')
  assert.equal(result.ruleId, 'exit-127')
})

test('command not found from a spawn ENOENT error', () => {
  const result = classifyFailure(input({ command: 'x', exitCode: null, spawnError: 'spawn x ENOENT' }))
  assert.equal(result.category, 'COMMAND_NOT_FOUND')
  assert.equal(result.ruleId, 'spawn-enoent')
})

test('environment error from ENOSPC', () => {
  const result = classifyFailure(input({ command: 'npm run build', stderr: 'npm ERR! ENOSPC: no space left on device' }))
  assert.equal(result.category, 'ENVIRONMENT_ERROR')
})

test('permission error from EACCES', () => {
  const result = classifyFailure(input({ command: './run.sh', exitCode: 1, stderr: 'EACCES: permission denied, open ./run.sh' }))
  assert.equal(result.category, 'PERMISSION_ERROR')
})

test('dependency error from a registry 404', () => {
  const result = classifyFailure(
    input({ command: 'npm install', exitCode: 1, stderr: 'npm ERR! code E404\nnpm ERR! 404 Not Found - GET https://registry.npmjs.org/nope' }),
  )
  assert.equal(result.category, 'DEPENDENCY_ERROR')
  assert.equal(result.ruleId, 'package-manager-missing-dependency')
})

test('unknown failure keeps raw output and states the uncertainty', () => {
  const result = classifyFailure(input({ command: './mystery', exitCode: 9, stderr: 'kaboom' }))
  assert.equal(result.category, 'UNKNOWN_ERROR')
  assert.equal(result.confidence, 'unknown')
  assert.deepEqual(result.evidence, [])
  assert.ok(result.notes.some(note => note.includes('exitCode=9')))
})

test('fingerprint is stable across paths and line numbers, but category-specific', () => {
  const a = classifyFailure(
    input({ command: 'tsc', exitCode: 2, stdout: '/home/a/project/src/a.ts(10,3): error TS2322: bad type' }),
  )
  const b = classifyFailure(
    input({ command: 'tsc', exitCode: 2, stdout: '/tmp/b/project/src/a.ts(99,7): error TS2322: bad type' }),
  )
  const fa = computeFingerprint(input({}), a)
  const fb = computeFingerprint(input({}), b)
  assert.equal(fa, fb, 'same diagnostic must hash identically after normalization')
  assert.match(fa, /^COMPILE_ERROR:/)
  assert.equal(normalizeForFingerprint('/x/foo.ts(1,2): error TS1: a'), '<path>/foo.ts(<line>,<col>): error TS1: a')
})

test('stdout-only assertion output is still classified', () => {
  const result = classifyFailure(input({ command: 'node --test', stdout: '✕ fails\n  AssertionError: nope' }))
  assert.equal(result.category, 'ASSERTION_FAILURE')
})
