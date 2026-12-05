import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Verifier, VerificationAlreadyRunningError } from '../../lib/verifier.js'
import { tempDir } from '../helpers.mjs'

test('successful command records exit code, streams, and duration', async () => {
  const cwd = await tempDir()
  const verifier = new Verifier()
  const record = await verifier.run(
    { name: 'echo', command: 'node -e "process.stdout.write(\'hello\'); process.stderr.write(\'warn\')"', timeoutMs: 5_000 },
    { cwd, seq: 3 },
  )
  assert.equal(record.success, true)
  assert.equal(record.exitCode, 0)
  assert.equal(record.stdout, 'hello')
  assert.equal(record.stderr, 'warn')
  assert.equal(record.timedOut, false)
  assert.equal(record.cancelled, false)
  assert.equal(record.seq, 3)
  assert.ok(record.durationMs >= 0)
  assert.equal(record.stdoutTruncated, false)
})

test('failing command records the original nonzero exit code and stderr', async () => {
  const cwd = await tempDir()
  const verifier = new Verifier()
  const record = await verifier.run(
    { name: 'fail', command: 'node -e "process.stderr.write(\'boom\'); process.exit(3)"', timeoutMs: 5_000 },
    { cwd, seq: 0 },
  )
  assert.equal(record.success, false)
  assert.equal(record.exitCode, 3)
  assert.equal(record.stderr, 'boom')
})

test('timeout kills the process and flags it', async () => {
  const cwd = await tempDir()
  const verifier = new Verifier()
  const started = Date.now()
  const record = await verifier.run(
    { name: 'slow', command: 'node -e "setTimeout(() => {}, 20000)"', timeoutMs: 300 },
    { cwd, seq: 0 },
  )
  const elapsed = Date.now() - started
  assert.equal(record.success, false)
  assert.equal(record.timedOut, true)
  // The kill must actually terminate the run rather than waiting 20s.
  assert.ok(elapsed < 10_000, `timeout took too long: ${elapsed}ms`)
  assert.equal(typeof record.stillRunning, 'boolean')
})

test('cancellation through AbortSignal is recorded', async () => {
  const cwd = await tempDir()
  const verifier = new Verifier()
  const aborter = new AbortController()
  const pending = verifier.run(
    { name: 'slow', command: 'node -e "setTimeout(() => {}, 20000)"', timeoutMs: 30_000 },
    { cwd, seq: 0, signal: aborter.signal },
  )
  setTimeout(() => aborter.abort(), 200)
  const record = await pending
  assert.equal(record.cancelled, true)
  assert.equal(record.success, false)
})

test('missing command is recorded with exit code 127', async () => {
  const cwd = await tempDir()
  const verifier = new Verifier()
  const record = await verifier.run(
    { name: 'missing', command: 'definitely-not-a-command-xyz', timeoutMs: 5_000 },
    { cwd, seq: 0 },
  )
  assert.equal(record.success, false)
  assert.equal(record.exitCode, 127)
})

test('the same command cannot run twice concurrently', async () => {
  const cwd = await tempDir()
  const verifier = new Verifier()
  const command = { name: 'slow', command: 'node -e "setTimeout(() => {}, 3000)"', timeoutMs: 5_000 }
  const first = verifier.run(command, { cwd, seq: 0 })
  await assert.rejects(verifier.run(command, { cwd, seq: 0 }), VerificationAlreadyRunningError)
  await first
})

test('output beyond the capture cap is truncated and marked', async () => {
  const cwd = await tempDir()
  const verifier = new Verifier(1_000)
  const record = await verifier.run(
    { name: 'loud', command: 'node -e "process.stdout.write(\'x\'.repeat(5000))"', timeoutMs: 5_000 },
    { cwd, seq: 0 },
  )
  assert.equal(record.stdoutTruncated, true)
  assert.match(record.stdout, /output truncated at 1000 bytes/)
})

test('onSpawn reports a real pid', async () => {
  const cwd = await tempDir()
  const verifier = new Verifier()
  let pid = null
  const record = await verifier.run(
    { name: 'quick', command: 'node -e "process.exit(0)"', timeoutMs: 5_000 },
    { cwd, seq: 0, onSpawn: value => { pid = value } },
  )
  assert.ok(Number.isInteger(pid) && pid > 0)
  assert.equal(record.success, true)
})
