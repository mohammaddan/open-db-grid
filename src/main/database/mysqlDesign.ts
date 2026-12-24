// Table designer, MySQL side: read a table into the designer's model. Columns
// and keys come from SHOW CREATE TABLE, which prints them exactly as they have
// to be repeated in an ALTER; information_schema adds the row estimate.

import type { LoadedTableDesign } from '@shared/design/tableDesign'
import { parseCreateTable } from '@shared/design/mysqlDesign'
import { quoteIdentIn } from '@shared/sql/dialect'
import type { MyQuery } from './mysqlMetadata'

/**
 * The session the designer reads and changes tables in: names and strings
 * print and parse the default way, and a value that does not fit a new type
 * stops the change (without strict mode MySQL would cut it silently).
 */
export async function prepareDesignSession(q: MyQuery): Promise<void> {
  const mode = String((await q.rows<{ m: string }>('SELECT @@SESSION.sql_mode AS m'))[0]?.m ?? '')
  const keep = mode.split(',').filter((m) => /^\w+$/.test(m) && !/^(ANSI|ANSI_QUOTES|NO_BACKSLASH_ESCAPES|STRICT_ALL_TABLES)$/i.test(m))
  await q.rows(`SET SESSION sql_mode = '${[...keep, 'STRICT_ALL_TABLES'].join(',')}'`)
  await q.rows('SET SESSION sql_quote_show_create = 1')
}

/** DROP CHECK, RENAME COLUMN and all-or-nothing ALTERs came with MySQL 8.0.16 */
export function designUnsupported(version: string): string | undefined {
  if (/mariadb/i.test(version)) return 'Editing tables on MariaDB is not supported yet.'
  const [major, minor, patch] = version.split(/[.-]/).map((n) => parseInt(n, 10) || 0)
  const ok = major > 8 || (major === 8 && (minor > 0 || patch >= 16))
  return ok ? undefined : `Editing tables needs MySQL 8.0.16 or newer (this server is ${version}).`
}

export async function loadMysqlTableDesign(q: MyQuery, schema: string, table: string): Promise<LoadedTableDesign | null> {
  const info = (
    await q.rows<Record<string, unknown>>(
      `SELECT TABLE_TYPE AS type, ENGINE AS engine, TABLE_COLLATION AS collation, TABLE_COMMENT AS comment,
              TABLE_ROWS AS est, CREATE_OPTIONS AS options, VERSION() AS version
         FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
      [schema, table]
    )
  )[0]
  if (!info) return null
  if (String(info.type) !== 'BASE TABLE') {
    return {
      design: { schema, originalName: table, name: table, comment: '', estimatedRows: 0, columns: [], constraints: [], indexes: [] },
      relkind: 'view',
      editable: false,
      reason: 'This is a view; edit its query instead.'
    }
  }
  const ddl = (await q.rows<Record<string, unknown>>(`SHOW CREATE TABLE ${quoteIdentIn('mysql', schema)}.${quoteIdentIn('mysql', table)}`))[0]
  const design = parseCreateTable(schema, table, String(ddl?.['Create Table'] ?? ''))
  design.comment = String(info.comment ?? '')
  design.estimatedRows = Number(info.est) || 0
  const reason = designUnsupported(String(info.version ?? ''))
  return {
    design,
    relkind: /\bpartitioned\b/i.test(String(info.options ?? '')) ? 'partitioned' : 'table',
    editable: !reason,
    reason,
    options: [info.engine, info.collation].filter(Boolean).join(' · ')
  }
}
