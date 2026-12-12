/**
 * Unified verification executor.
 *
 * Every verification is a real child process. The executor records the
 * complete original stdout/stderr (bounded only when the stream exceeds the
 * configured capture cap, with truncation marked explicitly), the exit code,
 * the duration, timeout state, and cancellation state. It never consults model
 * self-reports.
 */

import { spawn } from 'node:child_process'
import type { VerifyCommand, VerificationRecord } from './types.js'
import { LIMITS } from './types.js'
import { boundText, newId } from './util.js'

/** Thrown when the same command is already running in this process. */
export class VerificationAlreadyRunningError extends Error {
  readonly key: string

  constructor(key: string) {
    super(`verification already running: ${key}`)
    this.name = 'VerificationAlreadyRunningError'
    this.key = key
  }
}

/** Options for one verification run. */
export interface RunOptions {
  cwd: string
  /** Editing sequence number to stamp on the record. */
  seq: number
  /** Overrides the command timeout. */
  timeoutMs?: number
  /** Caller cancellation; aborts the whole process group. */
  signal?: AbortSignal
  /** Output capture cap per stream. */
  maxStreamBytes?: number
  /** Called once the child pid is known (used to persist the running record). */
  onSpawn?: (pid: number | null) => void
}

/** Stable in-process key for one command in one working directory. */
export function verificationKey(cwd: string, command: string): string {
  return `${cwd}\u0000${command}`
}

/** Whether a pid is still observable. Returns false when the check is denied. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM'
  }
}

/** Kill the whole process group where possible, the child elsewhere. */
function killTree(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (pid === undefined) return
  if (process.platform === 'win32') {
    try {
      child.kill(signal)
    } catch {
      /* already gone */
    }
    return
  }
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      child.kill(signal)
    } catch {
      /* already gone */
    }
  }
}

/** A close waiter that can also be settled by the caller. */
interface CloseWaiter {
  promise: Promise<{ code: number | null; signal: string | null }>
  /** Settle the waiter now, as if the child had closed without a code. */
  force: () => void
}

/**
 * Wait for a child to close, with an escape hatch.
 *
 * `close` only fires once every process holding the inherited stdio pipes has
 * exited. A grandchild that survives the kill keeps the pipes open, so a plain
 * `close` listener can wait forever. The caller arms `force()` on a hard
 * deadline so a timed-out run always resolves.
 */
function waitForClose(child: ReturnType<typeof spawn>): CloseWaiter {
  let settled = false
  let settle: (value: { code: number | null; signal: string | null }) => void = () => {}
  const promise = new Promise<{ code: number | null; signal: string | null }>(resolve => {
    settle = resolve
  })
  const finish = (code: number | null, signal: string | null): void => {
    if (settled) return
    settled = true
    settle({ code, signal })
  }
  child.once('close', (code, signal) => finish(code, signal ?? null))
  child.once('error', () => finish(null, null))
  return { promise, force: () => finish(null, null) }
}

/** The verification executor. One instance per plugin instance. */
export class Verifier {
  private readonly running = new Map<string, { pid: number | null; startedAt: number }>()
  private readonly maxStreamBytes: number

  constructor(maxStreamBytes: number = LIMITS.maxStreamBytes) {
    this.maxStreamBytes = maxStreamBytes
  }

  /** Whether this executor currently has the command in flight. */
  isRunning(cwd: string, command: string): boolean {
    return this.running.has(verificationKey(cwd, command))
  }

  /** Snapshot of in-flight commands (for diagnostics). */
  inFlight(): readonly string[] {
    return [...this.running.keys()]
  }

  /**
   * Run one configured verification command to completion, timeout, or
   * cancellation. Never throws for process failures: the record carries them.
   */
  async run(command: VerifyCommand, options: RunOptions): Promise<VerificationRecord> {
    const key = verificationKey(options.cwd, command.command)
    if (this.running.has(key)) throw new VerificationAlreadyRunningError(key)

    const timeoutMs = options.timeoutMs ?? command.timeoutMs
    const cap = options.maxStreamBytes ?? this.maxStreamBytes
    const startedAt = Date.now()
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let spawnError: string | null = null
    let timedOut = false
    let cancelled = false
    let stillRunning: boolean | null = null

    // `shell: true` lets users configure `npm test`, `cargo check`, or a
    // project script as one command line. The command always comes from
    // configuration; the plugin never guesses a project's test command.
    const child = spawn(command.command, {
      cwd: options.cwd,
      shell: true,
      detached: process.platform !== 'win32',
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })

    child.on('error', error => {
      spawnError = error.message
    })

    const capture = (chunks: Buffer[], currentBytes: number, chunk: Buffer): number => {
      const remaining = cap - currentBytes
      if (remaining > 0) {
        chunks.push(remaining >= chunk.byteLength ? chunk : chunk.subarray(0, remaining))
      }
      return currentBytes + chunk.byteLength
    }
    const recordStdout = (chunk: Buffer): void => {
      stdoutBytes = capture(stdoutChunks, stdoutBytes, chunk)
    }
    const recordStderr = (chunk: Buffer): void => {
      stderrBytes = capture(stderrChunks, stderrBytes, chunk)
    }
    child.stdout?.on('data', recordStdout)
    child.stderr?.on('data', recordStderr)

    const pid = child.pid ?? null
    this.running.set(key, { pid, startedAt })
    options.onSpawn?.(pid)

    let timeoutTimer: NodeJS.Timeout | undefined
    let killEscalation: NodeJS.Timeout | undefined
    let hardDeadline: NodeJS.Timeout | undefined
    let abortListener: (() => void) | undefined
    let closeTimedOut = false

    const waiter = waitForClose(child)

    const requestKill = (): void => {
      killTree(child, 'SIGTERM')
      killEscalation = setTimeout(() => {
        killTree(child, 'SIGKILL')
      }, 2_000)
      killEscalation.unref?.()
      // A surviving descendant can hold the stdio pipes open forever, so
      // `close` may never arrive. Guarantee the run resolves with the evidence
      // collected so far instead of hanging the whole loop.
      hardDeadline = setTimeout(() => {
        closeTimedOut = true
        child.stdout?.destroy()
        child.stderr?.destroy()
        waiter.force()
      }, 5_000)
      hardDeadline.unref?.()
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true
        requestKill()
      }, timeoutMs)
      timeoutTimer.unref?.()
    }

    if (options.signal !== undefined) {
      const signal = options.signal
      abortListener = (): void => {
        cancelled = true
        requestKill()
      }
      if (signal.aborted) abortListener()
      else signal.addEventListener('abort', abortListener, { once: true })
    }

    const closed = await waiter.promise
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
    if (killEscalation !== undefined) clearTimeout(killEscalation)
    if (hardDeadline !== undefined) clearTimeout(hardDeadline)
    if (abortListener !== undefined) options.signal?.removeEventListener('abort', abortListener)
    if (pid !== null && (timedOut || cancelled || closeTimedOut)) {
      // Confirm whether the original process is really gone: a timeout that
      // leaves a live process is not the same state as a clean kill.
      stillRunning = isProcessAlive(pid)
    }
    this.running.delete(key)

    const stdout = boundText(Buffer.concat(stdoutChunks), cap, stdoutBytes)
    const stderr = boundText(Buffer.concat(stderrChunks), cap, stderrBytes)
    const finishedAt = Date.now()
    const success = !timedOut && !cancelled && spawnError === null && closed.code === 0

    return {
      id: newId('verify'),
      commandName: command.name,
      command: command.command,
      cwd: options.cwd,
      exitCode: closed.code,
      signal: closed.signal,
      stdout: stdout.text,
      stderr: stderr.text,
      stdoutTruncated: stdoutBytes > cap,
      stderrTruncated: stderrBytes > cap,
      stdoutArtifact: null,
      stderrArtifact: null,
      timedOut,
      cancelled,
      stillRunning,
      closeTimedOut,
      durationMs: finishedAt - startedAt,
      startedAt,
      finishedAt,
      seq: options.seq,
      success,
      spawnError,
      classification: null,
    }
  }
}
