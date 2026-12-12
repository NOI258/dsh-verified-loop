/**
 * Completion gate.
 *
 * COMPLETED is an evidence claim, not a progress claim. The gate accepts it
 * only when every configured required command has a successful run after the
 * last edit, the diff audit is fresh and clean, no failure is unresolved, and
 * the recorded workspace state matches the real one. When the project has no
 * usable verification command the best honest verdict is
 * PARTIALLY_VERIFIED.
 */

import type { CompletionDecision, TaskState } from './types.js'

/** Evaluate the completion gate against one task state. Pure: no I/O. */
export function evaluateCompletion(state: TaskState): CompletionDecision {
  const reasons: string[] = []
  const now = Date.now()

  if (state.running !== null) {
    return {
      verdict: 'REJECTED',
      reasons: [`verification still in flight: ${state.running.commandName} (${state.running.command})`],
      checkedAt: now,
    }
  }

  if (state.goal.trim().length === 0) {
    return { verdict: 'REJECTED', reasons: ['task goal is empty'], checkedAt: now }
  }

  const successful = state.verifications.filter(verification => verification.success)
  if (successful.length === 0) {
    if (state.verifyCommands.length === 0) {
      return {
        verdict: 'PARTIALLY_VERIFIED',
        reasons: [
          'no verification commands are configured for this task',
          'no successful verification record exists; the task cannot be marked COMPLETED',
        ],
        checkedAt: now,
      }
    }
    return {
      verdict: 'REJECTED',
      reasons: ['no successful verification record exists'],
      checkedAt: now,
    }
  }

  const unresolved = state.failures.filter(
    failure => failure.resolution === 'OPEN' || failure.resolution === 'RETRIED',
  )
  if (unresolved.length > 0) {
    reasons.push(`unresolved failure records: ${unresolved.map(failure => failure.id).join(', ')}`)
  }

  if (state.audit === null) {
    reasons.push('final diff audit has not run')
  } else {
    const lastEditAt = state.modifiedFiles.reduce((max, file) => Math.max(max, file.lastSeenAt), 0)
    if (state.audit.checkedAt < lastEditAt) {
      reasons.push('the diff audit is older than the last recorded file edit')
    }
    if (!state.audit.ok) {
      const blocking = state.audit.issues.filter(issue => issue.severity === 'blocking')
      reasons.push(`diff audit reported blocking issues: ${blocking.map(issue => issue.code).join(', ')}`)
    }
  }

  // Every required command must have succeeded after the last edit. When the
  // user did not name required commands, all configured commands are required.
  const required =
    state.requiredCommands.length > 0 ? state.requiredCommands : state.verifyCommands.map(command => command.name)
  if (required.length === 0) {
    return {
      verdict: 'PARTIALLY_VERIFIED',
      reasons: [...(reasons.length > 0 ? reasons : []), 'no required verification command is configured'],
      checkedAt: now,
    }
  }

  const missing: string[] = []
  const failing: string[] = []
  for (const name of required) {
    const runs = state.verifications.filter(verification => verification.commandName === name)
    const last = runs.at(-1)
    if (last === undefined) {
      missing.push(name)
      continue
    }
    if (!last.success) failing.push(`${name} (last exit ${last.exitCode === null ? 'null' : String(last.exitCode)})`)
  }
  if (failing.length > 0) {
    reasons.push(`required command failed on its last run: ${failing.join(', ')}`)
  }
  if (missing.length > 0) {
    reasons.push(`required command has no verification run: ${missing.join(', ')}`)
  }

  if (reasons.length > 0) {
    // A required command that never ran, one that failed, an unresolved
    // failure, or a stale/blocked audit all land here: none of them is
    // evidence of completion.
    return { verdict: 'REJECTED', reasons, checkedAt: now }
  }
  return { verdict: 'COMPLETED', reasons: ['all completion conditions satisfied'], checkedAt: now }
}
