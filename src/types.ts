/**
 * Shared types, constants, and the task state machine of dsh-verified-loop.
 *
 * The task state machine is data, not prose: legal transitions are declared once
 * in {@link ALLOWED_TRANSITIONS} and enforced by {@link assertTransition}. Every
 * module that wants to move a task through a phase goes through the controller,
 * which is the only place allowed to call the transition guard.
 */

/** Stable plugin name used by Cordis and by the bundle patch. */
export const PLUGIN_NAME = 'dsh-verified-loop'

/** On-disk schema version. Bumped whenever the persisted shape changes. */
export const SCHEMA_VERSION = 1

/** Bounds that keep runtime state from growing without limit. */
export const LIMITS = {
  /** Keep at most this many verification records per task. */
  maxVerifications: 50,
  /** Keep at most this many failure records per task. */
  maxFailures: 50,
  /** Keep at most this many attempt records per task. */
  maxAttempts: 200,
  /** Keep at most this many modified file records per task. */
  maxModifiedFiles: 200,
  /** Per-stream capture cap before truncation is recorded explicitly. */
  maxStreamBytes: 1024 * 1024,
  /** Per-file before-image cap that still allows safe rollback. */
  maxSnapshotBytes: 256 * 1024,
  /** Maximum number of reminder injections per task turn (no infinite loops). */
  maxReminders: 1,
} as const

/** Task lifecycle states. Terminal states never transition back in place. */
export type TaskStatus =
  | 'IDLE'
  | 'READING'
  | 'EDITING'
  | 'VERIFYING'
  | 'ANALYZING'
  | 'RETRYING'
  | 'RECOVERING'
  | 'AUDITING'
  | 'COMPLETED'
  | 'PARTIALLY_VERIFIED'
  | 'FAILED'
  | 'NEEDS_USER'
  | 'ROLLED_BACK'

/** Legal state transitions. Anything absent here is rejected. */
export const ALLOWED_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  IDLE: ['READING'],
  READING: ['EDITING', 'VERIFYING', 'FAILED', 'NEEDS_USER'],
  EDITING: ['VERIFYING', 'RECOVERING', 'FAILED', 'NEEDS_USER'],
  VERIFYING: ['EDITING', 'ANALYZING', 'AUDITING', 'RECOVERING', 'FAILED', 'NEEDS_USER'],
  ANALYZING: ['EDITING', 'RETRYING', 'RECOVERING', 'VERIFYING', 'FAILED', 'NEEDS_USER'],
  RETRYING: ['EDITING', 'RECOVERING', 'FAILED', 'NEEDS_USER'],
  RECOVERING: ['EDITING', 'ROLLED_BACK', 'FAILED', 'NEEDS_USER'],
  AUDITING: ['EDITING', 'VERIFYING', 'RECOVERING', 'COMPLETED', 'PARTIALLY_VERIFIED', 'FAILED', 'NEEDS_USER'],
  COMPLETED: [],
  PARTIALLY_VERIFIED: [],
  FAILED: [],
  NEEDS_USER: [],
  ROLLED_BACK: [],
}

/** Failure categories supported by the first version. */
export type FailureCategory =
  | 'COMPILE_ERROR'
  | 'ASSERTION_FAILURE'
  | 'TIMEOUT'
  | 'ENVIRONMENT_ERROR'
  | 'COMMAND_NOT_FOUND'
  | 'PERMISSION_ERROR'
  | 'DEPENDENCY_ERROR'
  | 'UNKNOWN_ERROR'

/** Every failure category in a stable order (used for budgets and reports). */
export const FAILURE_CATEGORIES: readonly FailureCategory[] = [
  'COMPILE_ERROR',
  'ASSERTION_FAILURE',
  'TIMEOUT',
  'ENVIRONMENT_ERROR',
  'COMMAND_NOT_FOUND',
  'PERMISSION_ERROR',
  'DEPENDENCY_ERROR',
  'UNKNOWN_ERROR',
]

/** Actor-driven recovery actions. */
export type RecoveryAction = 'RETRY' | 'STOP' | 'ROLLBACK' | 'ASK_USER'

/** A verification command supplied by the user or the project configuration. */
export interface VerifyCommand {
  /** Stable command name, e.g. `unit`, `build`, `typecheck`. */
  name: string
  /** Full shell command line. Executed through the platform shell. */
  command: string
  /** Hard timeout in milliseconds. */
  timeoutMs: number
}

/** Structured classification result; keeps the raw evidence next to the label. */
export interface FailureClassification {
  category: FailureCategory
  /** Stable rule identifier, e.g. `tsc-diagnostics`, `node-test-fail`. */
  ruleId: string
  /** Raw matching lines from stdout/stderr. Never a paraphrase. */
  evidence: string[]
  /** How strongly the rule supports the category. */
  confidence: 'certain' | 'probable' | 'unknown'
  /** Short machine-readable notes about why other categories were ruled out. */
  notes: string[]
}

/** One executed verification, with the complete original output. */
export interface VerificationRecord {
  id: string
  commandName: string
  command: string
  cwd: string
  exitCode: number | null
  signal: string | null
  stdout: string
  stderr: string
  stdoutTruncated: boolean
  stderrTruncated: boolean
  /** Artifact file holding the full stream when it exceeded the in-state cap. */
  stdoutArtifact: string | null
  stderrArtifact: string | null
  timedOut: boolean
  /** Whether the caller cancelled the run through an AbortSignal. */
  cancelled: boolean
  /**
   * After a timeout kill, whether the original process was still observable.
   * `null` when the check does not apply (normal exit).
   */
  stillRunning: boolean | null
  /**
   * True when the kill deadline expired before the process closed, so the
   * record was settled from partial evidence. `stillRunning` then reports the
   * observed process state at that moment.
   */
  closeTimedOut?: boolean
  durationMs: number
  startedAt: number
  finishedAt: number
  /** Editing sequence number observed when this run started. */
  seq: number
  success: boolean
  /** Present when the process could not be spawned at all. */
  spawnError: string | null
  classification: FailureClassification | null
}

/** The persistent form of a failure. Keeps the complete original output. */
export interface FailureRecord {
  id: string
  verificationId: string
  category: FailureCategory
  command: string
  exitCode: number | null
  stdout: string
  stderr: string
  stdoutTruncated: boolean
  stderrTruncated: boolean
  timedOut: boolean
  timestamp: number
  /** Stable error signature used to detect repeats without new evidence. */
  fingerprint: string
  classification: FailureClassification
  resolution: 'OPEN' | 'RETRIED' | 'RESOLVED' | 'STOPPED' | 'ROLLED_BACK'
}

/** One recovery decision, persisted so budgets survive restarts. */
export interface AttemptRecord {
  id: string
  category: FailureCategory
  fingerprint: string
  /** Number of attempts already consumed for this category. */
  attemptNumber: number
  action: RecoveryAction
  ruleId: string
  reason: string
  decidedAt: number
  seqWhenDecided: number
  /** Whether the workspace changed since the previous attempt in this category. */
  changedSincePreviousAttempt: boolean
}

/** One file the plugin recorded as modified during the current task. */
export interface ModifiedFileRecord {
  /** Path relative to the task cwd, POSIX separators. */
  path: string
  /** Editing sequence number recorded when this file was last observed. */
  seq: number
  firstSeenAt: number
  lastSeenAt: number
  /** SHA-256 of the before image, or null when the file did not exist. */
  beforeSha256: string | null
  afterSha256: string | null
  /** Base64 before image (always base64 so binary files round-trip), when kept. */
  beforeContent: string | null
  beforeEncoding: 'base64' | null
  beforeBytes: number | null
  afterBytes: number | null
  /** Whether the recorded before image is complete enough to restore safely. */
  rollbackable: boolean
  reason: 'tool-write' | 'tool-edit' | 'manual-record' | 'git-detected'
}

/** Baseline captured when a task starts; protects pre-existing user edits. */
export interface BaselineSnapshot {
  gitAvailable: boolean
  gitHead: string | null
  /** Porcelain status lines present before the task started. */
  gitStatus: string[]
  /** Content snapshots of files that were already dirty when the task started. */
  dirtyFiles: Array<{ path: string; sha256: string | null }>
  capturedAt: number
  /** Why the baseline could not be captured fully, when applicable. */
  note: string | null
}

/** Diff-audit issue. Blocking issues prevent COMPLETED. */
export interface AuditIssue {
  code: string
  severity: 'blocking' | 'warning' | 'info'
  detail: string
}

/** Result of the final diff audit. */
export interface AuditReport {
  ok: boolean
  gitAvailable: boolean
  checkedAt: number
  baseStatus: string[]
  currentStatus: string[]
  changedFiles: string[]
  unexpectedFiles: string[]
  unverifiedFiles: string[]
  dependencyChanges: string[]
  openFailures: string[]
  issues: AuditIssue[]
}

/** Completion-gate verdict. */
export type CompletionVerdict = 'COMPLETED' | 'PARTIALLY_VERIFIED' | 'REJECTED'

/** Result of the completion gate. */
export interface CompletionDecision {
  verdict: CompletionVerdict
  reasons: string[]
  checkedAt: number
}

/** Recovery decision produced by the recovery manager. */
export interface RecoveryDecision {
  action: RecoveryAction
  category: FailureCategory
  ruleId: string
  reason: string
  remainingBudget: number
  evidence: string[]
}

/** Reminder bookkeeping for the turn-stopping soft guard. */
export interface ReminderState {
  pending: boolean
  deliveredAt: number | null
  /** Number of reminders delivered during the current turn. */
  deliveredInTurn: number
  turn: number | null
}

/** The complete, persisted state of one engineering task. */
export interface TaskState {
  schemaVersion: number
  taskId: string
  sessionId: string | null
  agentId: string | null
  goal: string
  cwd: string
  status: TaskStatus
  createdAt: number
  updatedAt: number
  /** Monotonic edit sequence: incremented on every recorded file change. */
  seq: number
  retryBudget: Record<FailureCategory, number>
  verifyCommands: VerifyCommand[]
  /** Command names that must succeed at least once after the last edit. */
  requiredCommands: string[]
  attempts: AttemptRecord[]
  verifications: VerificationRecord[]
  failures: FailureRecord[]
  modifiedFiles: ModifiedFileRecord[]
  baseline: BaselineSnapshot
  audit: AuditReport | null
  completion: CompletionDecision | null
  lastError: string | null
  reminder: ReminderState
  /**
   * The verification currently believed to be running, persisted so a resumed
   * process can detect and refuse to duplicate the same command.
   */
  running: RunningVerification | null
  notes: string[]
}

/** A verification the plugin believes is (or was last seen) in flight. */
export interface RunningVerification {
  key: string
  commandName: string
  command: string
  startedAt: number
  pid: number | null
}

/** Default per-category automatic retry budgets. */
export function defaultRetryBudget(): Record<FailureCategory, number> {
  return {
    COMPILE_ERROR: 3,
    ASSERTION_FAILURE: 3,
    TIMEOUT: 2,
    ENVIRONMENT_ERROR: 1,
    COMMAND_NOT_FOUND: 0,
    PERMISSION_ERROR: 0,
    DEPENDENCY_ERROR: 1,
    UNKNOWN_ERROR: 1,
  }
}

/** Thrown when a caller attempts an illegal state transition. */
export class IllegalTaskTransitionError extends Error {
  readonly from: TaskStatus
  readonly to: TaskStatus

  constructor(from: TaskStatus, to: TaskStatus) {
    super(`illegal task state transition: ${from} -> ${to}`)
    this.name = 'IllegalTaskTransitionError'
    this.from = from
    this.to = to
  }
}

/** Whether `from -> to` is declared legal by the state machine. */
export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to)
}

/** Enforce the state machine. Throws {@link IllegalTaskTransitionError}. */
export function assertTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransition(from, to)) throw new IllegalTaskTransitionError(from, to)
}

/** Whether a terminal state can no longer make progress in place. */
export function isTerminal(status: TaskStatus): boolean {
  return ALLOWED_TRANSITIONS[status].length === 0
}

/** Whether a task is still in flight (has not reached a terminal state). */
export function isActive(status: TaskStatus): boolean {
  return status !== 'IDLE' && !isTerminal(status)
}
