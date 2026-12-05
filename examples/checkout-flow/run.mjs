#!/usr/bin/env node
/**
 * Runnable example: a complete verification loop against a throwaway project.
 *
 * It demonstrates the workflow end to end:
 *   start -> edit -> verify (fails) -> classify/decide -> fix -> verify (passes)
 *   -> diff audit -> completion gate.
 *
 * Everything happens under a fresh temporary directory; the example never
 * touches the repository itself. Run with `npm run example`.
 */

import { execFileSync } from 'node:child_process'
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { StateStore } from '../../lib/state-store.js'
import { TaskController } from '../../lib/controller.js'
import { loadProjectConfig } from '../../lib/project-config.js'

const here = dirname(fileURLToPath(import.meta.url))
const project = await mkdtemp(join(tmpdir(), 'verified-loop-example-'))
const stateDir = await mkdtemp(join(tmpdir(), 'verified-loop-example-state-'))

// A real project fixture: a check script, its configuration, and a file that
// does not satisfy the check yet.
await cp(join(here, 'demo-check.mjs'), join(project, 'demo-check.mjs'))
await cp(join(here, '.dsh-verified-loop.json'), join(project, '.dsh-verified-loop.json'))
await writeFile(join(project, 'fixture.txt'), 'verification: pending\n')
execFileSync('git', ['init', '--quiet'], { cwd: project })
execFileSync('git', ['add', '.'], { cwd: project })
execFileSync(
  'git',
  ['-c', 'user.name=demo', '-c', 'user.email=demo@example.invalid', 'commit', '--quiet', '-m', 'fixture'],
  { cwd: project },
)

/** Print one step of the loop. */
function step(title, value) {
  console.log(`\n=== ${title} ===`)
  console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2))
}

const projectConfig = await loadProjectConfig(project, '.dsh-verified-loop.json', 15_000)
const controller = new TaskController({ store: new StateStore(stateDir) })

const task = await controller.startTask({
  goal: 'make the fixture pass its check',
  cwd: project,
  verifyCommands: projectConfig.verifyCommands,
  requiredCommands: projectConfig.requiredCommands,
})
step('1. task started', { taskId: task.taskId, status: task.status, gitAvailable: task.baseline.gitAvailable })

step('2. first verification (expected failure)', await (async () => {
  const firstTry = await controller.verify(task.taskId, projectConfig.requiredCommands[0])
  return {
    success: firstTry.verification.success,
    exitCode: firstTry.verification.exitCode,
    category: firstTry.failure?.category ?? null,
    evidence: firstTry.failure?.classification.evidence ?? [],
  }
})())

// Fetch the failure id the same way a model would from the tool result.
{
  const state = await controller.load(task.taskId)
  const failure = [...state.failures].reverse().find(candidate => candidate.resolution === 'OPEN')
  if (failure !== undefined) {
    const decision = await controller.decide(task.taskId, failure.id)
    step('3. recovery decision', decision.decision)
  }
}

// The agent edits the fixture through a recorded change. The before image is
// captured so a rollback is possible if the task cannot be finished.
const fixturePath = join(project, 'fixture.txt')
const before = await readFile(fixturePath)
await writeFile(fixturePath, 'verification: ok\n')
const recorded = await controller.recordEdit(task.taskId, { path: fixturePath, beforeContent: before })
step('4. edit recorded', {
  status: recorded.state.status,
  path: recorded.record.path,
  rollbackable: recorded.rollbackable,
})

const secondTry = await controller.verify(task.taskId, projectConfig.requiredCommands[0])
step('5. second verification', {
  success: secondTry.verification.success,
  exitCode: secondTry.verification.exitCode,
  status: secondTry.state.status,
})
const audited = await controller.audit(task.taskId)
step('6. diff audit', {
  ok: audited.report.ok,
  changedFiles: audited.report.changedFiles,
  unexpectedFiles: audited.report.unexpectedFiles,
  issues: audited.report.issues,
})

const completion = await controller.complete(task.taskId)
step('7. completion gate', {
  verdict: completion.decision.verdict,
  reasons: completion.decision.reasons,
  status: completion.state.status,
})

console.log(`\nproject: ${project}`)
console.log(`state:   ${stateDir}`)
if (completion.decision.verdict !== 'COMPLETED') process.exitCode = 1
