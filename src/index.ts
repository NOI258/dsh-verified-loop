/**
 * dsh-verified-loop — evidence-based engineering verification loop for DSH.
 *
 * A Cordis plugin: it registers tools plus three hooks, owns per-task durable
 * state, and refuses to call a task COMPLETED without real verification
 * evidence. It never commits, pushes, deletes user files, or runs destructive
 * git commands.
 *
 * @module dsh-verified-loop
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { TaskState } from './types.js'
import { LIMITS, isActive, isTerminal } from './types.js'
import { StateStore, resolveStateDir } from './state-store.js'
import { TaskController } from './controller.js'
import { Verifier } from './verifier.js'
import { registerTools } from './tools.js'
import type { ToolDefinition, ToolExecution, ToolHost } from './tools.js'
import { isNodeError } from './util.js'

// Merge-extensible message source: this plugin declares its own producer kind,
// which is what the notice-form reminder carries instead of a fake user prompt.
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-verified-loop': { readonly kind: 'dsh-verified-loop' }
  }
}

/** Stable plugin name; the bundle patch uses the same id. */
export const name = 'dsh-verified-loop'

/** Services this plugin reads through the Cordis context. */
export const inject = ['tools']

/** Configuration schema validated by the Cordis loader. */
export const Config = z.object({
  stateDir: z.string().description(
    'Directory for persisted task state. Defaults to $DSH_PROFILE_DIR/verified-loop or ~/.dsh/verified-loop.',
  ),
  projectConfigFile: z.string().default('.dsh-verified-loop.json').description(
    'Project-level configuration file, relative to the task working directory.',
  ),
  defaultTimeoutMs: z.number().default(120_000).description(
    'Default verification command timeout in milliseconds when the command does not set one.',
  ),
  maxCaptureBytes: z.number().default(LIMITS.maxStreamBytes).description(
    'Per-stream output capture cap before truncation is recorded.',
  ),
  reminderEnabled: z.boolean().default(true).description(
    'Inject one advisory reminder after a turn ends with an unverified task. Never blocks the turn.',
  ),
})

/** Resolved configuration shape passed by the loader. */
export interface VerifiedLoopConfig {
  stateDir?: string
  projectConfigFile: string
  defaultTimeoutMs: number
  maxCaptureBytes: number
  reminderEnabled: boolean
}

/** One tool execution as observed by the plugin hooks. */
interface HookExecution {
  name: string
  arguments?: unknown
  agent?: {
    session?: {
      id?: string
      header?: { cwd?: string; origin?: string; delegationDepth?: number }
    }
  }
  signal?: AbortSignal
}

/** One tool result as observed by post-execute. */
interface HookResult {
  isError?: boolean
}

/** Minimal structural Cordis context used here. */
interface PluginContext {
  tools: { register: (definition: ToolDefinition) => void }
  on: (event: string, handler: (...args: any[]) => any) => unknown
  logger?: {
    info?: (...args: any[]) => void
    warn?: (...args: any[]) => void
  }
  effect?: (callback: () => void | (() => void)) => unknown
}

/** Tool names whose file argument is tracked automatically. */
const TRACKED_FILE_TOOLS = new Set(['write', 'edit'])

/** Read `file_path` from a write/edit execution. */
function filePathArgument(exec: HookExecution): string | null {
  if (!TRACKED_FILE_TOOLS.has(exec.name)) return null
  const args = exec.arguments
  if (typeof args !== 'object' || args === null) return null
  const record = args as Record<string, unknown>
  const candidate = record.file_path ?? record.path
  return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate : null
}

/** The session id of the acting agent. */
function sessionIdOf(exec: HookExecution): string | null {
  return exec.agent?.session?.id ?? null
}

/** Whether a task still needs a verification reminder at turn end. */
function needsReminder(state: TaskState): boolean {
  if (!isActive(state.status) || state.running !== null) return false
  if (state.status === 'ANALYZING' || state.status === 'AUDITING') return true
  const lastSuccess = state.verifications.reduce(
    (max, verification) => (verification.success ? Math.max(max, verification.seq) : max),
    -1,
  )
  const lastEdit = state.modifiedFiles.reduce((max, file) => Math.max(max, file.seq), -1)
  return lastEdit >= 0 && lastEdit > lastSuccess
}

/** The advisory reminder text; it states facts, not a conclusion about correctness. */
function reminderText(state: TaskState): string {
  const unverified = state.modifiedFiles.filter(file => {
    const lastSuccess = state.verifications.reduce(
      (max, verification) => (verification.success ? Math.max(max, verification.seq) : max),
      -1,
    )
    return file.seq > lastSuccess
  })
  const list = unverified.slice(0, 5).map(file => `- ${file.path}`).join('\n')
  return [
    `dsh-verified-loop: task ${state.taskId} is still in ${state.status} with unverified recorded changes.`,
    unverified.length > 0 ? `Changed after the last successful verification:\n${list}` : '',
    `No verification evidence exists for these edits yet. Run a configured command with verified_task_verify, or finish with verified_task action=audit and verified_task_complete.`,
    'If the task no longer applies, escalate it with verified_task action=escalate and a reason.',
  ]
    .filter(line => line.length > 0)
    .join('\n')
}

/**
 * Install the plugin.
 *
 * @param ctx - Cordis context scoped to this plugin.
 * @param config - validated configuration.
 */
export function apply(ctx: PluginContext, config: VerifiedLoopConfig): void {
  const profileDir = process.env.DSH_PROFILE_DIR ?? join(homedir(), '.dsh')
  const stateDir = resolveStateDir(config.stateDir, profileDir)
  const store = new StateStore(stateDir)
  const verifier = new Verifier(config.maxCaptureBytes)
  const controller = new TaskController({
    store,
    verifier,
    log: message => ctx.logger?.warn?.(message),
  })

  const host: ToolHost = { tools: ctx.tools }
  registerTools(host, {
    controller,
    store,
    projectConfigFile: config.projectConfigFile,
    defaultTimeoutMs: config.defaultTimeoutMs,
  })

  // Pre-write snapshots: capture the before image while the file is unchanged.
  // The WeakMap key is the execution object, so entries die with the call.
  const snapshots = new WeakMap<object, { taskId: string; absolutePath: string; before: Buffer | null }>()

  ctx.on('tools/pre-execute', async (exec: HookExecution, next: () => Promise<any>) => {
    const decision = await next()
    if (decision?.kind !== 'allow') return decision
    const relative = filePathArgument(exec)
    const sessionId = sessionIdOf(exec)
    if (relative === null || sessionId === null) return decision
    try {
      const taskId = await store.loadSessionPointer(sessionId)
      if (taskId === null) return decision
      const state = await controller.load(taskId)
      if (isTerminal(state.status)) return decision
      const absolutePath = resolve(state.cwd, relative)
      let before: Buffer | null = null
      try {
        before = await readFile(absolutePath)
      } catch (error) {
        if (!isNodeError(error) || error.code !== 'ENOENT') throw error
      }
      snapshots.set(exec, { taskId, absolutePath, before })
    } catch (error) {
      ctx.logger?.warn?.(`dsh-verified-loop: pre-execute snapshot skipped: ${String(error)}`)
    }
    return decision
  })

  ctx.on('tools/post-execute', async (exec: HookExecution, result: HookResult, next: () => Promise<any>) => {
    const downstream = await next()
    const snapshot = snapshots.get(exec)
    if (snapshot !== undefined && result?.isError !== true) {
      try {
        await controller.recordEdit(snapshot.taskId, {
          path: snapshot.absolutePath,
          beforeContent: snapshot.before,
          reason: exec.name === 'write' ? 'tool-write' : 'tool-edit',
        })
      } catch (error) {
        // A task in a terminal state must not fail unrelated tool calls.
        ctx.logger?.warn?.(`dsh-verified-loop: edit record skipped: ${String(error)}`)
      }
    }

    // Advisory reminder: at most one per turn, appended to the tool result.
    // It never vetoes a call and never rewrites the result.
    if (!config.reminderEnabled || downstream === undefined || downstream === null) return downstream
    const sessionId = sessionIdOf(exec)
    if (sessionId === null) return downstream
    try {
      const taskId = await store.loadSessionPointer(sessionId)
      if (taskId === null) return downstream
      const state = await controller.load(taskId)
      if (!state.reminder.pending || !isActive(state.status)) return downstream
      if (state.reminder.deliveredInTurn >= LIMITS.maxReminders) return downstream
      const message = createUserMessage({
        content: [{ type: 'text', text: reminderText(state) }],
        source: {
          kind: 'dsh-verified-loop',
          form: 'notice',
          summary: `unverified task ${state.taskId}`,
        },
      })
      state.reminder.pending = false
      state.reminder.deliveredAt = Date.now()
      state.reminder.deliveredInTurn += 1
      await store.saveTask(state)
      const additionalContexts = [message, ...(Array.isArray(downstream.additionalContexts) ? downstream.additionalContexts : [])]
      if (downstream.kind === 'block') {
        return { kind: 'block', feedback: downstream.feedback, additionalContexts }
      }
      return { ...downstream, additionalContexts }
    } catch (error) {
      ctx.logger?.warn?.(`dsh-verified-loop: reminder skipped: ${String(error)}`)
      return downstream
    }
  })

  // Turn-stopping is an observation point, not a veto: there is no supported
  // way to block a turn from here, so the plugin records that a reminder is
  // due and delivers it once with the next tool result.
  ctx.on('agent/turn-stopping', async (payload: { agent?: { session?: { id?: string } }; turn?: number }) => {
    if (!config.reminderEnabled) return
    const sessionId = payload.agent?.session?.id ?? null
    if (sessionId === null) return
    try {
      const taskId = await store.loadSessionPointer(sessionId)
      if (taskId === null) return
      const state = await controller.load(taskId)
      if (!needsReminder(state)) return
      const turn = typeof payload.turn === 'number' ? payload.turn : null
      if (state.reminder.turn === turn && state.reminder.deliveredInTurn >= LIMITS.maxReminders) return
      state.reminder.pending = true
      state.reminder.turn = turn
      state.reminder.deliveredInTurn = 0
      await store.saveTask(state)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-verified-loop: turn-stopping check skipped: ${String(error)}`)
    }
  })

  ctx.logger?.info?.(
    'dsh-verified-loop: %d tools registered; state at %s',
    7,
    stateDir,
  )
}
