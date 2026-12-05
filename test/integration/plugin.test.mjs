import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { apply, Config, name, inject } from '../../lib/index.js'
import {
  fakeContext,
  initGitRepo,
  readFileIn,
  runWaterfall,
  tempDir,
  writeFileIn,
} from '../helpers.mjs'

/** Load the plugin into a fake context with a private state directory. */
async function boot(options = {}) {
  const { ctx, tools, hooks, logs } = fakeContext()
  const stateDir = options.stateDir ?? (await tempDir('vl-plugin-state-'))
  apply(ctx, {
    stateDir,
    projectConfigFile: '.dsh-verified-loop.json',
    defaultTimeoutMs: 10_000,
    maxCaptureBytes: 1024 * 1024,
    reminderEnabled: options.reminderEnabled ?? true,
  })
  return { ctx, tools, hooks, logs, stateDir }
}

/** Build a tool execution context for a session. */
function execFor(sessionId, cwd) {
  return { agent: { session: { id: sessionId, header: { cwd } } } }
}

/** Find one registered tool. */
function tool(tools, toolName) {
  const found = tools.find(candidate => candidate.name === toolName)
  assert.ok(found, `tool ${toolName} must be registered`)
  return found
}

/**
 * Simulate one `write` tool call end to end: the same execution object flows
 * through pre-execute and post-execute, exactly like dsh-tools.
 */
async function writeThrough(hooks, exec, filePath, mutate) {
  const handle = { name: 'write', arguments: { file_path: filePath }, agent: exec.agent }
  await runWaterfall(hooks.get('tools/pre-execute'), [handle], () => Promise.resolve({ kind: 'allow' }))
  await mutate()
  return runWaterfall(hooks.get('tools/post-execute'), [handle, { isError: false }], () =>
    Promise.resolve({ kind: 'accept' }),
  )
}

/** Run the post-execute waterfall for an arbitrary non-file tool. */
async function postTool(hooks, exec) {
  const handler = { name: 'bash', arguments: { command: 'true' }, agent: exec.agent }
  return runWaterfall(hooks.get('tools/post-execute'), [handler, { isError: false }], () =>
    Promise.resolve({ kind: 'accept' }),
  )
}

test('the plugin exports the Cordis identity and registers seven tools and three hooks', async () => {
  assert.equal(name, 'dsh-verified-loop')
  assert.deepEqual(inject, ['tools'])
  const { tools, hooks } = await boot()
  assert.deepEqual(
    tools.map(definition => definition.name).sort(),
    [
      'verified_task',
      'verified_task_complete',
      'verified_task_decide',
      'verified_task_edit',
      'verified_task_rollback',
      'verified_task_start',
      'verified_task_verify',
    ],
  )
  for (const toolDefinition of tools) {
    assert.equal(toolDefinition.parameters.type, 'object')
    assert.equal(typeof toolDefinition.execute, 'function')
    assert.equal(typeof toolDefinition.output.render, 'function')
    assert.doesNotThrow(() => toolDefinition.output.schema)
  }
  assert.deepEqual([...hooks.keys()].sort(), ['agent/turn-stopping', 'tools/post-execute', 'tools/pre-execute'])
})

test('configuration schema validates defaults and rejects wrong types', () => {
  assert.equal(Config({}).defaultTimeoutMs, 120_000)
  assert.equal(Config({}).projectConfigFile, '.dsh-verified-loop.json')
  assert.throws(() => Config({ defaultTimeoutMs: 'soon' }))
})

test('end-to-end: start, observe a write, verify, audit, complete', async () => {
  const root = await tempDir('vl-e2e-')
  await initGitRepo(root)
  const { tools, hooks } = await boot()
  const exec = execFor('session-e2e', root)
  const start = tool(tools, 'verified_task_start')
  const started = await start.execute(
    {
      goal: 'change the readme',
      verifyCommands: [{ name: 'unit', command: 'node -e "process.exit(0)"', timeoutMs: 10_000 }],
      requiredCommands: ['unit'],
    },
    exec,
  )
  assert.equal(started.ok, true)
  assert.equal(started.task.status, 'READING')
  const taskId = started.task.taskId

  const original = await readFileIn(root, 'README.md')
  await writeThrough(hooks, exec, 'README.md', () => writeFile(join(root, 'README.md'), '# fixture\nedited\n'))

  const status = await tool(tools, 'verified_task').execute({ action: 'status' }, exec)
  assert.equal(status.ok, true)
  assert.equal(status.task.status, 'EDITING')
  const recorded = status.task.modifiedFiles.find(file => file.path === 'README.md')
  assert.ok(recorded, 'the write must be recorded automatically')
  assert.equal(recorded.rollbackable, true)

  // Editing after the plugin recorded it must not silently break the before image.
  assert.equal(await readFileIn(root, 'README.md'), '# fixture\nedited\n')

  const verified = await tool(tools, 'verified_task_verify').execute({ commandName: 'unit' }, exec)
  assert.equal(verified.ok, true)
  assert.equal(verified.status, 'VERIFYING')

  const completed = await tool(tools, 'verified_task_complete').execute({}, exec)
  assert.equal(completed.verdict, 'COMPLETED', JSON.stringify(completed.reasons))
  assert.equal(completed.status, 'COMPLETED')

  assert.equal(original, '# fixture\n')
  assert.notEqual(taskId.length, 0)
})

test('a failed verification exposes a classified failure and the raw output action', async () => {
  const root = await tempDir('vl-fail-')
  await initGitRepo(root)
  const { tools } = await boot()
  const exec = execFor('session-fail', root)
  await tool(tools, 'verified_task_start').execute(
    {
      goal: 'fail on purpose',
      verifyCommands: [
        { name: 'unit', command: 'node -e "process.stdout.write(\'boom\')" && node -e "process.exit(1)"', timeoutMs: 10_000 },
      ],
      requiredCommands: ['unit'],
    },
    exec,
  )
  const verified = await tool(tools, 'verified_task_verify').execute({ commandName: 'unit' }, exec)
  assert.equal(verified.ok, false)
  assert.equal(verified.status, 'ANALYZING')
  assert.ok(verified.failure)
  assert.equal(verified.failure.category, 'UNKNOWN_ERROR')
  assert.ok(verified.failure.id)

  const output = await tool(tools, 'verified_task').execute(
    { action: 'output', failureId: verified.failure.id, stream: 'stdout' },
    exec,
  )
  assert.equal(output.ok, true)
  assert.match(output.text, /boom/)
})

test('completion without verification is refused by the tool', async () => {
  const root = await tempDir('vl-gate-')
  await initGitRepo(root)
  const { tools } = await boot()
  const exec = execFor('session-gate', root)
  await tool(tools, 'verified_task_start').execute(
    { goal: 'no evidence', verifyCommands: [{ name: 'unit', command: 'node -e "process.exit(0)"', timeoutMs: 10_000 }] },
    exec,
  )
  const completed = await tool(tools, 'verified_task_complete').execute({}, exec)
  assert.equal(completed.ok, false)
  assert.equal(completed.verdict, 'REJECTED')
  assert.notEqual(completed.status, 'COMPLETED')
})

test('the reminder is scheduled at turn end and delivered once with a tool result', async () => {
  const root = await tempDir('vl-reminder-')
  await initGitRepo(root)
  const { tools, hooks } = await boot()
  const exec = execFor('session-reminder', root)
  await tool(tools, 'verified_task_start').execute(
    { goal: 'remind me', verifyCommands: [{ name: 'unit', command: 'node -e "process.exit(0)"', timeoutMs: 10_000 }] },
    exec,
  )
  await writeThrough(hooks, exec, 'README.md', () => writeFile(join(root, 'README.md'), 'changed\n'))

  // Turn ends with an unverified edit: the plugin records that a reminder is due.
  await hooks.get('agent/turn-stopping')[0]({ agent: exec.agent, turn: 1 })
  const first = await postTool(hooks, exec)
  assert.ok(Array.isArray(first.additionalContexts))
  assert.equal(first.additionalContexts.length, 1)
  assert.equal(first.additionalContexts[0].source.kind, 'dsh-verified-loop')
  assert.match(first.additionalContexts[0].content[0].text, /unverified/)

  // Delivered once per turn: a second tool result in the same turn must not repeat it.
  const second = await postTool(hooks, exec)
  const count = Array.isArray(second.additionalContexts) ? second.additionalContexts.length : 0
  assert.equal(count, 0)
})

test('reminder can be disabled by configuration', async () => {
  const root = await tempDir('vl-no-reminder-')
  await initGitRepo(root)
  const { tools, hooks } = await boot({ reminderEnabled: false })
  const exec = execFor('session-no-reminder', root)
  await tool(tools, 'verified_task_start').execute(
    { goal: 'quiet', verifyCommands: [{ name: 'unit', command: 'node -e "process.exit(0)"', timeoutMs: 10_000 }] },
    exec,
  )
  await writeThrough(hooks, exec, 'README.md', () => writeFile(join(root, 'README.md'), 'changed\n'))
  await hooks.get('agent/turn-stopping')[0]({ agent: exec.agent, turn: 1 })
  const downstream = await postTool(hooks, exec)
  assert.equal(downstream.additionalContexts, undefined)
})

test('coexists with a repeat-tool-reminder-style post-execute guard', async () => {
  const root = await tempDir('vl-coexist-')
  await initGitRepo(root)
  const { tools, hooks } = await boot()
  const exec = execFor('session-coexist', root)
  await tool(tools, 'verified_task_start').execute(
    { goal: 'coexist', verifyCommands: [{ name: 'unit', command: 'node -e "process.exit(0)"', timeoutMs: 10_000 }] },
    exec,
  )
  // Simulate another guard appended after this plugin: it also calls next() and
  // enriches additionalContexts instead of vetoing.
  const repeatStyle = async (_exec, _result, next) => {
    const downstream = await next()
    return { ...downstream, additionalContexts: [{ source: { kind: 'repeat-tool-reminder' } }, ...(downstream.additionalContexts ?? [])] }
  }
  hooks.get('tools/post-execute').push(repeatStyle)

  await writeThrough(hooks, exec, 'README.md', () => writeFile(join(root, 'README.md'), 'changed\n'))
  await hooks.get('agent/turn-stopping')[0]({ agent: exec.agent, turn: 1 })
  const result = await postTool(hooks, exec)
  assert.equal(result.additionalContexts.length, 2)
  assert.deepEqual(
    result.additionalContexts.map(context => context.source.kind).sort(),
    ['dsh-verified-loop', 'repeat-tool-reminder'],
  )
})

test('two sessions keep independent active tasks', async () => {
  const rootA = await tempDir('vl-session-a-')
  const rootB = await tempDir('vl-session-b-')
  await initGitRepo(rootA)
  await initGitRepo(rootB)
  const { tools } = await boot()
  const a = execFor('session-a', rootA)
  const b = execFor('session-b', rootB)
  const startedA = await tool(tools, 'verified_task_start').execute({ goal: 'task a', verifyCommands: [] }, a)
  const startedB = await tool(tools, 'verified_task_start').execute({ goal: 'task b', verifyCommands: [] }, b)
  assert.notEqual(startedA.task.taskId, startedB.task.taskId)

  const statusA = await tool(tools, 'verified_task').execute({ action: 'status' }, a)
  const statusB = await tool(tools, 'verified_task').execute({ action: 'status' }, b)
  assert.equal(statusA.task.goal, 'task a')
  assert.equal(statusB.task.goal, 'task b')
})

test('resume reloads persisted state after a plugin restart', async () => {
  const root = await tempDir('vl-resume-')
  await initGitRepo(root)
  const first = await boot()
  const exec = execFor('session-resume', root)
  const started = await tool(first.tools, 'verified_task_start').execute(
    { goal: 'survive restart', verifyCommands: [] },
    exec,
  )
  const taskId = started.task.taskId

  // Simulate a plugin restart with the same state directory.
  const second = await boot({ stateDir: first.stateDir })
  const resumed = await tool(second.tools, 'verified_task').execute({ action: 'resume', taskId }, exec)
  assert.equal(resumed.ok, true)
  assert.equal(resumed.task.taskId, taskId)
  assert.equal(resumed.task.goal, 'survive restart')
  assert.deepEqual(resumed.warnings, [])
})

test('tools never claim success for a write outside the task cwd', async () => {
  const root = await tempDir('vl-outside-')
  await initGitRepo(root)
  const { tools } = await boot()
  const exec = execFor('session-outside', root)
  const started = await tool(tools, 'verified_task_start').execute({ goal: 'stay inside', verifyCommands: [] }, exec)
  const edited = await tool(tools, 'verified_task_edit').execute({ path: '../outside.ts' }, exec)
  assert.equal(edited.ok, false)
  assert.match(edited.error, /outside the task cwd/)
  const status = await tool(tools, 'verified_task').execute({ action: 'status' }, exec)
  assert.equal(status.task.modifiedFiles.length, 0)
  assert.equal(started.task.taskId, status.task.taskId)
})

test('a missing task id surfaces as a structured tool error, not an exception', async () => {
  const root = await tempDir('vl-missing-')
  await initGitRepo(root)
  const { tools } = await boot()
  const result = await tool(tools, 'verified_task').execute({ action: 'status', taskId: 'does-not-exist' }, execFor('new-session', root))
  assert.equal(result.ok, false)
  assert.match(result.error, /not found/)
})

test('the project configuration file supplies commands without guessing', async () => {
  const root = await tempDir('vl-project-config-')
  await initGitRepo(root)
  await writeFileIn(
    root,
    '.dsh-verified-loop.json',
    JSON.stringify({
      verifyCommands: [{ name: 'project-unit', command: 'node -e "process.exit(0)"' }],
      requiredCommands: ['project-unit'],
    }),
  )
  const { tools } = await boot()
  const exec = execFor('session-project-config', root)
  const started = await tool(tools, 'verified_task_start').execute({ goal: 'use project config' }, exec)
  assert.equal(started.ok, true)
  assert.equal(started.projectConfig, '.dsh-verified-loop.json')
  assert.equal(started.task.commands.length, 1)
  assert.equal(started.task.commands[0].name, 'project-unit')
  const verified = await tool(tools, 'verified_task_verify').execute({ commandName: 'project-unit' }, exec)
  assert.equal(verified.ok, true)
})
