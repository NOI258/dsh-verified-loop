#!/usr/bin/env node
/**
 * Example project verification command.
 *
 * It checks that the fixture file contains the expected marker. It is a real
 * check: a missing marker exits non-zero, so the loop records a failure instead
 * of trusting the model.
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const target = join(process.cwd(), 'fixture.txt')

try {
  const text = await readFile(target, 'utf8')
  if (!/^verification: ok$/m.test(text)) {
    console.error(`fixture.txt does not contain the required marker "verification: ok": ${target}`)
    process.exit(1)
  }
  console.log('fixture check passed')
} catch (error) {
  console.error(`cannot read fixture.txt: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
