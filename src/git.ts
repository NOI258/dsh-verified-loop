/**
 * Read-only Git inspection used by the baseline capture, the diff auditor, and
 * safe rollback verification.
 *
 * Only read-only commands are ever executed (`status`, `rev-parse`, `diff`).
 * The plugin never runs `git checkout`, `git reset`, `git clean`, `git commit`,
 * or `git push`.
 */

import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { sha256, toPosixPath } from './util.js'

/** Maximum diff text captured for the audit report. */
const MAX_DIFF_BYTES = 512 * 1024
/** Git command timeout. */
const GIT_TIMEOUT_MS = 15_000

/** Result of one read-only git invocation. */
export interface GitResult {
  ok: boolean
  code: number | null
  stdout: string
  stderr: string
  /** Present when git is missing or the directory is not a repository. */
  unavailable: boolean
}

/** Run one read-only git command. Never throws for normal git failures. */
export async function runGit(cwd: string, args: readonly string[]): Promise<GitResult> {
  return new Promise(resolvePromise => {
    let child
    try {
      child = spawn('git', [...args], {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      })
    } catch (error) {
      resolvePromise({
        ok: false,
        code: null,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        unavailable: true,
      })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (result: GitResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(result)
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish({ ok: false, code: null, stdout, stderr: `${stderr}\ngit timed out after ${GIT_TIMEOUT_MS}ms`, unavailable: false })
    }, GIT_TIMEOUT_MS)
    timer.unref?.()
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_DIFF_BYTES) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', error => {
      finish({ ok: false, code: null, stdout, stderr: error.message, unavailable: true })
    })
    child.on('close', code => {
      finish({ ok: code === 0, code, stdout, stderr, unavailable: false })
    })
  })
}

/** Whether `cwd` is inside a git work tree. */
export async function isGitRepository(cwd: string): Promise<boolean> {
  const result = await runGit(cwd, ['rev-parse', '--is-inside-work-tree'])
  return result.ok && result.stdout.trim() === 'true'
}

/** Current HEAD commit, or null (unborn branch / no repo). */
export async function gitHead(cwd: string): Promise<string | null> {
  const result = await runGit(cwd, ['rev-parse', 'HEAD'])
  return result.ok ? result.stdout.trim() : null
}

/** Porcelain status lines for the work tree. */
export async function gitStatusLines(cwd: string): Promise<string[] | null> {
  if (!(await isGitRepository(cwd))) return null
  const result = await runGit(cwd, ['status', '--porcelain=v1', '--untracked-files=all'])
  if (!result.ok) return null
  return result.stdout.split(/\r?\n/).filter(line => line.length > 0)
}

/** Extract a normalized repository-relative path from one porcelain line. */
export function parseStatusPath(line: string): string | null {
  if (line.length < 4) return null
  let path = line.slice(3)
  // Renames/copies are reported as `old -> new`; the new path is the current one.
  const arrow = path.indexOf(' -> ')
  if (arrow >= 0) path = path.slice(arrow + 4)
  path = path.trim()
  while (path.startsWith('"') && path.endsWith('"') && path.length >= 2) path = path.slice(1, -1)
  return path.length > 0 ? toPosixPath(path) : null
}

/** Changed files (tracked or untracked) reported by git status. */
export async function changedFiles(cwd: string): Promise<string[] | null> {
  const lines = await gitStatusLines(cwd)
  if (lines === null) return null
  const files = new Set<string>()
  for (const line of lines) {
    const path = parseStatusPath(line)
    if (path !== null) files.add(path)
  }
  return [...files].sort()
}

/** Full `git diff` text (tracked changes only), bounded. */
export async function gitDiffText(cwd: string): Promise<string | null> {
  if (!(await isGitRepository(cwd))) return null
  const result = await runGit(cwd, ['diff', '--no-color', '--no-ext-diff'])
  return result.ok ? result.stdout.slice(0, MAX_DIFF_BYTES) : null
}

/** The pre-existing dirty state captured as the task baseline. */
export interface DirtyFileSnapshot {
  path: string
  sha256: string | null
}

/** Capture content hashes of files that were already dirty when the task started. */
export async function captureDirtySnapshot(cwd: string, files: readonly string[]): Promise<DirtyFileSnapshot[]> {
  const snapshots: DirtyFileSnapshot[] = []
  for (const path of files) {
    const absolute = resolve(cwd, path)
    try {
      const content = await readFile(absolute)
      snapshots.push({ path, sha256: sha256(content) })
    } catch {
      // Deleted or unreadable at baseline time: record that it was absent.
      snapshots.push({ path, sha256: null })
    }
  }
  return snapshots
}

/** Repository-relative POSIX path for an absolute path under `cwd`. */
export function relativePath(cwd: string, absolute: string): string | null {
  const rel = relative(resolve(cwd), resolve(absolute))
  if (rel.length === 0) return null
  if (rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) return null
  return toPosixPath(rel)
}

/** Files whose change is a dependency/lockfile change worth auditing. */
export const DEPENDENCY_FILES: readonly string[] = [
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'Cargo.toml',
  'Cargo.lock',
  'go.mod',
  'go.sum',
  'requirements.txt',
  'pyproject.toml',
  'poetry.lock',
  'Gemfile',
  'Gemfile.lock',
]

/** Whether a repo-relative path is a dependency manifest or lockfile. */
export function isDependencyFile(path: string): boolean {
  return DEPENDENCY_FILES.includes(path)
}
