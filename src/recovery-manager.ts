/**
 * Recovery manager: decide what happens after a failed verification.
 *
 * The default policy is deliberately conservative:
 *  - retry only when a budget remains AND either the error signature is new or
 *    the workspace changed since the previous attempt in that category,
 *  - never retry an environment/permission/command-not-found failure by editing
 *    business code; route it to the user,
 *  - stop as soon as the budget for a category is exhausted, preserving the
 *    original failure record,
 *  - a timeout whose process is still alive must not be retried.
 */

import type {
  AttemptRecord,
  FailureCategory,
  FailureRecord,
  RecoveryDecision,
  TaskState,
} from './types.js'
import { newId } from './util.js'

/** Inputs to one recovery decision. */
export interface RecoveryContext {
  state: TaskState
  failure: FailureRecord
  /** Whether the timed-out process was still observable after the kill. */
  processStillRunning?: boolean | null
}

/** Number of attempts already consumed for one failure category. */
export function attemptsUsed(state: TaskState, category: FailureCategory): number {
  return state.attempts.filter(attempt => attempt.category === category).length
}

/** Remaining automatic-retry budget for one category. */
export function remainingBudget(state: TaskState, category: FailureCategory): number {
  const budget = state.retryBudget[category] ?? 0
  return Math.max(0, budget - attemptsUsed(state, category))
}

/** Whether the workspace changed after the previous attempt in this category. */
function changedSincePreviousAttempt(state: TaskState, category: FailureCategory): boolean {
  const previous = [...state.attempts].reverse().find(attempt => attempt.category === category)
  if (previous === undefined) return false
  return state.seq > previous.seqWhenDecided
}

/** Whether this exact failure signature already appeared in this task. */
function isRepeatedSignature(state: TaskState, failure: FailureRecord): boolean {
  return state.failures.some(
    candidate =>
      candidate.id !== failure.id &&
      candidate.category === failure.category &&
      candidate.fingerprint === failure.fingerprint,
  )
}

/** Build a decision with a stable rule id. */
function decision(
  action: RecoveryDecision['action'],
  failure: FailureRecord,
  ruleId: string,
  reason: string,
  remaining: number,
  evidence: string[],
): RecoveryDecision {
  return {
    action,
    category: failure.category,
    ruleId,
    reason,
    remainingBudget: remaining,
    evidence,
  }
}

/**
 * Decide the next action for one failure.
 *
 * Ordering matters: process-level safety first, then budget, then evidence
 * sufficiency, then per-category policy.
 */
export function decideRecovery(context: RecoveryContext): RecoveryDecision {
  const { state, failure } = context
  const remaining = remainingBudget(state, failure.category)
  const changed = changedSincePreviousAttempt(state, failure.category)
  const repeated = isRepeatedSignature(state, failure)

  // A timed-out command that is still alive is a resource-safety problem, not
  // something a retry can solve. Stop and let a human resolve it.
  if (failure.category === 'TIMEOUT' && context.processStillRunning === true) {
    return decision(
      'STOP',
      failure,
      'timeout-process-alive',
      'the timed-out process is still running; do not start a second copy',
      remaining,
      ['timedOut=true', 'stillRunning=true'],
    )
  }

  // Categories whose automatic budget is deliberately zero still deserve a
  // specific reason: the user must fix configuration or permission, not retry.
  if (failure.category === 'PERMISSION_ERROR') {
    return decision(
      'ASK_USER',
      failure,
      'permission-needs-human',
      'permission problems require a human decision about scope or ownership',
      remaining,
      [...failure.classification.evidence],
    )
  }
  if (failure.category === 'COMMAND_NOT_FOUND') {
    return decision(
      'ASK_USER',
      failure,
      'command-config-needs-human',
      'the configured command does not exist; fix the configuration instead of retrying',
      remaining,
      [...failure.classification.evidence],
    )
  }

  if (remaining <= 0) {
    return decision(
      'STOP',
      failure,
      'budget-exhausted',
      `automatic retry budget for ${failure.category} is exhausted`,
      remaining,
      [`retryBudget[${failure.category}]=${state.retryBudget[failure.category] ?? 0}`, `attemptsUsed=${attemptsUsed(state, failure.category)}`, ...failure.classification.evidence],
    )
  }

  // No new evidence and no workspace change: repeating the same command would
  // be an infinite loop, so refuse even when budget remains.
  if (repeated && !changed && (failure.category === 'COMPILE_ERROR' || failure.category === 'ASSERTION_FAILURE' || failure.category === 'UNKNOWN_ERROR')) {
    return decision(
      'STOP',
      failure,
      'repeat-without-new-evidence',
      'the same error signature already occurred and the workspace has not changed since the last attempt',
      remaining,
      [`fingerprint=${failure.fingerprint}`, `seq=${state.seq}`, ...failure.classification.evidence],
    )
  }

  switch (failure.category) {
    case 'COMPILE_ERROR':
    case 'ASSERTION_FAILURE':
      return decision(
        'RETRY',
        failure,
        changed ? 'retry-after-change' : 'retry-first-attempt',
        changed
          ? 'the workspace changed since the previous attempt; retry the verification'
          : 'first automatic attempt for this failure category',
        remaining,
        [`fingerprint=${failure.fingerprint}`, `changedSincePreviousAttempt=${String(changed)}`, ...failure.classification.evidence.slice(0, 2)],
      )

    case 'TIMEOUT':
      return decision(
        'RETRY',
        failure,
        'retry-timeout-with-budget',
        'the timed-out process exited; one automatic retry remains within budget',
        remaining,
        [`stillRunning=${String(context.processStillRunning ?? false)}`, ...failure.classification.evidence],
      )

    case 'ENVIRONMENT_ERROR':
      if (changed) {
        return decision(
          'RETRY',
          failure,
          'retry-environment-after-change',
          'the environment failure may have changed with the workspace; one retry remains within budget',
          remaining,
          [`changedSincePreviousAttempt=true`, ...failure.classification.evidence],
        )
      }
      return decision(
        'ASK_USER',
        failure,
        'environment-needs-human',
        'environment errors are not fixed by editing business code; confirm the environment with the user',
        remaining,
        [...failure.classification.evidence],
      )

    case 'DEPENDENCY_ERROR':
      if (changed) {
        return decision(
          'RETRY',
          failure,
          'retry-dependency-after-change',
          'dependency or import changes were made; retry once within budget',
          remaining,
          [`changedSincePreviousAttempt=true`, ...failure.classification.evidence.slice(0, 2)],
        )
      }
      return decision(
        'ASK_USER',
        failure,
        'dependency-needs-human',
        'a dependency is missing or unresolvable; confirm installation or configuration with the user',
        remaining,
        [...failure.classification.evidence],
      )

    case 'UNKNOWN_ERROR':
      if (changed || attemptsUsed(state, failure.category) === 0) {
        return decision(
          'RETRY',
          failure,
          changed ? 'retry-unknown-after-change' : 'retry-unknown-first-attempt',
          changed
            ? 'the error is not recognized, but the workspace changed; one retry remains within budget'
            : 'first automatic attempt for an unrecognized failure; capture whether the retry changes anything',
          remaining,
          [`changedSincePreviousAttempt=${String(changed)}`, ...failure.classification.evidence],
        )
      }
      return decision(
        'STOP',
        failure,
        'unknown-without-evidence',
        'unrecognized failure with no workspace change; inspect the raw output or ask the user',
        remaining,
        [...failure.classification.evidence],
      )

    default: {
      const exhaustive: never = failure.category
      return decision(
        'STOP',
        failure,
        'unhandled-category',
        `unhandled failure category ${String(exhaustive)}`,
        remaining,
        [],
      )
    }
  }
}

/** Persist one recovery decision as an attempt and update the failure record. */
export function recordAttempt(state: TaskState, failure: FailureRecord, recovery: RecoveryDecision): AttemptRecord {
  const attempt: AttemptRecord = {
    id: newId('attempt'),
    category: failure.category,
    fingerprint: failure.fingerprint,
    attemptNumber: attemptsUsed(state, failure.category) + 1,
    action: recovery.action,
    ruleId: recovery.ruleId,
    reason: recovery.reason,
    decidedAt: Date.now(),
    seqWhenDecided: state.seq,
    changedSincePreviousAttempt: recovery.ruleId === 'retry-after-change',
  }
  state.attempts.push(attempt)
  failure.resolution =
    recovery.action === 'RETRY'
      ? 'RETRIED'
      : recovery.action === 'ROLLBACK'
        ? 'ROLLED_BACK'
        : recovery.action === 'STOP'
          ? 'STOPPED'
          : failure.resolution
  return attempt
}

/** Compact budget snapshot for status output. */
export function budgetSnapshot(state: TaskState): Record<FailureCategory, { budget: number; used: number; remaining: number }> {
  const categories: FailureCategory[] = [
    'COMPILE_ERROR',
    'ASSERTION_FAILURE',
    'TIMEOUT',
    'ENVIRONMENT_ERROR',
    'COMMAND_NOT_FOUND',
    'PERMISSION_ERROR',
    'DEPENDENCY_ERROR',
    'UNKNOWN_ERROR',
  ]
  const snapshot = {} as Record<FailureCategory, { budget: number; used: number; remaining: number }>
  for (const category of categories) {
    const budget = state.retryBudget[category] ?? 0
    const used = attemptsUsed(state, category)
    snapshot[category] = { budget, used, remaining: Math.max(0, budget - used) }
  }
  return snapshot
}
