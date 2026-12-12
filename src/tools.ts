/**
 * Model-facing tools.
 *
 * Seven tools, not one tool per phase: every verb that shares the task store
 * lives behind `verified_task` with an `action` enum, which keeps the prompt
 * cost of the tool schemas bounded. The tools are thin adapters over
 * {@link TaskController}; all decisions that matter live in the controller and
 * the modules it owns.
 */

import type { TaskController } from './controller.js'
import type { StateStore } from './state-store.js'
import type { AuditReport, CompletionDecision, FailureCategory, TaskState, VerifyCommand } from './types.js'
import { budgetSnapshot } from './recovery-manager.js'
import { loadProjectConfig } from './project-config.js'

/** Minimal structural view of the Cordis tool registry this plugin uses. */
export interface ToolHost {
  tools: {
    register: (definition: ToolDefinition) => void
  }
}

/** Structural view of one tool execution passed by dsh-tools. */
export interface ToolExecution {
  agent?: {
    session?: {
      id?: string
      header?: { cwd?: string; origin?: string; delegationDepth?: number }
    }
  }
  signal?: AbortSignal
}

/** One tool definition accepted by `ctx.tools.register`. */
export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: unknown, value: unknown) => Array<{ type: 'text'; text: string }>
  }
  execute: (args: Record<string, unknown>, exec: ToolExecution) => Promise<unknown>
}

/** Dependencies for tool registration. */
export interface ToolDeps {
  controller: TaskController
  store: StateStore
  projectConfigFile: string
  defaultTimeoutMs: number
  /** Max characters returned by the output-inspection action. */
  maxToolOutputChars?: number
}

/** Extract the session id used for the active-task pointer. */
export function sessionKeyOf(exec: ToolExecution): string | null {
  return exec.agent?.session?.id ?? null
}

/** Read a string argument with a trim. */
function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/** Read a number argument. */
function numberArg(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Read a boolean argument. */
function booleanArg(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key]
  return typeof value === 'boolean' ? value : undefined
}

/** Wrap a tool body so failures become structured model-visible results. */
function safe(
  body: (args: Record<string, unknown>, exec: ToolExecution) => Promise<unknown>,
): (args: Record<string, unknown>, exec: ToolExecution) => Promise<unknown> {
  return async (args, exec) => {
    try {
      return await body(args, exec)
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        code: error instanceof Error ? error.name : 'ERROR',
      }
    }
  }
}

/** Render one tool result as text. */
function renderJson(_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

/** Standard output envelope. */
const OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: renderJson,
}

/** Compact task summary that never includes full captured output. */
export function summarizeState(state: TaskState): Record<string, unknown> {
  const recentVerifications = state.verifications.slice(-10)
  const recentFailures = state.failures.slice(-10)
  return {
    taskId: state.taskId,
    goal: state.goal,
    status: state.status,
    cwd: state.cwd,
    seq: state.seq,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    commands: state.verifyCommands.map(command => {
      const last = [...state.verifications].reverse().find(verification => verification.commandName === command.name)
      return {
        name: command.name,
        command: command.command,
        timeoutMs: command.timeoutMs,
        required: state.requiredCommands.length === 0 || state.requiredCommands.includes(command.name),
        lastRun: last === undefined
          ? null
          : { success: last.success, exitCode: last.exitCode, timedOut: last.timedOut, at: last.startedAt },
      }
    }),
    modifiedFiles: state.modifiedFiles.map(file => ({
      path: file.path,
      seq: file.seq,
      rollbackable: file.rollbackable,
      reason: file.reason,
    })),
    verificationCount: state.verifications.length,
    verifications: recentVerifications.map(verification => ({
      id: verification.id,
      commandName: verification.commandName,
      success: verification.success,
      exitCode: verification.exitCode,
      timedOut: verification.timedOut,
      cancelled: verification.cancelled,
      durationMs: verification.durationMs,
      at: verification.startedAt,
      stdoutTruncated: verification.stdoutTruncated,
      stderrTruncated: verification.stderrTruncated,
    })),
    failureCount: state.failures.length,
    failures: recentFailures.map(failure => ({
      id: failure.id,
      category: failure.category,
      ruleId: failure.classification.ruleId,
      fingerprint: failure.fingerprint,
      resolution: failure.resolution,
      command: failure.command,
      exitCode: failure.exitCode,
      timedOut: failure.timedOut,
      evidence: failure.classification.evidence,
    })),
    attempts: state.attempts.slice(-10).map(attempt => ({
      id: attempt.id,
      category: attempt.category,
      attemptNumber: attempt.attemptNumber,
      action: attempt.action,
      ruleId: attempt.ruleId,
      at: attempt.decidedAt,
    })),
    budget: budgetSnapshot(state),
    baseline: {
      gitAvailable: state.baseline.gitAvailable,
      gitHead: state.baseline.gitHead,
      dirtyFileCount: state.baseline.dirtyFiles.length,
      capturedAt: state.baseline.capturedAt,
      note: state.baseline.note,
    },
    running: state.running,
    audit: state.audit === null ? null : compactAudit(state.audit),
    completion: state.completion,
    lastError: state.lastError,
  }
}

/** Audit summary without the full file lists growing unbounded. */
function compactAudit(report: AuditReport): Record<string, unknown> {
  return {
    ok: report.ok,
    gitAvailable: report.gitAvailable,
    checkedAt: report.checkedAt,
    changedFiles: report.changedFiles,
    unexpectedFiles: report.unexpectedFiles,
    unverifiedFiles: report.unverifiedFiles,
    dependencyChanges: report.dependencyChanges,
    openFailures: report.openFailures,
    issues: report.issues,
  }
}

/** Actionable next-step hints derived from the state machine, not from prose. */
function nextSteps(state: TaskState): string[] {
  switch (state.status) {
    case 'IDLE':
    case 'READING':
      return ['make the edit, then call verified_task_verify with a configured command']
    case 'EDITING':
      return ['run verified_task_verify for every required command']
    case 'VERIFYING':
      return ['record the verification result, then call verified_task action=audit when all commands pass']
    case 'ANALYZING': {
      const failure = [...state.failures].reverse().find(candidate => candidate.resolution === 'OPEN')
      return failure === undefined
        ? ['inspect the raw output with verified_task action=output, then fix and verify again']
        : [`call verified_task_decide with failureId=${failure.id} to get the retry/stop decision`]
    }
    case 'RETRYING':
      return ['apply a real fix, then verify again; repeating the same command unchanged will be refused']
    case 'AUDITING':
      return ['call verified_task_complete to evaluate the completion gate']
    case 'COMPLETED':
      return ['done; start a new task for new work']
    case 'PARTIALLY_VERIFIED':
      return ['done with limited coverage; no verification command was available to prove more']
    case 'ROLLED_BACK':
      return ['recorded changes were restored; start a new task for another attempt']
    case 'FAILED':
      return ['task failed; inspect failures and start a new task']
    case 'NEEDS_USER':
      return ['needs a human decision; inspect the failure records and raw output']
    default:
      return []
  }
}

/** Resolve the task id from an explicit argument or the session pointer. */
async function resolveTaskId(deps: ToolDeps, args: Record<string, unknown>, exec: ToolExecution): Promise<string> {
  const explicit = stringArg(args, 'taskId')
  if (explicit !== undefined) return explicit
  const key = sessionKeyOf(exec)
  if (key !== null) {
    const pointer = await deps.store.loadSessionPointer(key)
    if (pointer !== null) return pointer
  }
  throw new Error('no active task for this session; call verified_task_start first, or pass taskId explicitly')
}

/** Read verification command arguments, which are always explicit. */
function commandsArg(args: Record<string, unknown>, defaultTimeoutMs: number): VerifyCommand[] | undefined {
  const value = args.verifyCommands
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error('verifyCommands must be an array')
  return value.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null) throw new Error(`verifyCommands[${index}] must be an object`)
    const record = entry as Record<string, unknown>
    const name = stringArg(record, 'name')
    const command = stringArg(record, 'command')
    if (name === undefined) throw new Error(`verifyCommands[${index}].name is required`)
    if (command === undefined) throw new Error(`verifyCommands[${index}].command is required`)
    return {
      name,
      command,
      timeoutMs: numberArg(record, 'timeoutMs') ?? defaultTimeoutMs,
    }
  })
}

/** String list argument. */
function stringListArg(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error(`${key} must be an array of strings`)
  return value.map((entry, index) => {
    if (typeof entry !== 'string' || entry.trim().length === 0) throw new Error(`${key}[${index}] must be a non-empty string`)
    return entry.trim()
  })
}

/** Retry-budget argument. */
function retryBudgetArg(args: Record<string, unknown>): Partial<Record<FailureCategory, number>> | undefined {
  const value = args.retryBudget
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('retryBudget must be an object')
  const budget: Partial<Record<FailureCategory, number>> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) throw new Error(`retryBudget.${key} must be a non-negative number`)
    budget[key as FailureCategory] = Math.floor(raw)
  }
  return budget
}

/** Register the seven tools. */
export function registerTools(host: ToolHost, deps: ToolDeps): void {
  const maxOutput = deps.maxToolOutputChars ?? 40_000

  host.tools.register({
    name: 'verified_task_start',
    description: [
      'Start a verification-loop task before editing code. Captures a git baseline (HEAD, pre-existing dirty files,',
      'their hashes) so user changes are protected, and records the verification commands that must pass.',
      'Verification commands come from this call, the plugin config, or <.cwd>/.dsh-verified-loop.json — never guessed.',
      'Returns taskId, status READ/EDIT guidance, commands, and baseline facts.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        goal: { type: 'string', minLength: 1, description: 'What this task must achieve, in one or two sentences.' },
        cwd: { type: 'string', description: 'Project root. Defaults to the session working directory.' },
        taskId: { type: 'string', description: 'Optional explicit task id; must not already exist.' },
        verifyCommands: {
          type: 'array',
          description: 'Explicit verification commands, e.g. {name:"unit",command:"npm test",timeoutMs:120000}.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              command: { type: 'string' },
              timeoutMs: { type: 'number' },
            },
            required: ['name', 'command'],
            additionalProperties: false,
          },
        },
        requiredCommands: {
          type: 'array',
          items: { type: 'string' },
          description: 'Command names that must succeed after the last edit. Defaults to all configured commands.',
        },
        retryBudget: {
          type: 'object',
          additionalProperties: true,
          description: 'Optional per-category automatic retry budget override.',
        },
      },
      required: ['goal'],
      additionalProperties: false,
    },
    output: OUTPUT,
    execute: safe(async (args, exec) => {
      const goal = stringArg(args, 'goal')
      if (goal === undefined) throw new Error('goal is required')
      const cwd = stringArg(args, 'cwd') ?? exec.agent?.session?.header?.cwd ?? process.cwd()
      const project = await loadProjectConfig(cwd, deps.projectConfigFile, deps.defaultTimeoutMs)
      const verifyCommands = commandsArg(args, deps.defaultTimeoutMs) ?? project.verifyCommands
      const requiredCommands = stringListArg(args, 'requiredCommands') ?? project.requiredCommands
      const retryBudget = retryBudgetArg(args) ?? project.retryBudget
      const sessionId = sessionKeyOf(exec)
      const state = await deps.controller.startTask({
        goal,
        cwd,
        ...(stringArg(args, 'taskId') === undefined ? {} : { taskId: stringArg(args, 'taskId') as string }),
        sessionId,
        agentId: null,
        verifyCommands,
        requiredCommands,
        ...(Object.keys(retryBudget).length === 0 ? {} : { retryBudget }),
      })
      return {
        ok: true,
        projectConfig: project.source,
        task: summarizeState(state),
        next: nextSteps(state),
      }
    }),
  })

  host.tools.register({
    name: 'verified_task_edit',
    description: [
      'Record a manual code edit in the active task when the edit did not go through a tool the plugin',
      'observed automatically. The before image is unavailable at this point, so the file is recorded',
      'as visible-but-not-rollbackable rather than pretending it can be restored. Edits performed through',
      'write/edit tools are recorded automatically; call this only to fill a gap.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'File path, relative to the task cwd or absolute inside it.' },
        taskId: { type: 'string', description: 'Task id; defaults to this session\'s active task.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: OUTPUT,
    execute: safe(async (args, exec) => {
      const taskId = await resolveTaskId(deps, args, exec)
      const path = stringArg(args, 'path')
      if (path === undefined) throw new Error('path is required')
      const outcome = await deps.controller.recordEdit(taskId, { path, reason: 'manual-record' })
      return {
        ok: true,
        taskId,
        file: { path: outcome.record.path, seq: outcome.record.seq, rollbackable: outcome.rollbackable },
        task: summarizeState(outcome.state),
        next: nextSteps(outcome.state),
      }
    }),
  })

  host.tools.register({
    name: 'verified_task_verify',
    description: [
      'Run one configured verification command as a real child process and persist the complete original',
      'stdout, stderr, exit code, duration, timeout and cancellation state. Success is decided by the process,',
      'never by model self-report. A failing run is classified into a structured failure record and the task',
      'moves to ANALYZING. A live in-flight run of the same command is refused instead of duplicated.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        commandName: { type: 'string', minLength: 1, description: 'Name of a configured verification command.' },
        taskId: { type: 'string', description: 'Task id; defaults to this session\'s active task.' },
        timeoutMs: { type: 'number', description: 'Optional per-run timeout override in milliseconds.' },
      },
      required: ['commandName'],
      additionalProperties: false,
    },
    output: OUTPUT,
    execute: safe(async (args, exec) => {
      const taskId = await resolveTaskId(deps, args, exec)
      const commandName = stringArg(args, 'commandName')
      if (commandName === undefined) throw new Error('commandName is required')
      const timeoutMs = numberArg(args, 'timeoutMs')
      const outcome = await deps.controller.verify(
        taskId,
        commandName,
        timeoutMs === undefined ? {} : { timeoutMs },
      )
      const verification = outcome.verification
      return {
        ok: verification.success,
        taskId,
        status: outcome.state.status,
        verification: {
          id: verification.id,
          commandName: verification.commandName,
          command: verification.command,
          exitCode: verification.exitCode,
          signal: verification.signal,
          timedOut: verification.timedOut,
          cancelled: verification.cancelled,
          stillRunning: verification.stillRunning,
          closeTimedOut: verification.closeTimedOut === true,
          durationMs: verification.durationMs,
          success: verification.success,
          stdoutTruncated: verification.stdoutTruncated,
          stderrTruncated: verification.stderrTruncated,
        },
        failure: outcome.failure === null
          ? null
          : {
              id: outcome.failure.id,
              category: outcome.failure.category,
              ruleId: outcome.failure.classification.ruleId,
              confidence: outcome.failure.classification.confidence,
              evidence: outcome.failure.classification.evidence,
              fingerprint: outcome.failure.fingerprint,
              stdout: tail(outcome.failure.stdout, 8_000),
              stderr: tail(outcome.failure.stderr, 8_000),
              truncated: outcome.failure.stdoutTruncated || outcome.failure.stderrTruncated,
            },
        rawOutputHint: `full original output: verified_task action=output verificationId=${verification.id}`,
        next: nextSteps(outcome.state),
      }
    }),
  })

  host.tools.register({
    name: 'verified_task_decide',
    description: [
      'Ask the recovery manager what to do after a failure: RETRY, STOP, ROLLBACK, or ASK_USER.',
      'The decision uses the persisted retry budget, the error signature, and whether the workspace changed',
      'since the previous attempt. A repeated signature with no new evidence is refused even with budget left.',
      'The decision is persisted as an attempt record and moves the task (RETRYING / NEEDS_USER).',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        failureId: { type: 'string', minLength: 1, description: 'Failure record id from verified_task_verify or status.' },
        taskId: { type: 'string', description: 'Task id; defaults to this session\'s active task.' },
        processStillRunning: {
          type: 'boolean',
          description: 'For TIMEZONE/TIMEOUT failures: whether the timed-out process is still alive.',
        },
      },
      required: ['failureId'],
      additionalProperties: false,
    },
    output: OUTPUT,
    execute: safe(async (args, exec) => {
      const taskId = await resolveTaskId(deps, args, exec)
      const failureId = stringArg(args, 'failureId')
      if (failureId === undefined) throw new Error('failureId is required')
      const outcome = await deps.controller.decide(taskId, failureId, {
        processStillRunning: booleanArg(args, 'processStillRunning') ?? null,
      })
      return {
        ok: true,
        taskId,
        status: outcome.state.status,
        decision: {
          action: outcome.decision.action,
          category: outcome.decision.category,
          ruleId: outcome.decision.ruleId,
          reason: outcome.decision.reason,
          remainingBudget: outcome.decision.remainingBudget,
          evidence: outcome.decision.evidence,
        },
        attempt: {
          id: outcome.attempt.id,
          attemptNumber: outcome.attempt.attemptNumber,
        },
        next: nextSteps(outcome.state),
      }
    }),
  })

  host.tools.register({
    name: 'verified_task_complete',
    description: [
      'Evaluate the completion gate. COMPLETED requires a successful run of every required command after the',
      'last recorded edit, a fresh clean diff audit, no unresolved failure records, and a real workspace that',
      'matches the recorded state. It never commits, pushes, or deletes anything. With no configured command the',
      'best verdict is PARTIALLY_VERIFIED, never COMPLETED.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task id; defaults to this session\'s active task.' },
      },
      additionalProperties: false,
    },
    output: OUTPUT,
    execute: safe(async (args, exec) => {
      const taskId = await resolveTaskId(deps, args, exec)
      const outcome = await deps.controller.complete(taskId)
      return {
        ok: outcome.decision.verdict === 'COMPLETED',
        taskId,
        status: outcome.state.status,
        verdict: outcome.decision.verdict,
        reasons: outcome.decision.reasons,
        audit: outcome.state.audit === null ? null : compactAudit(outcome.state.audit),
        completion: outcome.decision as CompletionDecision,
      }
    }),
  })

  host.tools.register({
    name: 'verified_task_rollback',
    description: [
      'Restore files this task recorded, using only the before images captured before the recorded writes.',
      'Refuses to touch files that changed outside the loop, refuses to delete files that did not exist before,',
      'and never runs destructive git commands. When any file cannot be restored safely the task becomes',
      'NEEDS_USER with the exact reason instead of pretending the rollback completed.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task id; defaults to this session\'s active task.' },
      },
      additionalProperties: false,
    },
    output: OUTPUT,
    execute: safe(async (args, exec) => {
      const taskId = await resolveTaskId(deps, args, exec)
      const outcome = await deps.controller.rollback(taskId)
      return {
        ok: !outcome.needsUser,
        taskId,
        status: outcome.state.status,
        restored: outcome.restored,
        skipped: outcome.skipped,
        needsUser: outcome.needsUser,
        next: nextSteps(outcome.state),
      }
    }),
  })

  host.tools.register({
    name: 'verified_task',
    description: [
      'Read or inspect the active verification task. action=status (state, commands, failures, budgets),',
      'resume (reload persisted state and check the real workspace/git against it), audit (read-only diff audit:',
      'unexpected files, unverified edits, dependency changes, open failures), output (full original stdout/stderr',
      'of one verification, paged with offset/limit), escalate (hand the task to a human with a reason).',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'resume', 'audit', 'output', 'escalate'],
          description: 'What to do.',
        },
        taskId: { type: 'string', description: 'Task id; defaults to this session\'s active task.' },
        verificationId: { type: 'string', description: 'output: verification record id.' },
        failureId: { type: 'string', description: 'output: failure record id (resolves to its verification).' },
        stream: { type: 'string', enum: ['stdout', 'stderr', 'both'], description: 'output: which captured stream. Default both.' },
        offset: { type: 'number', description: 'output: character offset to start from. Default 0.' },
        limit: { type: 'number', description: 'output: character count to return. Default 20000.' },
        reason: { type: 'string', description: 'escalate: why a human is needed.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: OUTPUT,
    execute: safe(async (args, exec) => {
      const action = stringArg(args, 'action')
      if (action === undefined) throw new Error('action is required')
      const taskId = await resolveTaskId(deps, args, exec)

      if (action === 'status') {
        const state = await deps.controller.load(taskId)
        return { ok: true, task: summarizeState(state), next: nextSteps(state) }
      }

      if (action === 'resume') {
        const outcome = await deps.controller.restoreTask(taskId)
        return {
          ok: true,
          warnings: outcome.warnings,
          task: summarizeState(outcome.state),
          next: nextSteps(outcome.state),
        }
      }

      if (action === 'audit') {
        const outcome = await deps.controller.audit(taskId)
        return { ok: outcome.report.ok, taskId, status: outcome.state.status, audit: compactAudit(outcome.report) }
      }

      if (action === 'escalate') {
        const reason = stringArg(args, 'reason')
        if (reason === undefined) throw new Error('escalate requires a reason')
        const state = await deps.controller.escalate(taskId, reason)
        return { ok: true, taskId, status: state.status, reason }
      }

      if (action === 'output') {
        const state = await deps.controller.load(taskId)
        let verificationId = stringArg(args, 'verificationId')
        if (verificationId === undefined) {
          const failureId = stringArg(args, 'failureId')
          if (failureId !== undefined) {
            const failure = state.failures.find(candidate => candidate.id === failureId)
            if (failure === undefined) throw new Error(`failure not found: ${failureId}`)
            verificationId = failure.verificationId
          }
        }
        if (verificationId === undefined) throw new Error('output requires verificationId or failureId')
        const stream = stringArg(args, 'stream') ?? 'both'
        const offset = Math.max(0, Math.floor(numberArg(args, 'offset') ?? 0))
        const limit = Math.max(1, Math.min(maxOutput, Math.floor(numberArg(args, 'limit') ?? 20_000)))
        const chunks: string[] = []
        const readStream = async (name: 'stdout' | 'stderr'): Promise<void> => {
          const result = await deps.controller.readVerificationStream(taskId, verificationId as string, name)
          const sliced = result.text.slice(offset, offset + limit)
          chunks.push(
            `--- ${name} (${result.text.length} chars${result.fromArtifact ? ', full artifact' : ''}) ---\n${sliced}${result.text.length > offset + limit ? `\n… [next offset ${offset + limit}]` : ''}`,
          )
        }
        if (stream === 'stdout' || stream === 'both') await readStream('stdout')
        if (stream === 'stderr' || stream === 'both') await readStream('stderr')
        return { ok: true, taskId, verificationId, stream, offset, limit, text: chunks.join('\n\n') }
      }

      throw new Error(`unknown action: ${action}`)
    }),
  })
}

/** Tail helper: keep the last `max` characters of a long stream. */
function tail(text: string, max: number): string {
  if (text.length <= max) return text
  return `… [${text.length - max} chars omitted; use verified_task action=output for the full stream]\n${text.slice(-max)}`
}
