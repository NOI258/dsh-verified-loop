/**
 * Test helpers: temporary directories, throwaway git repositories, and a fake
 * Cordis context. Everything runs on the local filesystem; no network, no LLM,
 * no API keys.
 */

import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

/** Create a unique temporary directory. */
export async function tempDir(prefix = 'dsh-verified-loop-') {
  return mkdtemp(join(tmpdir(), prefix))
}

/** Write a file under `root`, creating parent directories. */
export async function writeFileIn(root, relative, content) {
  const path = join(root, relative)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content)
  return path
}

/** Read a file under `root`. */
export async function readFileIn(root, relative) {
  return readFile(join(root, relative), 'utf8')
}

/** Run git deterministically in a test repository. */
export function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
      GIT_TERMINAL_PROMPT: '0',
    },
  })
}

/** Create a git repository with one commit containing README.md. */
export async function initGitRepo(root) {
  git(root, ['init', '--quiet'])
  git(root, ['config', 'user.name', 'test'])
  git(root, ['config', 'user.email', 'test@example.invalid'])
  await writeFileIn(root, 'README.md', '# fixture\n')
  git(root, ['add', '.'])
  git(root, ['commit', '--quiet', '-m', 'initial'])
  return root
}

/** Build a fake Cordis context that records registrations and hooks. */
export function fakeContext() {
  const tools = []
  const hooks = new Map()
  const logs = []
  const ctx = {
    tools: {
      register(definition) {
        tools.push(definition)
      },
    },
    on(event, handler) {
      const list = hooks.get(event) ?? []
      list.push(handler)
      hooks.set(event, list)
      return () => {}
    },
    logger: {
      info: (...args) => logs.push({ level: 'info', args }),
      warn: (...args) => logs.push({ level: 'warn', args }),
    },
  }
  return { ctx, tools, hooks, logs }
}

/** Run a hook chain the way a Cordis waterfall would: `next()` runs the rest. */
export async function runWaterfall(handlers, args, fallback) {
  let index = -1
  const dispatch = async (position) => {
    if (position <= index) throw new Error('next() called twice')
    index = position
    const handler = handlers[position]
    if (handler === undefined) return fallback()
    return handler(...args, () => dispatch(position + 1))
  }
  return dispatch(0)
}

/** Sleep for a number of milliseconds. */
export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Find a free TCP port-ish unique string for isolation tests. */
export function uniqueName(prefix = 'x') {
  return `${prefix}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
}
