// Release pages are filled from CHANGELOG.md: the version about to be released must be in it.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
// @ts-expect-error a plain script, run by the release workflow as it is
import { parseChangelog, releaseNotes } from '../../scripts/release-notes.mjs'

const root = join(__dirname, '../..')
const text = readFileSync(join(root, 'CHANGELOG.md'), 'utf8')
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }

describe('CHANGELOG.md', () => {
  it('starts with the current version and has notes for every one, newest first', () => {
    const all = parseChangelog(text) as Array<{ version: string; notes: string }>
    expect(all[0].version).toBe(version)
    for (const v of all) expect(v.notes, v.version).toMatch(/^- /m)
    const order = all.map((v) => v.version.split('.').reduce((n, x) => n * 1000 + Number(x), 0))
    expect(order).toEqual([...new Set(order)].sort((a, b) => b - a))
  })

  it('makes the text of a release page', () => {
    const notes = releaseNotes(text, 'v0.30.0') as string
    expect(notes).toMatch(/^### Added\n- \*\*Export the whole table\*\*/)
    expect(notes).toContain('compare/v0.29.0...v0.30.0')
    expect(notes).not.toContain('0.31.0')
    expect(() => releaseNotes(text, 'v9.9.9')).toThrow('no notes for v9.9.9')
  })
})
