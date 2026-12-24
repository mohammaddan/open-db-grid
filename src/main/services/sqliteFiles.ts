// New SQLite database files, made only when the user asks for one.

import { writeFile } from 'node:fs/promises'
import { DatabaseError } from '@main/database/errors'

/**
 * Creates an empty database (for SQLite, an empty file is one). Never replaces
 * a file that is there, whatever the save dialog asked.
 */
export async function createSqliteFile(path: string): Promise<string> {
  try {
    await writeFile(path, '', { flag: 'wx' })
  } catch (err) {
    const e = err as NodeJS.ErrnoException
    if (e.code === 'EEXIST') {
      throw new DatabaseError({ message: `${path} is already there and was left as it is. Use "Browse…" to open it, or choose another name.`, code: 'EEXIST' })
    }
    throw new DatabaseError({ message: `Could not create ${path}: ${e.message}`, code: e.code })
  }
  return path
}
