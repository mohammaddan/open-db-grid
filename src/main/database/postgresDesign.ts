// Table designer, PostgreSQL side: read a table straight from the catalogs
// into the designer's model. Columns are identified by attnum, constraints and
// indexes by their names, so the SQL generator can tell a rename from a drop.

import type { DesignConstraint, DesignIndex, FkAction, LoadedTableDesign, TableDesign } from '@shared/design/tableDesign'
import type { SqlClient } from './metadata'

const RELKINDS: Record<string, LoadedTableDesign['relkind']> = {
  r: 'table',
  p: 'partitioned',
  v: 'view',
  m: 'matview',
  f: 'foreign'
}

export async function loadTableDesign(q: SqlClient, schema: string, table: string): Promise<LoadedTableDesign | null> {
  const rel = await q.query<{ oid: number; relkind: string; comment: string | null; est: string; ispartition: boolean }>(
    `SELECT c.oid::int AS oid, c.relkind::text AS relkind, obj_description(c.oid, 'pg_class') AS comment,
            -- never analyzed (reltuples -1): -1 if it has pages, i.e. rows of unknown count
            CASE WHEN c.reltuples >= 0 THEN c.reltuples::bigint WHEN c.relpages > 0 THEN -1 ELSE 0 END::text AS est,
            c.relispartition AS ispartition
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2`,
    [schema, table]
  )
  const r = rel.rows[0]
  if (!r) return null
  const oid = r.oid

  const version = Number((await q.query<{ v: number }>(`SELECT current_setting('server_version_num')::int AS v`)).rows[0]?.v ?? 0)
  const identity = version >= 100000 ? 'a.attidentity::text' : `''::text`
  const generated = version >= 120000 ? `CASE WHEN a.attgenerated <> '' THEN pg_get_expr(d.adbin, d.adrelid) END` : 'NULL::text'
  const defaultExpr = version >= 120000 ? `CASE WHEN a.attgenerated = '' THEN pg_get_expr(d.adbin, d.adrelid) END` : 'pg_get_expr(d.adbin, d.adrelid)'

  const cols = await q.query<{
    attnum: number
    name: string
    type: string
    notnull: boolean
    def: string | null
    comment: string | null
    identity: string
    generated: string | null
    inherited: boolean
  }>(
    `SELECT a.attnum::int AS attnum, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
            a.attnotnull AS notnull, ${defaultExpr} AS def, col_description(a.attrelid, a.attnum) AS comment,
            ${identity} AS identity, ${generated} AS generated, a.attinhcount > 0 AS inherited
       FROM pg_attribute a
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum`,
    [oid]
  )

  // NOT NULL is a column property here (PostgreSQL 18 also lists it as contype 'n')
  const cons = await q.query<{
    name: string
    kind: DesignConstraint['kind']
    keys: number[] | null
    definition: string
    ref_schema: string | null
    ref_table: string | null
    ref_columns: string[] | null
    upd: FkAction
    del: FkAction
  }>(
    `SELECT con.conname AS name, con.contype::text AS kind, con.conkey::int[] AS keys,
            pg_get_constraintdef(con.oid) AS definition,
            rn.nspname AS ref_schema, rc.relname AS ref_table,
            ARRAY(SELECT ra.attname FROM unnest(con.confkey) WITH ORDINALITY k(n, o)
                    JOIN pg_attribute ra ON ra.attrelid = con.confrelid AND ra.attnum = k.n ORDER BY k.o)::text[] AS ref_columns,
            con.confupdtype::text AS upd, con.confdeltype::text AS del
       FROM pg_constraint con
       LEFT JOIN pg_class rc ON rc.oid = con.confrelid
       LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace
      WHERE con.conrelid = $1 AND con.contype IN ('p', 'u', 'c', 'f', 'x')
      ORDER BY CASE con.contype WHEN 'p' THEN 0 WHEN 'u' THEN 1 WHEN 'f' THEN 2 ELSE 3 END, con.conname`,
    [oid]
  )

  // indexes that back a constraint belong to the constraint
  const idx = await q.query<{
    name: string
    definition: string
    unique: boolean
    method: string
    keys: string
    nkey: number
    natts: number
    exprs: boolean
    options: string
    pred: string | null
    uses: number[]
  }>(
    `SELECT i.relname AS name, pg_get_indexdef(x.indexrelid) AS definition, x.indisunique AS unique,
            am.amname AS method, x.indkey::text AS keys, x.indnkeyatts::int AS nkey, x.indnatts::int AS natts,
            x.indexprs IS NOT NULL AS exprs, x.indoption::text AS options, pg_get_expr(x.indpred, x.indrelid) AS pred,
            -- every column it uses, expressions and WHERE included: dropping any of them drops the index
            ARRAY(SELECT DISTINCT d.refobjsubid::int FROM pg_depend d
                   WHERE d.classid = 'pg_class'::regclass AND d.objid = x.indexrelid
                     AND d.refclassid = 'pg_class'::regclass AND d.refobjid = x.indrelid AND d.refobjsubid > 0) AS uses
       FROM pg_index x
       JOIN pg_class i ON i.oid = x.indexrelid
       JOIN pg_am am ON am.oid = i.relam
      WHERE x.indrelid = $1
        AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = x.indexrelid AND c.conrelid = x.indrelid AND c.contype IN ('p', 'u', 'x'))
      ORDER BY i.relname`,
    [oid]
  )

  const design: TableDesign = {
    schema,
    originalName: table,
    name: table,
    comment: r.comment ?? '',
    estimatedRows: Number(r.est) || 0,
    columns: cols.rows.map((c) => ({
      key: 'a' + c.attnum,
      name: c.name,
      type: c.type,
      nullable: !c.notnull,
      defaultExpr: c.def ?? '',
      comment: c.comment ?? '',
      identity: (c.identity === 'a' || c.identity === 'd' ? c.identity : '') as '' | 'a' | 'd',
      generatedExpr: c.generated ?? '',
      inherited: c.inherited,
      dropped: false,
      using: ''
    })),
    constraints: cons.rows.map((c) => ({
      key: 'c:' + c.name,
      originalName: c.name,
      name: c.name,
      kind: c.kind,
      columns: (c.keys ?? []).map((n) => 'a' + n),
      check: '',
      refSchema: c.ref_schema ?? '',
      refTable: c.ref_table ?? '',
      refColumns: c.ref_columns ?? [],
      onUpdate: c.upd ?? 'a',
      onDelete: c.del ?? 'a',
      notValid: false,
      definition: c.definition,
      dropped: false
    })),
    indexes: idx.rows.map((i): DesignIndex => {
      const keys = i.keys.split(' ').filter(Boolean).map(Number)
      const plain = !i.exprs && !keys.includes(0) && i.natts === i.nkey && /^[0 ]*$/.test(i.options)
      return {
        key: 'i:' + i.name,
        originalName: i.name,
        name: i.name,
        columns: [...new Set([...keys.filter((n) => n > 0), ...(i.uses ?? [])])].map((n) => 'a' + n),
        unique: i.unique,
        method: i.method,
        where: i.pred ?? '',
        concurrently: false,
        definition: i.definition,
        expression: !plain,
        dropped: false
      }
    })
  }

  const relkind = RELKINDS[r.relkind] ?? 'table'
  const reason =
    relkind === 'view' || relkind === 'matview'
      ? `This is a ${relkind === 'view' ? 'view' : 'materialized view'}; edit its query instead.`
      : relkind === 'foreign'
        ? 'Foreign tables cannot be edited here.'
        : r.ispartition
          ? 'This is a partition: change the partitioned table instead.'
          : undefined
  return { design, relkind, editable: !reason, reason }
}
