// The table a file is imported into, when the import makes it: the same checks,
// statement and messages for every engine.

import { createTableSql, newTableErrors } from '@shared/import/newTable'
import type { SqlDialect } from '@shared/sql/dialect'
import type { QueryErrorInfo } from '@shared/models/result'
import type { CopyFileInput } from './postgresImport'
import { DatabaseError } from './errors'

/** the CREATE TABLE of this import; null when it fills a table that exists */
export function createSqlFor(dialect: SqlDialect, input: CopyFileInput): string | null {
  if (!input.create) return null
  const errors = newTableErrors(dialect, input.table, input.create)
  const names = new Set(input.create.columns.map((c) => c.name))
  const targets = input.mapping.filter((m) => m !== null)
  if (targets.some((m) => !names.has(m))) errors.push('A column of the file has no column in the new table.')
  if (new Set(targets).size !== targets.length) errors.push('Each table column can be filled from one file column only.')
  if (errors.length) throw new DatabaseError({ message: errors.join(' ') })
  return createTableSql(dialect, input.schema, input.table, input.create)
}

export const nameTaken = (input: CopyFileInput, info: QueryErrorInfo): DatabaseError =>
  new DatabaseError({
    ...info,
    message: `${input.schema} already has something named ${input.table}. Nothing was changed: choose another name.`,
    code: 'ODG_NAME_TAKEN'
  })

export const importCancelled = (input: CopyFileInput): DatabaseError =>
  new DatabaseError({
    message: input.create ? 'Stopped. The table was not created.' : input.match ? 'Stopped. Nothing was changed.' : 'Import cancelled. No rows were added.',
    code: 'ODG_IMPORT_CANCELLED'
  })
