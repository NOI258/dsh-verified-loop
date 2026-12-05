/**
 * Final diff auditor.
 *
 * Runs read-only checks before a task is allowed to finish. It never commits,
 * pushes, deletes, or cleans anything: it reports, and the completion gate
 * refuses to label the task COMPLETED while a blocking issue remains.
 */

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { AuditIssue, AuditReport, TaskState } from './types.js'
import {
  changedFiles,
  gitStatusLines,
  isDependencyFile,
  isGitRepository,
  parseStatusPath,
  relativePath,
} from './git.js'
import { sha256, toPosixPath } from './util.js'

/** Options accepted by the auditor (paths are injectable for tests). */
export interface AuditOptions {
  /** Working directory to audit; defaults to the task cwd. */
  cwd?: string
  /** Paths to ignore, e.g. the plugin's own state directory inside the repo. */
  ignorePaths?: string[]
}

/** The last successful verification sequence number, if any. */
function lastSuccessSeq(state: TaskState): number {
  let seq = -1
  for (const verification of state.verifications) {
    if (verification.success) seq = Math.max(seq, verification.seq)
  }
  return seq
}

/** Audit one task's real workspace state. Never mutates the task. */
export async function auditTask(state: TaskState, options: AuditOptions = {}): Promise<AuditReport> {
  const cwd = options.cwd ?? state.cwd
  const issues: AuditIssue[] = []
  const gitAvailable = await isGitRepository(cwd)
  const baseStatus = state.baseline.gitStatus.map(line => parseStatusPath(line)).filter((path): path is string => path !== null)
  const baseSet = new Set(baseStatus)
  const recorded = new Map(state.modifiedFiles.map(file => [toPosixPath(file.path), file]))
  const ignored = new Set((options.ignorePaths ?? []).map(path => toPosixPath(path)))
  const isIgnored = (path: string): boolean => {
    if (ignored.has(path)) return true
    for (const prefix of ignored) {
      if (path === prefix || path.startsWith(`${prefix}/`)) return true
    }
    return false
  }

  let currentStatus: string[] = []
  let changed: string[] = []
  let unexpectedFiles: string[] = []

  if (gitAvailable) {
    const lines = await gitStatusLines(cwd)
    currentStatus = lines ?? []
    changed = ((await changedFiles(cwd)) ?? []).filter(path => !isIgnored(path))
    unexpectedFiles = changed.filter(path => !recorded.has(path) && !baseSet.has(path))
    for (const path of unexpectedFiles) {
      issues.push({
        code: 'unexpected-change',
        severity: 'blocking',
        detail: `file changed but was never recorded by the verification loop: ${path}`,
      })
    }
    for (const path of changed) {
      if (baseSet.has(path) && !recorded.has(path)) {
        issues.push({
          code: 'preexisting-dirty-file-changed',
          severity: 'warning',
          detail: `file was already dirty at baseline and is still modified: ${path} (user changes are preserved)`,
        })
      }
    }
  } else {
    issues.push({
      code: 'git-unavailable',
      severity: 'warning',
      detail: 'not a git work tree: unexpected-file detection is limited to recorded files',
    })
    // Without git we can only verify that recorded files still match the hash
    // the loop last observed, and that no recorded file was silently replaced.
    for (const file of state.modifiedFiles) {
      const absolute = resolve(cwd, file.path)
      try {
        const content = await readFile(absolute)
        if (file.afterSha256 !== null && sha256(content) !== file.afterSha256) {
          issues.push({
            code: 'file-changed-outside-record',
            severity: 'warning',
            detail: `recorded file no longer matches the hash the loop last observed: ${file.path}`,
          })
        }
      } catch {
        issues.push({
          code: 'recorded-file-missing',
          severity: 'warning',
          detail: `recorded file is missing: ${file.path}`,
        })
      }
    }
  }

  const successSeq = lastSuccessSeq(state)
  const unverifiedFiles = state.modifiedFiles
    .filter(file => !isIgnored(toPosixPath(file.path)) && file.seq > successSeq)
    .map(file => toPosixPath(file.path))
    .sort()
  for (const path of unverifiedFiles) {
    issues.push({
      code: 'unverified-change',
      severity: 'blocking',
      detail: `file was modified after the last successful verification: ${path}`,
    })
  }

  const dependencyChanges = changed.filter(path => isDependencyFile(path) || path.endsWith('/package.json'))
  for (const path of dependencyChanges) {
    if (!recorded.has(path)) {
      issues.push({
        code: 'unrecorded-dependency-change',
        severity: 'warning',
        detail: `dependency manifest or lockfile changed without being recorded: ${path}`,
      })
    }
  }

  const openFailures = state.failures
    .filter(failure => failure.resolution === 'OPEN' || failure.resolution === 'RETRIED')
    .map(failure => failure.id)
  for (const id of openFailures) {
    issues.push({
      code: 'open-failure',
      severity: 'blocking',
      detail: `failure record is still unresolved: ${id}`,
    })
  }

  if (!state.baseline.gitAvailable && gitAvailable) {
    issues.push({
      code: 'baseline-without-git',
      severity: 'info',
      detail: 'the task baseline was captured without git; unexpected changes rely on recorded files only',
    })
  }

  return {
    ok: !issues.some(issue => issue.severity === 'blocking'),
    gitAvailable,
    checkedAt: Date.now(),
    baseStatus,
    currentStatus,
    changedFiles: changed,
    unexpectedFiles,
    unverifiedFiles,
    dependencyChanges,
    openFailures,
    issues,
  }
}

/** Convert an absolute path under `cwd` into a recordable relative path. */
export function recordablePath(cwd: string, absolute: string): string | null {
  return relativePath(cwd, absolute)
}
