/**
 * Project-level configuration.
 *
 * Verification commands must come from the user or from the project, never
 * from a guess. This module reads an optional `.dsh-verified-loop.json` from
 * the project root; a malformed file fails loudly instead of silently
 * disabling verification coverage.
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isAbsolute, relative } from 'node:path'
import type { FailureCategory, VerifyCommand } from './types.js'
import { FAILURE_CATEGORIES } from './types.js'
import { isRecord, isNodeError, parseJson, toPosixPath } from './util.js'

/** Loaded project configuration. */
export interface ProjectConfig {
  verifyCommands: VerifyCommand[]
  requiredCommands: string[]
  retryBudget: Partial<Record<FailureCategory, number>>
  /** The file the configuration came from, or null when absent. */
  source: string | null
}

/** An empty configuration. */
export function emptyProjectConfig(): ProjectConfig {
  return { verifyCommands: [], requiredCommands: [], retryBudget: {}, source: null }
}

/** Validate one command-like record from untrusted JSON. */
function readCommand(value: unknown, index: number, defaultTimeoutMs: number): VerifyCommand {
  if (!isRecord(value)) throw new Error(`verifyCommands[${index}] must be an object`)
  const name = typeof value.name === 'string' ? value.name.trim() : ''
  const command = typeof value.command === 'string' ? value.command.trim() : ''
  if (name.length === 0) throw new Error(`verifyCommands[${index}].name must be a non-empty string`)
  if (command.length === 0) throw new Error(`verifyCommands[${index}].command must be a non-empty string`)
  const timeoutMs =
    typeof value.timeoutMs === 'number' && Number.isFinite(value.timeoutMs) && value.timeoutMs > 0
      ? Math.floor(value.timeoutMs)
      : defaultTimeoutMs
  return { name, command, timeoutMs }
}

/**
 * Read the optional project configuration file.
 *
 * @param cwd - project root.
 * @param fileName - configuration file name (relative to `cwd`).
 * @param defaultTimeoutMs - fallback timeout for commands without one.
 */
export async function loadProjectConfig(
  cwd: string,
  fileName: string,
  defaultTimeoutMs: number,
): Promise<ProjectConfig> {
  const path = isAbsolute(fileName) ? fileName : join(cwd, fileName)
  const display = isAbsolute(fileName) ? fileName : toPosixPath(relative(cwd, path))
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return emptyProjectConfig()
    throw new Error(`cannot read project configuration ${display}: ${String(error)}`)
  }
  const parsed = parseJson(text)
  if (!parsed.ok) throw new Error(`project configuration ${display} is not valid JSON: ${parsed.error}`)
  if (!isRecord(parsed.value)) throw new Error(`project configuration ${display} must be a JSON object`)
  const raw = parsed.value

  const verifyCommands = Array.isArray(raw.verifyCommands)
    ? raw.verifyCommands.map((value, index) => readCommand(value, index, defaultTimeoutMs))
    : []
  const nameSet = new Set(verifyCommands.map(command => command.name))
  if (nameSet.size !== verifyCommands.length) throw new Error(`${display}: duplicate verification command names`)

  const requiredCommands = Array.isArray(raw.requiredCommands)
    ? raw.requiredCommands.map((value, index) => {
        if (typeof value !== 'string' || value.trim().length === 0) {
          throw new Error(`${display}: requiredCommands[${index}] must be a non-empty string`)
        }
        const name = value.trim()
        if (!nameSet.has(name)) throw new Error(`${display}: required command "${name}" is not configured`)
        return name
      })
    : []

  const retryBudget: Partial<Record<FailureCategory, number>> = {}
  if (raw.retryBudget !== undefined) {
    if (!isRecord(raw.retryBudget)) throw new Error(`${display}: retryBudget must be an object`)
    for (const category of FAILURE_CATEGORIES) {
      const value = raw.retryBudget[category]
      if (value === undefined) continue
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new Error(`${display}: retryBudget.${category} must be a non-negative number`)
      }
      retryBudget[category] = Math.floor(value)
    }
  }

  return { verifyCommands, requiredCommands, retryBudget, source: display }
}
