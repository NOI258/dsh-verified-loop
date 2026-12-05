/**
 * Failure classification.
 *
 * The classifier never guesses when the evidence is weak: it matches explicit
 * signatures (exit codes, spawn errors, recognized diagnostics) and returns
 * `UNKNOWN_ERROR` otherwise. Every result keeps the raw lines that produced
 * the label, so the model can always see the original error instead of a
 * natural-language summary.
 */

import type { FailureCategory, FailureClassification } from './types.js'
import { sha256 } from './util.js'

/** The raw inputs the classifier is allowed to look at. */
export interface ClassificationInput {
  command: string
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  stdout: string
  stderr: string
  spawnError: string | null
}

/** One classification rule. `test` returns the raw evidence lines it matched. */
interface Rule {
  id: string
  category: FailureCategory
  confidence: 'certain' | 'probable'
  test: (input: ClassificationInput, combined: string) => string[] | null
}

const ANSI_PATTERN = /\u001B\[[0-?]*[ -/]*[@-~]/g

/** Strip ANSI escapes from captured output before matching. */
function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '')
}

/** Collect the non-empty upstream lines that match a pattern, capped. */
function matchingLines(text: string, pattern: RegExp, cap = 5): string[] {
  const lines = text.split(/\r?\n/)
  const hits: string[] = []
  for (const line of lines) {
    if (line.trim().length === 0) continue
    pattern.lastIndex = 0
    if (pattern.test(line)) {
      hits.push(line.trimEnd())
      if (hits.length >= cap) break
    }
  }
  return hits
}

/** Split a combined diagnostic pattern into evidence lines, preserving order. */
function matchAny(text: string, patterns: RegExp[], cap = 5): string[] {
  const hits: string[] = []
  for (const pattern of patterns) {
    for (const line of matchingLines(text, pattern, cap)) {
      if (hits.length < cap && !hits.includes(line)) hits.push(line)
    }
  }
  return hits
}

// Rules are evaluated in order. Explicit process-level facts (timeout, spawn
// error, exit 127/126, fatal signal) come first; content rules follow.
const RULES: Rule[] = [
  {
    id: 'timeout',
    category: 'TIMEOUT',
    confidence: 'certain',
    test: input => (input.timedOut ? [`timedOut=true command=${input.command}`] : null),
  },
  {
    id: 'spawn-enoent',
    category: 'COMMAND_NOT_FOUND',
    confidence: 'certain',
    test: input => {
      if (input.spawnError === null) return null
      if (!/ENOENT/i.test(input.spawnError)) return null
      return [input.spawnError]
    },
  },
  {
    id: 'spawn-eacces',
    category: 'PERMISSION_ERROR',
    confidence: 'certain',
    test: input => {
      if (input.spawnError === null) return null
      if (!/EACCES|EPERM/i.test(input.spawnError)) return null
      return [input.spawnError]
    },
  },
  {
    id: 'spawn-other',
    category: 'ENVIRONMENT_ERROR',
    confidence: 'certain',
    test: input => (input.spawnError === null ? null : [input.spawnError]),
  },
  {
    id: 'exit-127',
    category: 'COMMAND_NOT_FOUND',
    confidence: 'certain',
    test: input =>
      input.exitCode === 127
        ? [`exitCode=127 command=${input.command}`]
        : null,
  },
  {
    id: 'exit-126',
    category: 'PERMISSION_ERROR',
    confidence: 'certain',
    test: input =>
      input.exitCode === 126
        ? [`exitCode=126 command=${input.command}`]
        : null,
  },
  {
    id: 'fatal-signal',
    category: 'ENVIRONMENT_ERROR',
    confidence: 'probable',
    test: input =>
      input.signal !== null && !input.timedOut
        ? [`terminated by signal ${input.signal}`]
        : null,
  },
  {
    id: 'package-manager-missing-dependency',
    category: 'DEPENDENCY_ERROR',
    confidence: 'certain',
    test: (_input, combined) =>
      matchAny(combined, [
        /npm ERR! code E404/,
        /npm ERR! code ERESOLVE/,
        /npm ERR! code ETARGET/,
        /npm ERR! 404 .* is not in (this )?registry/,
        /npm ERR! notarget No matching version found/,
        /Could not resolve dependency/,
        /ERESOLVE unable to resolve dependency tree/,
      ]),
  },
  {
    id: 'missing-module',
    category: 'DEPENDENCY_ERROR',
    confidence: 'probable',
    test: (_input, combined) =>
      matchAny(combined, [
        /Cannot find module ['"][^'"]+['"]/,
        /Error: Cannot find package ['"][^'"]+['"]/,
        /ModuleNotFoundError: No module named /,
        /ImportError: No module named /,
        /error: failed to (get|load) manifest/,
        /error: failed to (resolve|download) .+/,
      ]),
  },
  {
    id: 'tsc-diagnostics',
    category: 'COMPILE_ERROR',
    confidence: 'certain',
    test: (_input, combined) =>
      matchAny(combined, [
        /error TS\d{3,5}:/,
        /^\S+[.)]?\(\d+,\d+\): error TS\d{3,5}:/m,
      ]),
  },
  {
    id: 'rustc-diagnostics',
    category: 'COMPILE_ERROR',
    confidence: 'certain',
    test: (_input, combined) =>
      matchAny(combined, [/^error\[E\d{4}\]/m, /^error: could not compile /m, /aborting due to \d+ previous error/]),
  },
  {
    id: 'generic-compile-error',
    category: 'COMPILE_ERROR',
    confidence: 'probable',
    test: (_input, combined) =>
      matchAny(combined, [
        /^.*error: cannot find symbol$/m,
        /^\s*\^+\s*$/m,
        /SyntaxError: /,
        /BUILD FAILED/,
        /^Build failed/m,
      ]),
  },
  {
    id: 'node-test-failure',
    category: 'ASSERTION_FAILURE',
    confidence: 'certain',
    test: (_input, combined) =>
      matchAny(combined, [
        /AssertionError/,
        /Assertion failed/,
        /^not ok \d+/m,
        /^# fail \d+/m,
        /^FAIL\s+\S+/m,
        /^test result: FAILED/m,
        /panicked at .*assertion/,
      ]),
  },
  {
    id: 'expectation-failure',
    category: 'ASSERTION_FAILURE',
    confidence: 'probable',
    test: (_input, combined) =>
      matchAny(combined, [
        /Error: expect\(/,
        /Expected: /,
        /Received: /,
        /expected .+ to (be|equal|deeply equal|throw)/,
        /^\s*✕\s+/m,
      ]),
  },
  {
    id: 'permission-error',
    category: 'PERMISSION_ERROR',
    confidence: 'probable',
    test: (_input, combined) =>
      matchAny(combined, [
        /EACCES/,
        /EPERM/,
        /Permission denied/,
        /Operation not permitted/,
      ]),
  },
  {
    id: 'environment-error',
    category: 'ENVIRONMENT_ERROR',
    confidence: 'probable',
    test: (_input, combined) =>
      matchAny(combined, [
        /ENOSPC/,
        /No space left on device/,
        /EMFILE/,
        /EADDRINUSE/,
        /Address already in use/,
        /ECONNREFUSED/,
        /ETIMEDOUT/,
        /ENETUNREACH/,
        /Cannot connect to the Docker daemon/,
      ]),
  },
]

/**
 * Normalize a diagnostic line into a stable signature: drop ANSI escapes,
 * absolute path prefixes, line/column numbers, durations, and hex addresses.
 * Two runs that fail for the same reason should hash identically.
 */
export function normalizeForFingerprint(line: string): string {
  return stripAnsi(line)
    .replace(/\b\d+(\.\d+)?m?s\b/g, '<time>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<addr>')
    .replace(/(^|\s)\/[\w./-]+\/([\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|rs|py|go|java|cpp|c|h))/g, '$1<path>/$2')
    .replace(/\(\d+,\d+\)/g, '(<line>,<col>)')
    .replace(/:\d+:\d+/g, ':<line>:<col>')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Stable error signature. Two different categories never share a fingerprint,
 * and the same error text after normalization maps to the same signature.
 */
export function computeFingerprint(input: ClassificationInput, classification: FailureClassification): string {
  const anchors = classification.evidence
    .map(normalizeForFingerprint)
    .filter(line => line.length > 0)
    .slice(0, 3)
  const material = anchors.length > 0 ? anchors.join('\n') : `${input.exitCode ?? 'null'}|${input.signal ?? 'null'}`
  return `${classification.category}:${sha256(material).slice(0, 16)}`
}

/**
 * Classify one verification result.
 *
 * @param input - exit code, signal, timeout flag, both streams, and any spawn error.
 * @returns a structured classification with raw evidence lines.
 */
export function classifyFailure(input: ClassificationInput): FailureClassification {
  const combined = stripAnsi(`${input.stdout}\n${input.stderr}`)
  for (const rule of RULES) {
    const evidence = rule.test(input, combined)
    if (evidence !== null && evidence.length > 0) {
      return {
        category: rule.category,
        ruleId: rule.id,
        evidence,
        confidence: rule.confidence,
        notes: [
          `exitCode=${input.exitCode === null ? 'null' : String(input.exitCode)}`,
          `timedOut=${String(input.timedOut)}`,
          `signal=${input.signal ?? 'null'}`,
          `command=${input.command}`,
        ],
      }
    }
  }
  return {
    category: 'UNKNOWN_ERROR',
    ruleId: 'no-rule-matched',
    evidence: [],
    confidence: 'unknown',
    notes: [
      `exitCode=${input.exitCode === null ? 'null' : String(input.exitCode)}`,
      `timedOut=${String(input.timedOut)}`,
      `signal=${input.signal ?? 'null'}`,
      `command=${input.command}`,
      'no recognized failure signature; inspect the raw stdout/stderr',
    ],
  }
}
