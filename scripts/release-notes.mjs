// Prints the release notes of one version, taken from CHANGELOG.md:
//   node scripts/release-notes.mjs v0.31.0
// Fails when the version has no notes, so a release can't go out without them.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const REPO = 'https://github.com/mohammaddan/open-db-grid'

/** every version of the changelog with its notes, newest first */
export function parseChangelog(text) {
  return text
    .split(/^## /m)
    .slice(1)
    .map((part) => {
      const m = /^\[(\d+\.\d+\.\d+)\] - (\d{4}-\d\d-\d\d)\n([\s\S]*)$/.exec(part)
      if (!m) throw new Error(`CHANGELOG.md: "## ${part.split('\n')[0]}" is not "## [version] - date"`)
      return { version: m[1], date: m[2], notes: m[3].trim() }
    })
}

export function releaseNotes(text, tag) {
  const all = parseChangelog(text)
  const at = all.findIndex((v) => v.version === tag.replace(/^v/, ''))
  if (at < 0 || !all[at].notes) throw new Error(`CHANGELOG.md has no notes for ${tag}`)
  const link = all[at + 1] ? `compare/v${all[at + 1].version}...v${all[at].version}` : `commits/v${all[at].version}`
  return `${all[at].notes}\n\n**Full Changelog**: ${REPO}/${link}\n`
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.stdout.write(releaseNotes(readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8'), process.argv[2] ?? ''))
}
