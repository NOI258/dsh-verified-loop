import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { StateStore, createTaskState, resolveStateDir } from '../../lib/state-store.js'
import { tempDir } from '../helpers.mjs'

/** Build a minimal valid task state for store tests. */
function makeState(taskId, overrides = {}) {
  const state = createTaskState({
    taskId,
    goal: 'test',
    cwd: '/tmp',
    sessionId: null,
    agentId: null,
    verifyCommands: [],
    requiredCommands: [],
  })
  return { ...state, ...overrides }
}

test('save and load round-trip', async () => {
  const dir = await tempDir()
  const store = new StateStore(dir)
  const state = makeState('t1', { status: 'READING' })
  await store.saveTask(state)
  const loaded = await store.loadTask('t1')
  assert.equal(loaded.ok, true)
  assert.equal(loaded.state.taskId, 't1')
  assert.equal(loaded.state.status, 'READING')
  assert.equal(loaded.state.schemaVersion, 1)
})

test('missing task reports NOT_FOUND', async () => {
  const dir = await tempDir()
  const store = new StateStore(dir)
  const loaded = await store.loadTask('nope')
  assert.equal(loaded.ok, false)
  assert.equal(loaded.code, 'NOT_FOUND')
})

test('corrupt state fails safely and is never overwritten', async () => {
  const dir = await tempDir()
  const store = new StateStore(dir)
  await store.saveTask(makeState('t1'))
  const path = join(dir, 'tasks', 't1.json')
  const { writeFile, readFile } = await import('node:fs/promises')
  await writeFile(path, '{ this is not json')
  const loaded = await store.loadTask('t1')
  assert.equal(loaded.ok, false)
  assert.equal(loaded.code, 'CORRUPT')
  assert.match(loaded.error, /not valid JSON/)
  // The corrupt file must still be there byte for byte; recovery is a human decision.
  assert.equal(await readFile(path, 'utf8'), '{ this is not json')
})

test('newer schema version is refused instead of guessed', async () => {
  const dir = await tempDir()
  const store = new StateStore(dir)
  await store.saveTask(makeState('t1'))
  const path = join(dir, 'tasks', 't1.json')
  const { readFile, writeFile } = await import('node:fs/promises')
  const parsed = JSON.parse(await readFile(path, 'utf8'))
  parsed.schemaVersion = 99
  await writeFile(path, JSON.stringify(parsed))
  const loaded = await store.loadTask('t1')
  assert.equal(loaded.ok, false)
  assert.equal(loaded.code, 'INCOMPATIBLE')
})

test('unknown status is INVALID rather than silently accepted', async () => {
  const dir = await tempDir()
  const store = new StateStore(dir)
  await store.saveTask(makeState('t1'))
  const path = join(dir, 'tasks', 't1.json')
  const { readFile, writeFile } = await import('node:fs/promises')
  const parsed = JSON.parse(await readFile(path, 'utf8'))
  parsed.status = 'TELEPORTING'
  await writeFile(path, JSON.stringify(parsed))
  const loaded = await store.loadTask('t1')
  assert.equal(loaded.ok, false)
  assert.equal(loaded.code, 'INVALID')
})

test('atomic writes leave no temporary files behind', async () => {
  const dir = await tempDir()
  const store = new StateStore(dir)
  await store.saveTask(makeState('t1'))
  const entries = await readdir(join(dir, 'tasks'))
  assert.deepEqual(entries, ['t1.json'])
})

test('multiple tasks are isolated', async () => {
  const dir = await tempDir()
  const store = new StateStore(dir)
  await store.saveTask(makeState('a', { goal: 'alpha' }))
  await store.saveTask(makeState('b', { goal: 'beta' }))
  const a = await store.loadTask('a')
  const b = await store.loadTask('b')
  assert.equal(a.ok && a.state.goal, 'alpha')
  assert.equal(b.ok && b.state.goal, 'beta')
  assert.deepEqual(await store.listTasks(), ['a', 'b'])
})

test('concurrent saves of one task never corrupt the file', async () => {
  const dir = await tempDir()
  const store = new StateStore(dir)
  const state = makeState('t1')
  await Promise.all(
    Array.from({ length: 20 }, (_, index) => {
      state.notes = [`write ${index}`]
      return store.saveTask({ ...state, notes: [`write ${index}`] })
    }),
  )
  const loaded = await store.loadTask('t1')
  assert.equal(loaded.ok, true)
  assert.equal(loaded.state.taskId, 't1')
})

test('session pointer round-trips and clears', async () => {
  const dir = await tempDir()
  const store = new StateStore(dir)
  assert.equal(await store.loadSessionPointer('s1'), null)
  await store.saveSessionPointer('s1', 'task-1')
  assert.equal(await store.loadSessionPointer('s1'), 'task-1')
  await store.clearSessionPointer('s1')
  assert.equal(await store.loadSessionPointer('s1'), null)
})

test('state directory resolution honours the configured value', () => {
  assert.equal(resolveStateDir('/custom/state', '/profile'), '/custom/state')
  assert.equal(resolveStateDir(undefined, '/profile'), join('/profile', 'verified-loop'))
})

test('task ids with path separators cannot escape the state directory', async () => {
  const dir = await tempDir()
  const store = new StateStore(dir)
  await store.saveTask(makeState('../../escape'))
  const entries = await readdir(join(dir, 'tasks'))
  assert.equal(entries.length, 1)
  assert.ok(!entries[0].includes('/'))
})
