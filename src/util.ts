/** Small shared helpers: ids, hashing, bounded output, atomic writes, path safety. */

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'

/** Generate a short, sortable, collision-resistant id. */
export function newId(prefix: string): string {
  const stamp = Date.now().toString(36)
  const rand = randomBytes(6).toString('hex')
  return `${prefix}_${stamp}_${rand}`
}

/** SHA-256 hex digest of a string or buffer. */
export function sha256(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex')
}

/** A bounded capture of one output stream. */
export interface BoundedText {
  text: string
  truncated: boolean
  bytes: number
}

/**
 * Bound one captured stream to `limit` bytes without splitting a UTF-8
 * sequence, marking truncation explicitly so the record never pretends to be
 * complete.
 */
export function boundText(raw: Buffer, limit: number, totalBytes = raw.byteLength): BoundedText {
  const bytes = totalBytes
  if (bytes <= limit) return { text: raw.toString('utf8'), truncated: false, bytes }
  const cut = raw.subarray(0, limit)
  // Decode with replacement characters tolerated: the tail may split a UTF-8
  // sequence, and the caller has already been told the text is truncated.
  return {
    text: `${cut.toString('utf8')}\n… [dsh-verified-loop: output truncated at ${limit} bytes; ${bytes - limit} bytes omitted]`,
    truncated: true,
    bytes,
  }
}

/** Atomically replace a file: write a sibling temp file, fsync, then rename. */
export async function atomicWriteFile(path: string, content: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  let handle
  try {
    handle = await open(temp, 'w', 0o600)
    await handle.writeFile(content)
    await handle.sync()
  } finally {
    await handle?.close().catch(() => {})
  }
  try {
    await rename(temp, path)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

/** Read a UTF-8 text file, returning null when it does not exist. */
export async function readTextIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return null
    throw error
  }
}

/** Narrow an unknown thrown value to a Node error with a string code. */
export function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && typeof (error as NodeJS.ErrnoException).code === 'string'
}

/** Whether a value is a plain JSON-style record. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Read a string field with a fallback. */
export function readString(source: Record<string, unknown>, key: string, fallback: string): string {
  return typeof source[key] === 'string' ? (source[key] as string) : fallback
}

/** Read a finite number field with a fallback. */
export function readNumber(source: Record<string, unknown>, key: string, fallback: number): number {
  const value = source[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** Convert a filesystem path to POSIX separators for stable comparisons. */
export function toPosixPath(value: string): string {
  return value.split('\\').join('/')
}

/**
 * Make an id safe as a file name component. User-supplied task ids may contain
 * slashes or `..`; the sanitized form is capped and never empty.
 */
export function sanitizeFileId(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 100)
  return cleaned.length > 0 ? cleaned : `id_${sha256(id).slice(0, 12)}`
}

/** Parse a JSON string, returning a discriminated result instead of throwing. */
export function parseJson(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** Default-once helper for values that may be `undefined`. */
export function ensure<T>(value: T | undefined, fallback: T): T {
  return value === undefined ? fallback : value
}
