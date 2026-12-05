import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { StateStore } from '../../lib/state-store.js'
import { TaskController, TaskAlreadyExistsError, StateCorruptedError, VerificationInFlightError } from '../../lib/controller.js'
import { tempDir, initGitRepo, writeFileIn, readFileIn } from '../helpers.mjs'

/** Create an isolated project + controller pair. */
async function setup(options = {}) {
  const root = await tempDir('vl-project-')
  if (options.git !== false) await initGitRepo(root)
  const stateDir = await tempDir('vl-state-')
  const store = new StateStore(stateDir)
  const controller = new TaskController({ store })
  return { root, stateDir, store, controller }
}

/** A verification command that always succeeds. */
function okCommand(name = 'unit', code = 'process.exit(0)') {
  return { name, command: `node -e '${code}'`, timeoutMs: 10_000 }
}

test('successful verification moves the task to VERIFYING with a real record', async () => {
  const { root, controller } = await setup()
  const state = await controller.startTask({ goal: 'add tests', cwd: root, verifyCommands: [okCommand()] })
  assert.equal(state.status, 'READING')
  const outcome = await controller.verify(state.taskId, 'unit')
  assert.equal(outcome.verification.success, true)
  assert.equal(outcome.verification.exitCode, 0)
  assert.equal(outcome.failure, null)
  assert.equal(outcome.state.status, 'VERIFYING')
  assert.equal(outcome.state.verifications.length, 1)
})

test('compile failure is classified and recorded with the raw output', async () => {
  const { root, controller } = await setup()
  const state = await controller.startTask({
    goal: 'build',
    cwd: root,
    verifyCommands: [{ name: 'typecheck', command: 'node -e "process.stdout.write(\'src/a.ts(1,1): error TS2322: bad\\n\'); process.exit(2)"', timeoutMs: 10_000 }],
  })
  const outcome = await controller.verify(state.taskId, 'typecheck')
  assert.equal(outcome.verification.success, false)
  assert.equal(outcome.failure.category, 'COMPILE_ERROR')
  assert.match(outcome.failure.classification.evidence[0], /error TS2322/)
  assert.equal(outcome.state.status, 'ANALYZING')
  assert.equal(outcome.state.lastError.startsWith('COMPILE_ERROR'), true)
})

test('retry budget is consumed across attempts and then stops', async () => {
  const { root, controller } = await setup()
  const state = await controller.startTask({
    goal: 'fix',
    cwd: root,
    verifyCommands: [okCommand('fail', 'process.stderr.write("boom"); process.exit(1)')],
    retryBudget: { UNKNOWN_ERROR: 1 },
  })
  const first = await controller.verify(state.taskId, 'fail')
  assert.equal(first.failure.category, 'UNKNOWN_ERROR')
  const firstDecision = await controller.decide(state.taskId, first.failure.id)
  assert.equal(firstDecision.decision.action, 'RETRY')
  assert.equal(firstDecision.state.status, 'RETRYING')

  // A real edit gives the retry new evidence.
  await writeFileIn(root, 'fix.txt', 'patched\n')
  await controller.recordEdit(state.taskId, { path: join(root, 'fix.txt'), beforeContent: null, reason: 'manual-record' })

  const second = await controller.verify(state.taskId, 'fail')
  const secondDecision = await controller.decide(state.taskId, second.failure.id)
  assert.equal(secondDecision.decision.action, 'STOP')
  assert.equal(secondDecision.decision.ruleId, 'budget-exhausted')
  assert.equal(secondDecision.state.status, 'NEEDS_USER')
  assert.equal(secondDecision.state.attempts.length, 2)
})

test('state survives a new controller instance (interruption recovery)', async () => {
  const { root, stateDir, controller } = await setup()
  const state = await controller.startTask({ goal: 'resume me', cwd: root, verifyCommands: [okCommand()] })
  const reopened = new TaskController({ store: new StateStore(stateDir) })
  const restored = await reopened.restoreTask(state.taskId)
  assert.equal(restored.state.taskId, state.taskId)
  assert.equal(restored.state.goal, 'resume me')
  assert.equal(restored.warnings.length, 0)
})

test('corrupt state is refused with a typed error', async () => {
  const { root, stateDir, store, controller } = await setup()
  const state = await controller.startTask({ goal: 'x', cwd: root, verifyCommands: [] })
  const path = join(stateDir, 'tasks', `${state.taskId}.json`)
  await writeFile(path, '{ not json')
  const reopened = new TaskController({ store: new StateStore(stateDir) })
  await assert.rejects(reopened.load(state.taskId), StateCorruptedError)
})

test('duplicate task id is refused instead of overwritten', async () => {
  const { root, controller } = await setup()
  const state = await controller.startTask({ goal: 'one', cwd: root, taskId: 'fixed-id', verifyCommands: [] })
  await assert.rejects(
    controller.startTask({ goal: 'two', cwd: root, taskId: 'fixed-id', verifyCommands: [] }),
    TaskAlreadyExistsError,
  )
  const loaded = await controller.load(state.taskId)
  assert.equal(loaded.goal, 'one')
})

test('multiple tasks keep separate failures and budgets', async () => {
  const { root, controller } = await setup()
  const a = await controller.startTask({ goal: 'a', cwd: root, verifyCommands: [okCommand('fail', 'process.exit(1)')] })
  const b = await controller.startTask({ goal: 'b', cwd: root, verifyCommands: [okCommand()] })
  await controller.verify(a.taskId, 'fail')
  await controller.verify(b.taskId, 'unit')
  const stateA = await controller.load(a.taskId)
  const stateB = await controller.load(b.taskId)
  assert.equal(stateA.failures.length, 1)
  assert.equal(stateB.failures.length, 0)
  assert.equal(stateA.status, 'ANALYZING')
  assert.equal(stateB.status, 'VERIFYING')
})

test('unrecorded workspace changes are reported as blocking by the auditor', async () => {
  const { root, controller } = await setup()
  const state = await controller.startTask({ goal: 'audit', cwd: root, verifyCommands: [okCommand()] })
  await writeFileIn(root, 'tracked.ts', 'export const a = 1\n')
  await controller.recordEdit(state.taskId, { path: join(root, 'tracked.ts'), beforeContent: null })
  await writeFileIn(root, 'untracked.ts', 'export const b = 2\n')
  const { report } = await controller.audit(state.taskId)
  assert.equal(report.ok, false)
  assert.ok(report.unexpectedFiles.includes('untracked.ts'))
  assert.ok(report.issues.some(issue => issue.code === 'unexpected-change' && issue.severity === 'blocking'))
})

test('completion is refused when the recorded edit was never verified', async () => {
  const { root, controller } = await setup()
  const state = await controller.startTask({ goal: 'gate', cwd: root, verifyCommands: [okCommand()] })
  await writeFileIn(root, 'a.ts', 'export const a = 1\n')
  await controller.recordEdit(state.taskId, { path: join(root, 'a.ts'), beforeContent: null })
  const completed = await controller.complete(state.taskId)
  assert.equal(completed.decision.verdict, 'REJECTED')
  assert.notEqual(completed.state.status, 'COMPLETED')
})

test('full evidence flow reaches COMPLETED', async () => {
  const { root, controller } = await setup()
  const state = await controller.startTask({ goal: 'complete me', cwd: root, verifyCommands: [okCommand()] })
  const before = await readFileIn(root, 'README.md')
  const path = join(root, 'README.md')
  const after = '# fixture\nverified\n'
  await writeFile(path, after)
  await controller.recordEdit(state.taskId, { path, beforeContent: Buffer.from(before) })
  await controller.verify(state.taskId, 'unit')
  const completed = await controller.complete(state.taskId)
  assert.equal(completed.decision.verdict, 'COMPLETED', completed.decision.reasons.join('; '))
  assert.equal(completed.state.status, 'COMPLETED')
  assert.equal(await readFileIn(root, 'README.md'), after)
})

test('git audit ignores pre-existing dirty files but protects them from rollback', async () => {
  const { root, controller } = await setup()
  // User edit before the task starts: must be preserved.
  const readmePath = join(root, 'README.md')
  const userVersion = '# fixture\n\nuser local edit\n'
  await writeFile(readmePath, userVersion)
  const state = await controller.startTask({ goal: 'protect user work', cwd: root, verifyCommands: [okCommand()] })
  assert.equal(state.baseline.gitAvailable, true)
  assert.ok(state.baseline.dirtyFiles.some(file => file.path === 'README.md'))

  const before = '# fixture\n'
  await writeFile(readmePath, '# fixture\nagent edit\n')
  await controller.recordEdit(state.taskId, { path: readmePath, beforeContent: Buffer.from(userVersion) })
  const rollback = await controller.rollback(state.taskId)
  assert.equal(rollback.needsUser, false)
  // Rollback returns the file to the state the agent first observed (the user's version),
  // never to the committed baseline.
  assert.equal(await readFileIn(root, 'README.md'), userVersion)
  assert.equal(rollback.state.status, 'ROLLED_BACK')
})

test('rollback refuses files changed outside the loop', async () => {
  const { root, controller } = await setup()
  const state = await controller.startTask({ goal: 'conflict', cwd: root, verifyCommands: [] })
  const path = join(root, 'README.md')
  const before = await readFileIn(root, 'README.md')
  await writeFile(path, 'agent version\n')
  await controller.recordEdit(state.taskId, { path, beforeContent: Buffer.from(before) })
  // Someone else changes the file after the loop recorded it.
  await writeFile(path, 'outside change\n')
  const rollback = await controller.rollback(state.taskId)
  assert.equal(rollback.needsUser, true)
  assert.equal(rollback.restored.length, 0)
  assert.ok(rollback.skipped.some(entry => entry.reason.includes('changed outside')))
  assert.equal(rollback.state.status, 'NEEDS_USER')
  assert.equal(await readFileIn(root, 'README.md'), 'outside change\n')
})

test('a live running record prevents starting the same verification twice', async () => {
  const { root, store, controller } = await setup()
  const state = await controller.startTask({ goal: 'guard', cwd: root, verifyCommands: [okCommand()] })
  state.running = {
    key: 'k',
    commandName: 'unit',
    command: 'node -e "process.exit(0)"',
    startedAt: Date.now(),
    pid: process.pid,
  }
  await store.saveTask(state)
  await assert.rejects(controller.verify(state.taskId, 'unit'), VerificationInFlightError)
})

test('restore warns about a running verification without clearing it', async () => {
  const { root, store, controller } = await setup()
  const state = await controller.startTask({ goal: 'warn', cwd: root, verifyCommands: [okCommand()] })
  state.running = { key: 'k', commandName: 'unit', command: 'x', startedAt: 1, pid: process.pid }
  await store.saveTask(state)
  const restored = await controller.restoreTask(state.taskId)
  assert.ok(restored.warnings.some(warning => warning.includes('still be running')))
})
