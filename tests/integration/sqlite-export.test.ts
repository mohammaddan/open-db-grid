// Exports on SQLite, on a file made here.

import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe } from 'vitest'
import { driverRegistry } from '@main/database/driverRegistry'
import type { DbConnection } from '@shared/models/connection'
import { exportCases } from './exportCases'

const home = mkdtempSync(join(tmpdir(), 'odg-lite-exp-'))
const file = join(home, 'a.db')
afterAll(() => rmSync(home, { recursive: true, force: true }))
const connection: DbConnection = {
  id: 'sqlite-export',
  name: 'sqlite',
  driver: 'sqlite',
  config: { host: '', port: 0, database: file, username: '', ssl: { mode: 'disable' }, connectTimeoutMs: 5000, poolSize: 1 },
  accessMode: 'read-write',
  production: false,
  color: 'blue',
  tags: [],
  groupId: null,
  createdAt: 0,
  updatedAt: 0
}

describe('export (SQLite)', () => {
  exportCases({
    schema: 'main',
    connect: () => driverRegistry.forEngine('sqlite').connect({ connection, secretProvider: async () => null }),
    admin: async (statements) => {
      const db = new DatabaseSync(file, { timeout: 3000 })
      try {
        for (const s of statements) db.exec(s)
      } finally {
        db.close()
      }
    }
  })
})
