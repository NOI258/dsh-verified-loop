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

test('a timed-out run still resolves when a descendant keeps the stdio pipes open', async () => {
  const cwd = await tempDir()
  const verifier = new Verifier()
  const started = Date.now()
  // 子进程忽略 SIGTERM（由 2 秒后的 SIGKILL 收掉），同时派生一个脱离进程组的
  // 孙进程并让它继承 stdout。孙进程存活期间 `close` 不会触发，验证必须在硬截止
  // 时间内按已采集的证据返回，而不是永远挂住。
  const record = await verifier.run(
    {
      name: 'orphan',
      command:
        'node -e "process.on(\'SIGTERM\',()=>{}); require(\'child_process\').spawn(\'sleep\',[\'30\'],{stdio:\'inherit\',detached:true}).unref(); setTimeout(()=>{},20000)"',
      // 1.5s 给 node 启动留足余量：并行测试时启动慢会让 SIGTERM 在
      // 忽略信号的处理函数安装之前到达，孙进程就来不及持有管道。
      timeoutMs: 1_500,
    },
    { cwd, seq: 0 },
  )
  const elapsed = Date.now() - started
  assert.equal(record.timedOut, true)
  assert.equal(record.success, false)
  assert.equal(record.closeTimedOut, true)
  assert.equal(typeof record.stillRunning, 'boolean')
  assert.ok(elapsed < 12_000, `run took too long: ${elapsed}ms`)
})
