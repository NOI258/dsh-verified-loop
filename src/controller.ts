/**
 * Task controller: the single owner of task lifecycle and state transitions.
 *
 * Every phase change goes through {@link TaskController.transition}, which
 * enforces the declared state machine. Persistence happens after each unit of
 * progress, so an interrupted agent can resume from disk instead of from model
 * context.
 */

import { readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type {
  AttemptRecord,
  AuditReport,
  CompletionDecision,
  FailureRecord,
  ModifiedFileRecord,
  RecoveryDecision,
  TaskState,
  VerifyCommand,
  VerificationRecord,
} from './types.js'
import {
  FAILURE_CATEGORIES,
  LIMITS,
  assertTransition,
  canTransition,
  isTerminal,
} from './types.js'
import { StateStore, createTaskState } from './state-store.js'
import type { LoadResult } from './state-store.js'
import { Verifier, isProcessAlive, verificationKey } from './verifier.js'
import { classifyFailure, computeFingerprint } from './failure-classifier.js'
import { decideRecovery, recordAttempt } from './recovery-manager.js'
import { auditTask } from './diff-auditor.js'
import { evaluateCompletion } from './completion-gate.js'
import {
  atomicWriteFile,
  isNodeError,
  newId,
  sanitizeFileId,
  sha256,
  toPosixPath,
} from './util.js'
import { captureDirtySnapshot, gitHead, gitStatusLines, isGitRepository, parseStatusPath, relativePath } from './git.js'

/** The requested task does not exist on disk. */
export class TaskNotFoundError extends Error {
  constructor(taskId: string) {
    super(`task not found: ${taskId}`)
    this.name = 'TaskNotFoundError'
  }
}

/** A task with this id already exists; use resume instead. */
export class TaskAlreadyExistsError extends Error {
  constructor(taskId: string) {
    super(`task already exists: ${taskId}; resume it instead of starting a second one`)
    this.name = 'TaskAlreadyExistsError'
  }
}

/** The persisted state exists but cannot be trusted. */
export class StateCorruptedError extends Error {
  readonly path: string

  constructor(message: string, path: string) {
    super(message)
    this.name = 'StateCorruptedError'
    this.path = path
  }
}

/** A verification for the same command is still running. */
export class VerificationInFlightError extends Error {
  readonly command: string
  readonly pid: number | null

  constructor(command: string, pid: number | null) {
    super(`verification still running: ${command} (pid ${pid === null ? 'unknown' : String(pid)})`)
    this.name = 'VerificationInFlightError'
    this.command = command
    this.pid = pid
  }
}

/** The named verification command is not configured for this task. */
export class UnknownCommandError extends Error {
  constructor(name: string, known: readonly string[]) {
    super(`unknown verification command "${name}"; configured commands: ${known.join(', ') || '(none)'}`)
    this.name = 'UnknownCommandError'
  }
}

/** The task reached a terminal state and cannot accept more work in place. */
export class TaskTerminalError extends Error {
  constructor(taskId: string, status: string) {
    super(`task ${taskId} is in terminal state ${status}; start a new task`)
    this.name = 'TaskTerminalError'
  }
}

/** Input for {@link TaskController.startTask}. */
export interface StartTaskInput {
  goal: string
  cwd: string
  taskId?: string
  sessionId?: string | null
  agentId?: string | null
  verifyCommands?: VerifyCommand[]
  requiredCommands?: string[]
  retryBudget?: Partial<Record<FailureRecord['category'], number>>
}

/** Input for {@link TaskController.recordEdit}. */
export interface RecordEditInput {
  path: string
  /**
   * The before image captured before the tool wrote the file. `undefined`
   * means the caller did not capture one; such a record cannot be rolled back
   * safely and is marked accordingly instead of pretending otherwise.
   */
  beforeContent?: Buffer | null
  reason?: ModifiedFileRecord['reason']
}

/** Outcome of recording one edit. */
export interface RecordEditOutcome {
  state: TaskState
  record: ModifiedFileRecord
  rollbackable: boolean
}

/** Outcome of one verification run. */
export interface VerifyOutcome {
  state: TaskState
  verification: VerificationRecord
  failure: FailureRecord | null
}

/** Outcome of one recovery decision. */
export interface DecideOutcome {
  state: TaskState
  decision: RecoveryDecision
  attempt: AttemptRecord
}

/** Outcome of a safe rollback. */
export interface RollbackOutcome {
  state: TaskState
  restored: string[]
  skipped: Array<{ path: string; reason: string }>
  needsUser: boolean
}

/** Restore result with consistency warnings. */
export interface RestoreOutcome {
  state: TaskState
  warnings: string[]
}

/** Dependencies injected into the controller. */
export interface ControllerDeps {
  store: StateStore
  verifier?: Verifier
  log?: (message: string) => void
}

/** How many characters of one stream are stored inside the task JSON. */
const PERSISTED_STREAM_CHARS = 16 * 1024

/** Keep only the newest records of a bounded history. */
function keepTail<T>(items: T[], max: number): T[] {
  return items.length <= max ? items : items.slice(items.length - max)
}

/** Validate user-supplied verification commands without guessing any. */
function validateCommands(commands: VerifyCommand[]): VerifyCommand[] {
  const names = new Set<string>()
  for (const command of commands) {
    if (command.name.trim().length === 0) throw new Error('verification command name must not be empty')
    if (names.has(command.name)) throw new Error(`duplicate verification command name: ${command.name}`)
    names.add(command.name)
    if (command.command.trim().length === 0) throw new Error(`verification command "${command.name}" has an empty command line`)
    if (!Number.isFinite(command.timeoutMs) || command.timeoutMs <= 0) {
      throw new Error(`verification command "${command.name}" has an invalid timeoutMs`)
    }
  }
  return commands.map(command => ({ name: command.name, command: command.command, timeoutMs: Math.floor(command.timeoutMs) }))
}

/** The task lifecycle owner. */
export class TaskController {
  readonly store: StateStore
  readonly verifier: Verifier
  private readonly log: (message: string) => void

  constructor(deps: ControllerDeps) {
    this.store = deps.store
    this.verifier = deps.verifier ?? new Verifier()
    this.log = deps.log ?? (() => {})
  }

  /** Load a task or throw a typed error. */
  async load(taskId: string): Promise<TaskState> {
    const result: LoadResult = await this.store.loadTask(taskId)
    if (result.ok) return result.state
    if (result.code === 'NOT_FOUND') throw new TaskNotFoundError(taskId)
    throw new StateCorruptedError(`${result.code}: ${result.error}`, result.path)
  }

  /** Move a task through the declared state machine. */
  private transition(state: TaskState, to: TaskState['status']): void {
    if (state.status === to) return
    assertTransition(state.status, to)
    state.status = to
  }

  /** Trim unbounded history before every save. */
  private prune(state: TaskState): void {
    state.verifications = keepTail(state.verifications, LIMITS.maxVerifications)
    state.failures = keepTail(state.failures, LIMITS.maxFailures)
    state.attempts = keepTail(state.attempts, LIMITS.maxAttempts)
    state.modifiedFiles = keepTail(state.modifiedFiles, LIMITS.maxModifiedFiles)
  }

  /** Persist one unit of progress. */
  private async save(state: TaskState): Promise<void> {
    this.prune(state)
    await this.store.saveTask(state)
  }

  /**
   * Start a new task. Captures the real baseline first: whether git exists,
   * HEAD, pre-existing dirty files, and their hashes. Pre-existing user edits
   * are recorded as protected and are never reverted by the loop.
   */
  async startTask(input: StartTaskInput): Promise<TaskState> {
    const taskId = input.taskId ?? newId('task')
    const existing = await this.store.loadTask(taskId)
    if (existing.ok) throw new TaskAlreadyExistsError(taskId)
    if (existing.code !== 'NOT_FOUND') {
      throw new StateCorruptedError(`${existing.code}: ${existing.error}`, existing.path)
    }

    const cwd = resolve(input.cwd)
    let info
    try {
      info = await stat(cwd)
    } catch {
      throw new Error(`task working directory does not exist: ${cwd}`)
    }
    if (!info.isDirectory()) throw new Error(`task working directory is not a directory: ${cwd}`)

    const verifyCommands = validateCommands(input.verifyCommands ?? [])
    const known = new Set(verifyCommands.map(command => command.name))
    const requiredCommands = input.requiredCommands ?? []
    for (const name of requiredCommands) {
      if (!known.has(name)) throw new Error(`required command "${name}" is not configured`)
    }

    const state = createTaskState({
      taskId,
      goal: input.goal,
      cwd,
      sessionId: input.sessionId ?? null,
      agentId: input.agentId ?? null,
      verifyCommands,
      requiredCommands,
    })
    if (input.retryBudget !== undefined) {
      for (const category of FAILURE_CATEGORIES) {
        const value = input.retryBudget[category]
        if (value !== undefined) {
          if (!Number.isFinite(value) || value < 0) throw new Error(`invalid retry budget for ${category}`)
          state.retryBudget[category] = Math.floor(value)
        }
      }
    }

    const gitAvailable = await isGitRepository(cwd)
    if (gitAvailable) {
      const head = await gitHead(cwd)
      const lines = (await gitStatusLines(cwd)) ?? []
      const dirtyPaths = lines
        .map(line => parseStatusPath(line))
        .filter((path): path is string => path !== null)
      state.baseline = {
        gitAvailable: true,
        gitHead: head,
        gitStatus: lines,
        dirtyFiles: await captureDirtySnapshot(cwd, dirtyPaths),
        capturedAt: Date.now(),
        note: null,
      }
    } else {
      state.baseline = {
        gitAvailable: false,
        gitHead: null,
        gitStatus: [],
        dirtyFiles: [],
        capturedAt: Date.now(),
        note: 'cwd is not a git work tree; unexpected-file detection is limited',
      }
    }

    this.transition(state, 'READING')
    await this.save(state)
    if (input.sessionId !== undefined && input.sessionId !== null) {
      await this.store.saveSessionPointer(input.sessionId, taskId)
    }
    return state
  }

  /** Resume a persisted task and check the real workspace against it. */
  async restoreTask(taskId: string): Promise<RestoreOutcome> {
    const state = await this.load(taskId)
    const warnings: string[] = []
    if (state.running !== null) {
      if (state.running.pid !== null && isProcessAlive(state.running.pid)) {
        warnings.push(
          `a verification appears to still be running: ${state.running.command} (pid ${state.running.pid}); do not start it again`,
        )
      } else {
        warnings.push(
          `a running record without a live process exists for ${state.running.command}; the next verify will clear it`,
        )
      }
    }
    try {
      const info = await stat(state.cwd)
      if (!info.isDirectory()) warnings.push(`task cwd is not a directory: ${state.cwd}`)
    } catch {
      warnings.push(`task cwd is missing: ${state.cwd}`)
    }
    if (state.baseline.gitAvailable) {
      const head = await gitHead(state.cwd)
      if (state.baseline.gitHead !== null && head !== null && head !== state.baseline.gitHead) {
        warnings.push(
          `git HEAD changed since the task baseline (${state.baseline.gitHead.slice(0, 12)} -> ${head.slice(0, 12)})`,
        )
      }
      const lines = (await gitStatusLines(state.cwd)) ?? []
      if (lines.length !== state.baseline.gitStatus.length) {
        warnings.push(
          `git status file count changed since baseline (${state.baseline.gitStatus.length} -> ${lines.length}); inspect the audit before completing`,
        )
      }
    }
    return { state, warnings }
  }

  /**
   * Record one file the agent modified.
   *
   * The before image is kept only when it was captured before the write and is
   * small enough; otherwise the record is stored as not safely rollbackable
   * instead of inventing a before state.
   */
  async recordEdit(taskId: string, input: RecordEditInput): Promise<RecordEditOutcome> {
    const state = await this.load(taskId)
    if (isTerminal(state.status)) throw new TaskTerminalError(taskId, state.status)

    const absolute = resolve(state.cwd, input.path)
    const rel = relativePath(state.cwd, absolute)
    if (rel === null) throw new Error(`refusing to record a path outside the task cwd: ${input.path}`)

    let after: Buffer | null = null
    try {
      after = await readFile(absolute)
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') throw error
    }

    const existing = state.modifiedFiles.find(file => toPosixPath(file.path) === rel)
    let before: Buffer | null | undefined = existing === undefined ? input.beforeContent : undefined
    let rollbackable = existing?.rollbackable ?? false
    let beforeContent = existing?.beforeContent ?? null
    let beforeEncoding = existing?.beforeEncoding ?? null
    let beforeSha256 = existing?.beforeSha256 ?? null
    let beforeBytes = existing?.beforeBytes ?? null

    if (existing === undefined) {
      if (before === undefined) {
        // No pre-write capture: keep the change visible, but never claim it can
        // be rolled back safely.
        before = null
        rollbackable = false
      } else if (before !== null && before.byteLength <= LIMITS.maxSnapshotBytes) {
        beforeContent = before.toString('base64')
        beforeEncoding = 'base64'
        beforeSha256 = sha256(before)
        beforeBytes = before.byteLength
        rollbackable = true
      } else if (before !== null) {
        beforeSha256 = sha256(before)
        beforeBytes = before.byteLength
        rollbackable = false
      } else {
        // The file did not exist before. The loop never deletes files, so this
        // change is recorded but not rollbackable.
        rollbackable = false
      }
    }

    state.seq += 1
    const now = Date.now()
    if (existing === undefined) {
      const record: ModifiedFileRecord = {
        path: rel,
        seq: state.seq,
        firstSeenAt: now,
        lastSeenAt: now,
        beforeSha256,
        afterSha256: after === null ? null : sha256(after),
        beforeContent,
        beforeEncoding,
        beforeBytes,
        afterBytes: after === null ? null : after.byteLength,
        rollbackable,
        reason: input.reason ?? 'manual-record',
      }
      state.modifiedFiles.push(record)
      this.maybeEditing(state)
      await this.save(state)
      return { state, record, rollbackable }
    }

    existing.seq = state.seq
    existing.lastSeenAt = now
    existing.afterSha256 = after === null ? null : sha256(after)
    existing.afterBytes = after === null ? null : after.byteLength
    this.maybeEditing(state)
    await this.save(state)
    return { state, record: existing, rollbackable: existing.rollbackable }
  }

  /** Move the task to EDITING when the state machine allows it. */
  private maybeEditing(state: TaskState): void {
    if (canTransition(state.status, 'EDITING')) this.transition(state, 'EDITING')
  }

  /** Persist one stream to an artifact file when it exceeds the in-state cap. */
  private async persistArtifact(verificationId: string, stream: 'stdout' | 'stderr', text: string): Promise<string | null> {
    if (text.length <= PERSISTED_STREAM_CHARS) return null
    const path = join(this.store.root, 'artifacts', `${sanitizeFileId(verificationId)}.${stream}.txt`)
    await atomicWriteFile(path, text)
    return path
  }

  /**
   * Run one configured verification command.
   *
   * The running marker is persisted before the process starts, so a crashed or
   * interrupted agent can detect a still-live verification instead of starting
   * a duplicate.
   */
  async verify(
    taskId: string,
    commandName: string,
    options: { signal?: AbortSignal; timeoutMs?: number; commandOverride?: VerifyCommand } = {},
  ): Promise<VerifyOutcome> {
    const state = await this.load(taskId)
    if (isTerminal(state.status)) throw new TaskTerminalError(taskId, state.status)

    const command =
      options.commandOverride ??
      state.verifyCommands.find(candidate => candidate.name === commandName)
    if (command === undefined) throw new UnknownCommandError(commandName, state.verifyCommands.map(candidate => candidate.name))
    if (!state.verifyCommands.some(candidate => candidate.name === command.name)) {
      // Ad-hoc verification must still be named and validated, never guessed.
      state.verifyCommands.push({ ...command })
    }

    if (state.running !== null) {
      const alive = state.running.pid !== null && isProcessAlive(state.running.pid)
      if (alive) throw new VerificationInFlightError(state.running.command, state.running.pid)
      state.notes.push(
        `cleared stale running record for ${state.running.command} (pid ${state.running.pid ?? 'unknown'} not alive)`,
      )
      state.running = null
    }
    if (this.verifier.isRunning(state.cwd, command.command)) {
      throw new VerificationInFlightError(command.command, null)
    }

    this.transition(state, 'VERIFYING')
    state.running = {
      key: verificationKey(state.cwd, command.command),
      commandName: command.name,
      command: command.command,
      startedAt: Date.now(),
      pid: null,
    }
    await this.save(state)

    const pendingSaves: Array<Promise<void>> = []
    let verification: VerificationRecord
    try {
      verification = await this.verifier.run(command, {
        cwd: state.cwd,
        seq: state.seq,
        timeoutMs: options.timeoutMs ?? command.timeoutMs,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        onSpawn: pid => {
          if (state.running !== null) state.running.pid = pid
          pendingSaves.push(
            this.save(state).catch(error => {
              this.log(`dsh-verified-loop: failed to persist running pid: ${String(error)}`)
            }),
          )
        },
      })
    } finally {
      await Promise.allSettled(pendingSaves)
    }

    state.running = null

    const stdoutArtifact = await this.persistArtifact(verification.id, 'stdout', verification.stdout)
    const stderrArtifact = await this.persistArtifact(verification.id, 'stderr', verification.stderr)
    const storedStream = (text: string): string =>
      text.length <= PERSISTED_STREAM_CHARS ? text : `${text.slice(0, PERSISTED_STREAM_CHARS)}\n… [full output stored in the artifact file]`
    const persisted: VerificationRecord = {
      ...verification,
      stdout: storedStream(verification.stdout),
      stderr: storedStream(verification.stderr),
      stdoutArtifact,
      stderrArtifact,
    }
    state.verifications.push(persisted)

    let failure: FailureRecord | null = null
    if (verification.cancelled) {
      state.lastError = `verification cancelled: ${command.command}`
      this.transition(state, 'NEEDS_USER')
    } else if (verification.success) {
      // A successful run resolves earlier unresolved failures for the same
      // command: the evidence they required now exists.
      for (const candidate of state.failures) {
        if (
          candidate.command === command.command &&
          (candidate.resolution === 'OPEN' || candidate.resolution === 'RETRIED')
        ) {
          candidate.resolution = 'RESOLVED'
        }
      }
      state.lastError = null
    } else {
      const input = {
        command: command.command,
        exitCode: verification.exitCode,
        signal: verification.signal,
        timedOut: verification.timedOut,
        stdout: verification.stdout,
        stderr: verification.stderr,
        spawnError: verification.spawnError,
      }
      const classification = classifyFailure(input)
      failure = {
        id: newId('failure'),
        verificationId: verification.id,
        category: classification.category,
        command: command.command,
        exitCode: verification.exitCode,
        stdout: persisted.stdout,
        stderr: persisted.stderr,
        stdoutTruncated: verification.stdoutTruncated || stdoutArtifact !== null,
        stderrTruncated: verification.stderrTruncated || stderrArtifact !== null,
        timedOut: verification.timedOut,
        timestamp: Date.now(),
        fingerprint: computeFingerprint(input, classification),
        classification,
        resolution: 'OPEN',
      }
      persisted.classification = classification
      state.failures.push(failure)
      state.lastError = `${classification.category}: ${classification.evidence[0] ?? command.command}`
      this.transition(state, 'ANALYZING')
    }

    await this.save(state)
    return { state, verification: persisted, failure }
  }

  /** Ask the recovery manager what to do next, persist the attempt, move state. */
  async decide(
    taskId: string,
    failureId: string,
    options: { processStillRunning?: boolean | null } = {},
  ): Promise<DecideOutcome> {
    const state = await this.load(taskId)
    if (isTerminal(state.status)) throw new TaskTerminalError(taskId, state.status)
    const failure = state.failures.find(candidate => candidate.id === failureId)
    if (failure === undefined) throw new Error(`failure not found: ${failureId}`)
    if (failure.resolution === 'RESOLVED') throw new Error(`failure already resolved: ${failureId}`)

    const decision = decideRecovery({
      state,
      failure,
      processStillRunning: options.processStillRunning ?? null,
    })
    const attempt = recordAttempt(state, failure, decision)

    if (decision.action === 'RETRY') {
      // RETRYING -> EDITING is the next transition taken by recordEdit; moving
      // here records the decision without pretending the code changed yet.
      this.transition(state, 'RETRYING')
    } else if (decision.action === 'ROLLBACK') {
      this.transition(state, 'RECOVERING')
    } else {
      this.transition(state, 'NEEDS_USER')
    }
    state.lastError = `${decision.action}: ${decision.reason}`
    await this.save(state)
    return { state, decision, attempt }
  }

  /** Run a read-only diff audit against the real workspace. */
  async audit(taskId: string): Promise<{ state: TaskState; report: AuditReport }> {
    const state = await this.load(taskId)
    const report = await auditTask(state, { cwd: state.cwd })
    state.audit = report
    if (!isTerminal(state.status) && canTransition(state.status, 'AUDITING')) {
      this.transition(state, 'AUDITING')
    }
    await this.save(state)
    return { state, report }
  }

  /**
   * Evaluate the completion gate. When possible this forces a fresh audit
   * first, so COMPLETED is never granted on a stale diff check.
   */
  async complete(taskId: string): Promise<{ state: TaskState; decision: CompletionDecision }> {
    const state = await this.load(taskId)
    if (isTerminal(state.status)) {
      const decision: CompletionDecision = {
        verdict:
          state.status === 'COMPLETED'
            ? 'COMPLETED'
            : state.status === 'PARTIALLY_VERIFIED'
              ? 'PARTIALLY_VERIFIED'
              : 'REJECTED',
        reasons: [`task is already in terminal state ${state.status}`],
        checkedAt: Date.now(),
      }
      state.completion = decision
      await this.save(state)
      return { state, decision }
    }

    if (state.status !== 'AUDITING') {
      if (!canTransition(state.status, 'AUDITING')) {
        const decision: CompletionDecision = {
          verdict: 'REJECTED',
          reasons: [
            `task is in ${state.status}; a successful verification is required before the final audit`,
          ],
          checkedAt: Date.now(),
        }
        state.completion = decision
        await this.save(state)
        return { state, decision }
      }
      const report = await auditTask(state, { cwd: state.cwd })
      state.audit = report
      this.transition(state, 'AUDITING')
    }

    const decision = evaluateCompletion(state)
    state.completion = decision
    if (decision.verdict === 'COMPLETED') this.transition(state, 'COMPLETED')
    else if (decision.verdict === 'PARTIALLY_VERIFIED') this.transition(state, 'PARTIALLY_VERIFIED')
    else if (canTransition(state.status, 'EDITING')) this.transition(state, 'EDITING')
    await this.save(state)
    return { state, decision }
  }

  /**
   * Restore recorded files to their before images.
   *
   * Safety rules: only files this task recorded, only when the current content
   * still equals the hash the loop observed, never delete a file, never run a
   * destructive git command. Anything else becomes NEEDS_USER with the reason.
   */
  async rollback(taskId: string): Promise<RollbackOutcome> {
    const state = await this.load(taskId)
    if (isTerminal(state.status)) throw new TaskTerminalError(taskId, state.status)
    if (!canTransition(state.status, 'RECOVERING')) {
      throw new Error(`cannot roll back from state ${state.status}`)
    }
    this.transition(state, 'RECOVERING')

    const restored: string[] = []
    const skipped: Array<{ path: string; reason: string }> = []
    for (const record of state.modifiedFiles) {
      const absolute = resolve(state.cwd, record.path)
      const rel = relativePath(state.cwd, absolute)
      if (rel === null) {
        skipped.push({ path: record.path, reason: 'path is outside the task cwd' })
        continue
      }
      if (!record.rollbackable || record.beforeContent === null || record.beforeEncoding !== 'base64') {
        skipped.push({ path: record.path, reason: 'no complete before image was captured' })
        continue
      }
      if (record.beforeSha256 === null) {
        skipped.push({ path: record.path, reason: 'file did not exist before this task; refusing to delete it' })
        continue
      }
      let current: Buffer | null = null
      try {
        current = await readFile(absolute)
      } catch (error) {
        if (!isNodeError(error) || error.code !== 'ENOENT') throw error
      }
      if (current === null) {
        skipped.push({ path: record.path, reason: 'file was deleted after the loop recorded it' })
        continue
      }
      if (record.afterSha256 !== null && sha256(current) !== record.afterSha256) {
        skipped.push({ path: record.path, reason: 'file changed outside the recorded edit; user changes are preserved' })
        continue
      }
      const before = Buffer.from(record.beforeContent, 'base64')
      await atomicWriteFile(absolute, before)
      restored.push(record.path)
    }

    const needsUser = skipped.length > 0
    this.transition(state, needsUser ? 'NEEDS_USER' : 'ROLLED_BACK')
    state.lastError = needsUser
      ? `rollback incomplete: ${skipped.map(entry => `${entry.path} (${entry.reason})`).join('; ')}`
      : null
    await this.save(state)
    return { state, restored, skipped, needsUser }
  }

  /** Escalate the task to a human without pretending it finished. */
  async escalate(taskId: string, reason: string): Promise<TaskState> {
    const state = await this.load(taskId)
    if (isTerminal(state.status)) throw new TaskTerminalError(taskId, state.status)
    state.lastError = reason
    this.transition(state, 'NEEDS_USER')
    await this.save(state)
    return state
  }

  /** Read the full captured output of one verification from the state file. */
  async readVerificationStream(
    taskId: string,
    verificationId: string,
    stream: 'stdout' | 'stderr',
  ): Promise<{ text: string; fromArtifact: boolean }> {
    const state = await this.load(taskId)
    const verification = state.verifications.find(candidate => candidate.id === verificationId)
    if (verification === undefined) throw new Error(`verification not found: ${verificationId}`)
    const artifactPath = stream === 'stdout' ? verification.stdoutArtifact : verification.stderrArtifact
    if (artifactPath !== null) {
      try {
        return { text: await readFile(artifactPath, 'utf8'), fromArtifact: true }
      } catch (error) {
        this.log(`dsh-verified-loop: artifact missing ${artifactPath}: ${String(error)}`)
      }
    }
    return { text: stream === 'stdout' ? verification.stdout : verification.stderr, fromArtifact: false }
  }
}
