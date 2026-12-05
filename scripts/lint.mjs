/**
 * Minimal project lint: checks that are cheap, deterministic, and real.
 *
 * 1. Every shipped entry point exists and is importable as a module.
 * 2. No secret-looking literal is committed.
 * 3. No `console.log` in library sources (the plugin logs through ctx.logger).
 * 4. No leftover `.only(` in tests (a skipped suite must fail loudly).
 *
 * This is not a style linter; it is a release guard. Errors exit non-zero.
 */

import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = new URL('..', import.meta.url).pathname
const failures = []

/** Recursively list files with one extension under a directory. */
async function listFiles(dir, extension) {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true })
  const files = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (!entry.name.endsWith(extension)) continue
    files.push(join(entry.parentPath ?? entry.path, entry.name))
  }
  return files
}

/** Fail when a shipped entry path is missing. */
async function checkEntryPoints() {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const missing = []
  if (pkg.main && !(await exists(join(root, pkg.main)))) missing.push(pkg.main)
  if (pkg.types && !(await exists(join(root, pkg.types)))) missing.push(pkg.types)
  if (pkg.dsh?.bundle?.patch && !(await exists(join(root, pkg.dsh.bundle.patch)))) missing.push(pkg.dsh.bundle.patch)
  if (missing.length > 0) failures.push(`package.json references missing files: ${missing.join(', ')}`)
}

/** Whether a path exists. */
async function exists(path) {
  try {
    await readFile(path)
    return true
  } catch {
    return false
  }
}

/** Import every compiled module so syntax and resolution errors surface here. */
async function checkImports() {
  const libFiles = await listFiles(join(root, 'lib'), '.js')
  if (libFiles.length === 0) {
    failures.push('lib/ is empty; run npm run build first')
    return
  }
  for (const file of libFiles) {
    try {
      await import(pathToFileURL(file).href)
    } catch (error) {
      failures.push(`cannot import ${relative(root, file)}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/** Detect committed secrets and debugging leftovers. */
async function checkSources() {
  const files = [...(await listFiles(join(root, 'src'), '.ts')), ...(await listFiles(join(root, 'test'), '.mjs'))]
  const secretPatterns = [
    /AKIA[0-9A-Z]{16}/,
    /-----BEGIN (RSA|OPENSSH|EC) PRIVATE KEY-----/,
    /(?:api[_-]?key|secret|token|password)\s*[:=]\s*['"][A-Za-z0-9/+_-]{20,}['"]/i,
    /sk-[A-Za-z0-9]{20,}/,
  ]
  for (const file of files) {
    const text = await readFile(file, 'utf8')
    const display = relative(root, file)
    for (const pattern of secretPatterns) {
      if (pattern.test(text)) failures.push(`${display}: looks like a committed secret (${pattern})`)
    }
    if (display.startsWith('src/') && /console\.(log|debug)\(/.test(text)) {
      failures.push(`${display}: use ctx.logger instead of console.*`)
    }
    if (/\.only\(/.test(text)) failures.push(`${display}: test file contains .only(), which would hide skipped tests`)
  }
}

await checkEntryPoints()
await checkImports()
await checkSources()

if (failures.length > 0) {
  for (const failure of failures) console.error(`lint: ${failure}`)
  process.exitCode = 1
} else {
  console.log('lint: ok (entry points, imports, secrets, debug leftovers, .only)')
}
