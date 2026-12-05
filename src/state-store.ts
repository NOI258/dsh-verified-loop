/**
 * Durable task state.
 *
 * Design constraints taken from the project requirements:
 *  - one file per task (a large shared history file must not be rewritten on
 *    every tool call),
 *  - atomic replace (temp file + fsync + rename) so a crash never leaves a
 *    half-written state file,
 *  - a cross-process lock so two DSH processes cannot clobber one task,
 *  - corrupt files fail safely: they are reported, never overwritten,
 *  - explicit schema version plus a migration hook,
 *  - a session pointer so a resumed session knows its active task without
 *    trusting model context.
 */

import { mkdir, open, readdir, readFile, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { TaskState, TaskStatus, FailureCategory } from './types.js'
import { FAILURE_CATEGORIES, SCHEMA_VERSION, defaultRetryBudget } from './types.js'
import {
  atomicWriteFile,
  isNodeError,
  isRecord,
  newId,
  parseJson,
  readNumber,
  readString,
  sanitizeFileId,
} from './util.js'

/** How long to wait for a busy task lock before giving up. */
const LOCK_WAIT_MS = 5_000
/** A lock file older than this is treated as abandoned. */
const LOCK_STALE_MS = 15_000

/** Discriminated result of a state load. */
export type LoadResult =
  | { ok: true; state: TaskState; path: string }
  | {
      ok: false
      code: 'NOT_FOUND' | 'CORRUPT' | 'INCOMPATIBLE' | 'INVALID'
      path: string
      error: string
    }

/** Resolve the state directory from config or the DSH profile layout. */
export function resolveStateDir(configured: string | undefined, profileDir: string | undefined): string {
  if (configured !== undefined && configured.length > 0) return configured
  const profile = profileDir ?? join(process.env.HOME ?? process.cwd(), '.dsh')
  return join(profile, 'verified-loop')
}

/** Per-process queue plus a cross-process file lock, keyed by lock path. */
function createMutex(lockPath: string): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()

  async function withFileLock<T>(fn: () => Promise<T>): Promise<T> {
    await mkdir(dirname(lockPath), { recursive: true })
    const startedAt = Date.now()
    let handle
    for (;;) {
      try {
        handle = await open(lockPath, 'wx')
        break
      } catch (error) {
        if (!isNodeError(error) || error.code !== 'EEXIST') throw error
        let stale = false
        try {
          const info = await stat(lockPath)
          stale = Date.now() - info.mtimeMs > LOCK_STALE_MS
        } catch {
          // Vanished between open and stat: retry the open.
        }
        if (stale) {
          await unlink(lockPath).catch(() => {})
          continue
        }
        if (Date.now() - startedAt > LOCK_WAIT_MS) {
          throw new Error(`dsh-verified-loop: task lock busy > ${LOCK_WAIT_MS}ms: ${lockPath}`)
        }
        await new Promise(resolve => setTimeout(resolve, 5))
      }
    }
    try {
      await handle.writeFile(`${process.pid} ${Date.now()}\n`).catch(() => {})
      return await fn()
    } finally {
      await handle.close().catch(() => {})
      await unlink(lockPath).catch(() => {})
    }
  }

  return function withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = tail.then(() => withFileLock(fn), () => withFileLock(fn))
    tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}

/** Normalize an untrusted persisted object into a TaskState, or null. */
function normalizeTask(raw: unknown): TaskState | null {
  if (!isRecord(raw)) return null
  const status = readString(raw, 'status', '')
  const taskId = readString(raw, 'taskId', '')
  if (taskId.length === 0) return null
  const known: readonly TaskStatus[] = [
    'IDLE',
    'READING',
    'EDITING',
    'VERIFYING',
    'ANALYZING',
    'RETRYING',
    'RECOVERING',
    'AUDITING',
    'COMPLETED',
    'PARTIALLY_VERIFIED',
    'FAILED',
    'NEEDS_USER',
    'ROLLED_BACK',
  ]
  if (!known.includes(status as TaskStatus)) return null

  const budget = isRecord(raw.retryBudget) ? raw.retryBudget : {}
  const retryBudget = defaultRetryBudget()
  for (const category of FAILURE_CATEGORIES) {
    const value = budget[category as FailureCategory]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      retryBudget[category] = Math.floor(value)
    }
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    taskId,
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : null,
    agentId: typeof raw.agentId === 'string' ? raw.agentId : null,
    goal: readString(raw, 'goal', ''),
    cwd: readString(raw, 'cwd', process.cwd()),
    status: status as TaskStatus,
    createdAt: readNumber(raw, 'createdAt', Date.now()),
    updatedAt: readNumber(raw, 'updatedAt', Date.now()),
    seq: readNumber(raw, 'seq', 0),
    retryBudget,
    verifyCommands: Array.isArray(raw.verifyCommands)
      ? raw.verifyCommands.filter(isRecord).map(command => ({
          name: readString(command, 'name', 'verify'),
          command: readString(command, 'command', ''),
          timeoutMs: readNumber(command, 'timeoutMs', 120_000),
        }))
      : [],
    requiredCommands: Array.isArray(raw.requiredCommands)
      ? raw.requiredCommands.filter((value): value is string => typeof value === 'string')
      : [],
    attempts: Array.isArray(raw.attempts) ? (raw.attempts as TaskState['attempts']) : [],
    verifications: Array.isArray(raw.verifications) ? (raw.verifications as TaskState['verifications']) : [],
    failures: Array.isArray(raw.failures) ? (raw.failures as TaskState['failures']) : [],
    modifiedFiles: Array.isArray(raw.modifiedFiles) ? (raw.modifiedFiles as TaskState['modifiedFiles']) : [],
    baseline: isRecord(raw.baseline)
      ? ({
          gitAvailable: raw.baseline.gitAvailable === true,
          gitHead: typeof raw.baseline.gitHead === 'string' ? raw.baseline.gitHead : null,
          gitStatus: Array.isArray(raw.baseline.gitStatus)
            ? raw.baseline.gitStatus.filter((value): value is string => typeof value === 'string')
            : [],
          dirtyFiles: Array.isArray(raw.baseline.dirtyFiles)
            ? (raw.baseline.dirtyFiles as TaskState['baseline']['dirtyFiles'])
            : [],
          capturedAt: readNumber(raw.baseline, 'capturedAt', Date.now()),
          note: typeof raw.baseline.note === 'string' ? raw.baseline.note : null,
        } satisfies TaskState['baseline'])
      : {
          gitAvailable: false,
          gitHead: null,
          gitStatus: [],
          dirtyFiles: [],
          capturedAt: Date.now(),
          note: 'baseline missing from persisted state',
        },
    audit: isRecord(raw.audit) ? (raw.audit as unknown as TaskState['audit']) : null,
    completion: isRecord(raw.completion) ? (raw.completion as unknown as TaskState['completion']) : null,
    lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
    reminder: isRecord(raw.reminder)
      ? ({
          pending: raw.reminder.pending === true,
          deliveredAt: typeof raw.reminder.deliveredAt === 'number' ? raw.reminder.deliveredAt : null,
          deliveredInTurn: readNumber(raw.reminder, 'deliveredInTurn', 0),
          turn: typeof raw.reminder.turn === 'number' ? raw.reminder.turn : null,
        } satisfies TaskState['reminder'])
      : { pending: false, deliveredAt: null, deliveredInTurn: 0, turn: null },
    running: isRecord(raw.running)
      ? ({
          key: readString(raw.running, 'key', ''),
          commandName: readString(raw.running, 'commandName', ''),
          command: readString(raw.running, 'command', ''),
          startedAt: readNumber(raw.running, 'startedAt', Date.now()),
          pid: typeof raw.running.pid === 'number' ? raw.running.pid : null,
        } satisfies NonNullable<TaskState['running']>)
      : null,
    notes: Array.isArray(raw.notes) ? raw.notes.filter((value): value is string => typeof value === 'string') : [],
  }
}

/** Create a fresh task state in the IDLE phase. */
export function createTaskState(input: {
  taskId: string
  goal: string
  cwd: string
  sessionId: string | null
  agentId: string | null
  verifyCommands: TaskState['verifyCommands']
  requiredCommands: string[]
  retryBudget?: TaskState['retryBudget']
}): TaskState {
  const now = Date.now()
  return {
    schemaVersion: SCHEMA_VERSION,
    taskId: input.taskId,
    sessionId: input.sessionId,
    agentId: input.agentId,
    goal: input.goal,
    cwd: input.cwd,
    status: 'IDLE',
    createdAt: now,
    updatedAt: now,
    seq: 0,
    retryBudget: input.retryBudget ?? defaultRetryBudget(),
    verifyCommands: input.verifyCommands,
    requiredCommands: input.requiredCommands,
    attempts: [],
    verifications: [],
    failures: [],
    modifiedFiles: [],
    baseline: {
      gitAvailable: false,
      gitHead: null,
      gitStatus: [],
      dirtyFiles: [],
      capturedAt: now,
      note: null,
    },
    audit: null,
    completion: null,
    lastError: null,
    reminder: { pending: false, deliveredAt: null, deliveredInTurn: 0, turn: null },
    running: null,
    notes: [],
  }
}

/** Durable per-task state store rooted at one directory. */
export class StateStore {
  readonly root: string
  private readonly locks = new Map<string, <T>(fn: () => Promise<T>) => Promise<T>>()
  private readonly lastSerialized = new Map<string, string>()

  constructor(root: string) {
    this.root = root
  }

  private taskPath(taskId: string): string {
    return join(this.root, 'tasks', `${sanitizeFileId(taskId)}.json`)
  }

  private sessionPath(sessionKey: string): string {
    return join(this.root, 'sessions', `${sanitizeFileId(sessionKey)}.json`)
  }

  private withTaskLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const key = sanitizeFileId(taskId)
    let mutex = this.locks.get(key)
    if (mutex === undefined) {
      mutex = createMutex(join(this.root, 'locks', `${key}.lock`))
      this.locks.set(key, mutex)
    }
    return mutex(fn)
  }

  /** Load one task; a corrupt file is reported, never rewritten or deleted. */
  async loadTask(taskId: string): Promise<LoadResult> {
    const path = this.taskPath(taskId)
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        return { ok: false, code: 'NOT_FOUND', path, error: `no persisted state for task "${taskId}"` }
      }
      return { ok: false, code: 'CORRUPT', path, error: `cannot read state file: ${String(error)}` }
    }
    const parsed = parseJson(text)
    if (!parsed.ok) {
      return { ok: false, code: 'CORRUPT', path, error: `state file is not valid JSON: ${parsed.error}` }
    }
    if (!isRecord(parsed.value)) {
      return { ok: false, code: 'INVALID', path, error: 'state file root is not an object' }
    }
    const version = readNumber(parsed.value, 'schemaVersion', 0)
    if (version > SCHEMA_VERSION) {
      return {
        ok: false,
        code: 'INCOMPATIBLE',
        path,
        error: `state schemaVersion ${version} is newer than supported ${SCHEMA_VERSION}`,
      }
    }
    const state = normalizeTask(parsed.value)
    if (state === null) {
      return { ok: false, code: 'INVALID', path, error: 'state file is missing required fields or has an unknown status' }
    }
    return { ok: true, state, path }
  }

  /** Save one task atomically. Skips the write when nothing changed. */
  async saveTask(state: TaskState): Promise<void> {
    state.updatedAt = Date.now()
    const serialized = JSON.stringify(state, null, 2)
    const path = this.taskPath(state.taskId)
    await this.withTaskLock(state.taskId, async () => {
      if (this.lastSerialized.get(path) === serialized) return
      await atomicWriteFile(path, `${serialized}\n`)
      this.lastSerialized.set(path, serialized)
    })
  }

  /** List persisted task ids. */
  async listTasks(): Promise<string[]> {
    try {
      const entries = await readdir(join(this.root, 'tasks'))
      const ids: string[] = []
      for (const entry of entries) {
        if (!entry.endsWith('.json')) continue
        const result = await this.loadTask(entry.slice(0, -'.json'.length))
        if (result.ok) ids.push(result.state.taskId)
      }
      return ids.sort()
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return []
      throw error
    }
  }

  /** Remove the persisted state of one task. Only used by explicit user action. */
  async removeTask(taskId: string): Promise<boolean> {
    return this.withTaskLock(taskId, async () => {
      try {
        await unlink(this.taskPath(taskId))
        return true
      } catch (error) {
        if (isNodeError(error) && error.code === 'ENOENT') return false
        throw error
      }
    })
  }

  /** Read the active task id for one session key. */
  async loadSessionPointer(sessionKey: string): Promise<string | null> {
    try {
      const text = await readFile(this.sessionPath(sessionKey), 'utf8')
      const parsed = parseJson(text)
      if (!parsed.ok || !isRecord(parsed.value)) return null
      return typeof parsed.value.taskId === 'string' ? parsed.value.taskId : null
    } catch {
      return null
    }
  }

  /** Persist the active task id for one session key. */
  async saveSessionPointer(sessionKey: string, taskId: string): Promise<void> {
    await atomicWriteFile(
      this.sessionPath(sessionKey),
      `${JSON.stringify({ sessionKey, taskId, updatedAt: Date.now() }, null, 2)}\n`,
    )
  }

  /** Clear the active task pointer for one session key. */
  async clearSessionPointer(sessionKey: string): Promise<void> {
    try {
      await unlink(this.sessionPath(sessionKey))
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') throw error
    }
  }
}

/** New task id with a readable prefix. */
export function newTaskId(): string {
  return newId('task')
}
