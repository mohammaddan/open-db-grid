// Schema diff, PostgreSQL side: read a whole schema from the catalogs.
//
// The caller runs this inside a transaction it will roll back. search_path is
// set to the schema itself, so PostgreSQL prints the schema's own objects
// unqualified. Three functions qualify the object they describe regardless
// (pg_get_indexdef, pg_get_functiondef, non-pretty pg_get_triggerdef); each
// does so in one fixed place, taken out below.

import { quoteIdent } from '@shared/sql/filters'
import {
  functionKey,
  triggerKey,
  viewKey,
  type ObjectKey,
  type SchemaSnapshot,
  type SnapshotDep,
  type SnapshotFunction,
  type SnapshotTable,
  type SnapshotTrigger,
  type SnapshotView
} from '@shared/diff/snapshot'
import { DatabaseError } from './errors'
import type { SqlClient } from './metadata'
import { loadServerVersion, loadTableParts } from './postgresDesign'

const IDENT = '(?:"(?:[^"]|"")+"|[^\\s."(]+)'
const INDEX_HEAD = new RegExp(`^CREATE (UNIQUE )?INDEX ${IDENT} ON (?:ONLY )?${IDENT}(?:\\.${IDENT})?`)
const FUNCTION_HEAD = new RegExp(`^CREATE OR REPLACE (FUNCTION|PROCEDURE) ${IDENT}\\.`)

export async function loadSchemaSnapshot(q: SqlClient, schema: string): Promise<SchemaSnapshot> {
  const version = await loadServerVersion(q)
  if (version < 100000) throw new DatabaseError({ message: 'Comparing schemas needs PostgreSQL 10 or later.' })
  const ns = await q.query<{ oid: string; db: string }>(
    `SELECT oid::text AS oid, current_database() AS db FROM pg_namespace WHERE nspname = $1`,
    [schema]
  )
  if (!ns.rows[0]) throw new DatabaseError({ message: `Schema "${schema}" was not found.` })
  const nsOid = ns.rows[0].oid
  await q.query(`SET LOCAL search_path TO ${quoteIdent(schema)}`)

  // objects that belong to an extension come and go with it
  const notExt = (cls: string, oid: string): string =>
    `NOT EXISTS (SELECT 1 FROM pg_depend e WHERE e.classid = '${cls}'::regclass AND e.objid = ${oid} AND e.deptype = 'e')`

  const rels = await q.query<{
    oid: string
    name: string
    kind: string
    est: string
    comment: string | null
    part: string | null
    inherits: boolean
    ispartition: boolean
    options: string | null
    body: string | null
    grants: boolean
  }>(
    `SELECT c.oid::text AS oid, c.relname AS name, c.relkind::text AS kind,
            CASE WHEN c.reltuples >= 0 THEN c.reltuples::bigint WHEN c.relpages > 0 THEN -1 ELSE 0 END::text AS est,
            obj_description(c.oid, 'pg_class') AS comment,
            CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END AS part,
            EXISTS (SELECT 1 FROM pg_inherits h WHERE h.inhrelid = c.oid) AS inherits,
            c.relispartition AS ispartition,
            array_to_string(c.reloptions, ', ') AS options,
            CASE WHEN c.relkind IN ('v', 'm') THEN pg_get_viewdef(c.oid) END AS body,
            c.relacl IS NOT NULL AS grants
       FROM pg_class c
      WHERE c.relnamespace = $1::oid AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') AND ${notExt('pg_class', 'c.oid')}
      ORDER BY c.relname`,
    [nsOid]
  )
  const isTable = (r: { kind: string; inherits: boolean }): boolean => (r.kind === 'r' || r.kind === 'p') && !r.inherits
  const isView = (r: { kind: string }): boolean => r.kind === 'v' || r.kind === 'm'
  const tableRows = rels.rows.filter(isTable)
  const viewRows = rels.rows.filter(isView)
  const relOids = [...tableRows, ...viewRows].map((r) => r.oid)
  const parts = await loadTableParts(q, version, relOids)

  const unqualifiedIndex = (relation: string, name: string, definition: string): string =>
    definition.replace(INDEX_HEAD, (_m, unique: string | undefined) => `CREATE ${unique ?? ''}INDEX ${quoteIdent(name)} ON ${quoteIdent(relation)}`)

  const triggersByRel = new Map<string, SnapshotTrigger[]>()
  // for a partitioned table the trigger lives on the parent; copies on partitions are not read
  const trg = await q.query<{ oid: string; rel: string; name: string; definition: string; enabled: SnapshotTrigger['enabled'] }>(
    `SELECT t.oid::text AS oid, t.tgrelid::text AS rel, t.tgname AS name, pg_get_triggerdef(t.oid, true) AS definition, t.tgenabled::text AS enabled
       FROM pg_trigger t WHERE t.tgrelid = ANY($1::oid[]) AND NOT t.tgisinternal ORDER BY t.tgname`,
    [relOids]
  )
  for (const t of trg.rows) {
    const list = triggersByRel.get(t.rel) ?? []
    list.push({ name: t.name, definition: t.definition, enabled: t.enabled })
    triggersByRel.set(t.rel, list)
  }

  const tables: SnapshotTable[] = tableRows.map((r) => {
    const p = parts.get(r.oid)!
    return {
      design: {
        schema,
        originalName: r.name,
        name: r.name,
        comment: r.comment ?? '',
        estimatedRows: Number(r.est) || 0,
        columns: p.columns,
        constraints: p.constraints,
        indexes: p.indexes.map((i) => ({ ...i, definition: unqualifiedIndex(r.name, i.name, i.definition) }))
      },
      partitionBy: r.part ?? '',
      triggers: triggersByRel.get(r.oid) ?? []
    }
  })
  const views: SnapshotView[] = viewRows.map((r) => {
    const p = parts.get(r.oid)!
    return {
      name: r.name,
      materialized: r.kind === 'm',
      options: r.options ?? '',
      body: (r.body ?? '').trim().replace(/;$/, ''),
      columns: p.columns.map((c) => ({ name: c.name, type: c.type })),
      comment: r.comment ?? '',
      indexes: p.indexes.map((i) => ({ name: i.name, definition: unqualifiedIndex(r.name, i.name, i.definition) })),
      triggers: triggersByRel.get(r.oid) ?? [],
      hasGrants: r.grants
    }
  })

  // identity columns own an internal sequence (deptype 'i'): part of the column
  const seqs = await q.query<{
    oid: string
    name: string
    type: string
    start: string
    increment: string
    min: string
    max: string
    cache: string
    cycle: boolean
    comment: string | null
    owner_table: string | null
    owner_column: string | null
  }>(
    `SELECT c.oid::text AS oid, c.relname AS name, format_type(s.seqtypid, NULL) AS type, s.seqstart::text AS start,
            s.seqincrement::text AS increment, s.seqmin::text AS min, s.seqmax::text AS max, s.seqcache::text AS cache,
            s.seqcycle AS cycle, obj_description(c.oid, 'pg_class') AS comment, ot.relname AS owner_table, oa.attname AS owner_column
       FROM pg_class c JOIN pg_sequence s ON s.seqrelid = c.oid
       LEFT JOIN pg_depend o ON o.classid = 'pg_class'::regclass AND o.objid = c.oid AND o.refclassid = 'pg_class'::regclass
                            AND o.refobjsubid > 0 AND o.deptype IN ('a', 'i')
       LEFT JOIN pg_class ot ON ot.oid = o.refobjid AND ot.relnamespace = c.relnamespace
       LEFT JOIN pg_attribute oa ON oa.attrelid = o.refobjid AND oa.attnum = o.refobjsubid
      WHERE c.relnamespace = $1::oid AND o.deptype IS DISTINCT FROM 'i' AND ${notExt('pg_class', 'c.oid')}
      ORDER BY c.relname`,
    [nsOid]
  )

  const enums = await q.query<{ oid: string; name: string; labels: string[]; comment: string | null }>(
    `SELECT t.oid::text AS oid, t.typname AS name, obj_description(t.oid, 'pg_type') AS comment,
            ARRAY(SELECT e.enumlabel FROM pg_enum e WHERE e.enumtypid = t.oid ORDER BY e.enumsortorder)::text[] AS labels
       FROM pg_type t WHERE t.typnamespace = $1::oid AND t.typtype = 'e' AND ${notExt('pg_type', 't.oid')}
      ORDER BY t.typname`,
    [nsOid]
  )

  const plain = version >= 110000 ? `p.prokind <> 'a'` : 'NOT p.proisagg'
  const fns = await q.query<{
    oid: string
    name: string
    args: string
    procedure: boolean
    result: string | null
    params: string
    defaults: number
    definition: string
    comment: string | null
    grants: boolean
  }>(
    `SELECT p.oid::text AS oid, p.proname AS name, pg_get_function_identity_arguments(p.oid) AS args,
            ${version >= 110000 ? `p.prokind = 'p'` : 'false'} AS procedure, pg_get_function_result(p.oid) AS result,
            concat_ws('|', array_to_string(p.proargnames, ',', ''), array_to_string(p.proargmodes, ',', '')) AS params,
            p.pronargdefaults::int AS defaults, pg_get_functiondef(p.oid) AS definition,
            obj_description(p.oid, 'pg_proc') AS comment, p.proacl IS NOT NULL AS grants
       FROM pg_proc p WHERE p.pronamespace = $1::oid AND ${plain} AND ${notExt('pg_proc', 'p.oid')}
      ORDER BY p.proname, args`,
    [nsOid]
  )
  const functions: SnapshotFunction[] = fns.rows.map((f) => ({
    name: f.name,
    args: f.args,
    procedure: f.procedure,
    result: f.result ?? '',
    params: f.params,
    defaults: f.defaults,
    definition: f.definition.replace(FUNCTION_HEAD, (_m, kind: string) => `CREATE OR REPLACE ${kind} `).trimEnd(),
    comment: f.comment ?? '',
    hasGrants: f.grants
  }))

  // what uses what, from pg_depend. An object's parts (its indexes, defaults,
  // constraints, a view's rule, a type's array type) count as the object.
  const keys = new Map<string, ObjectKey>()
  for (const t of tableRows) keys.set('c' + t.oid, 'table:' + t.name)
  for (const v of viewRows) keys.set('c' + v.oid, viewKey({ name: v.name, materialized: v.kind === 'm' }))
  for (const s of seqs.rows) keys.set('c' + s.oid, 'sequence:' + s.name)
  for (const e of enums.rows) keys.set('t' + e.oid, 'type:' + e.name)
  for (const f of fns.rows) keys.set('p' + f.oid, functionKey(f))
  const relName = new Map([...tableRows, ...viewRows].map((r) => [r.oid, r.name]))
  for (const t of trg.rows) keys.set('g' + t.oid, triggerKey(relName.get(t.rel) ?? '', t.name))

  const deps = await q.query<{ f: string; t: string; col: string | null }>(
    `WITH rel AS (SELECT oid FROM pg_class WHERE relnamespace = $1::oid AND relkind IN ('r', 'p', 'v', 'm', 'S')),
     node(cls, obj, owner) AS (
       SELECT 'pg_class'::regclass, oid, 'c' || oid FROM rel
       UNION ALL SELECT 'pg_class'::regclass, x.indexrelid, 'c' || x.indrelid FROM pg_index x JOIN rel ON rel.oid = x.indrelid
       UNION ALL SELECT 'pg_rewrite'::regclass, r.oid, 'c' || r.ev_class FROM pg_rewrite r JOIN rel ON rel.oid = r.ev_class
       UNION ALL SELECT 'pg_attrdef'::regclass, d.oid, 'c' || d.adrelid FROM pg_attrdef d JOIN rel ON rel.oid = d.adrelid
       UNION ALL SELECT 'pg_constraint'::regclass, k.oid, 'c' || k.conrelid FROM pg_constraint k JOIN rel ON rel.oid = k.conrelid
                  WHERE k.contype <> 'f'
       UNION ALL SELECT 'pg_trigger'::regclass, g.oid, 'g' || g.oid FROM pg_trigger g JOIN rel ON rel.oid = g.tgrelid WHERE NOT g.tgisinternal
       UNION ALL SELECT 'pg_proc'::regclass, oid, 'p' || oid FROM pg_proc WHERE pronamespace = $1::oid
       UNION ALL SELECT 'pg_type'::regclass, oid, CASE WHEN typrelid <> 0 THEN 'c' || typrelid ELSE 't' || oid END
                  FROM pg_type WHERE typnamespace = $1::oid AND typelem = 0
       UNION ALL SELECT 'pg_type'::regclass, a.oid, CASE WHEN e.typrelid <> 0 THEN 'c' || e.typrelid ELSE 't' || e.oid END
                  FROM pg_type a JOIN pg_type e ON e.typarray = a.oid WHERE a.typnamespace = $1::oid
     )
     SELECT DISTINCT a.owner AS f, b.owner AS t,
            CASE WHEN d.refclassid = 'pg_class'::regclass AND d.refobjsubid > 0
                 THEN (SELECT attname FROM pg_attribute WHERE attrelid = d.refobjid AND attnum = d.refobjsubid) END AS col
       FROM pg_depend d
       JOIN node a ON a.cls = d.classid AND a.obj = d.objid
       JOIN node b ON b.cls = d.refclassid AND b.obj = d.refobjid
      WHERE a.owner <> b.owner AND d.deptype IN ('n', 'a')`,
    [nsOid]
  )
  const depList: SnapshotDep[] = []
  for (const d of deps.rows) {
    const from = keys.get(d.f)
    const to = keys.get(d.t)
    // a serial sequence "depends" on its table: ownership, not use
    if (!from || !to || from.startsWith('sequence:')) continue
    depList.push(d.col ? { from, to, column: d.col } : { from, to })
  }

  const ext = await q.query<{ name: string; here: boolean }>(
    `SELECT x.extname AS name, x.extnamespace = $1::oid AS here FROM pg_extension x WHERE x.extname <> 'plpgsql' ORDER BY x.extname`,
    [nsOid]
  )
  const other = await q.query<{ kind: string; n: number }>(
    `SELECT kind, count(*)::int AS n FROM (
       SELECT CASE t.typtype WHEN 'd' THEN 'domain' WHEN 'r' THEN 'range type' ELSE 'composite type' END AS kind
         FROM pg_type t LEFT JOIN pg_class c ON c.oid = t.typrelid
        WHERE t.typnamespace = $1::oid AND (t.typtype IN ('d', 'r') OR (t.typtype = 'c' AND c.relkind = 'c')) AND ${notExt('pg_type', 't.oid')}
       UNION ALL SELECT 'aggregate' FROM pg_proc p WHERE p.pronamespace = $1::oid AND NOT (${plain}) AND ${notExt('pg_proc', 'p.oid')}
       UNION ALL SELECT 'row security policy' FROM pg_policy y JOIN pg_class c ON c.oid = y.polrelid WHERE c.relnamespace = $1::oid
     ) o GROUP BY kind ORDER BY kind`,
    [nsOid]
  )
  const count = (n: number, one: string, many = one + 's'): string[] => (n ? [`${n} ${n === 1 ? one : many}`] : [])

  return {
    database: ns.rows[0].db,
    schema,
    version,
    tables,
    views,
    sequences: seqs.rows.map((s) => ({
      name: s.name,
      type: s.type,
      start: s.start,
      increment: s.increment,
      min: s.min,
      max: s.max,
      cache: s.cache,
      cycle: s.cycle,
      ownedBy: s.owner_table && s.owner_column ? { table: s.owner_table, column: s.owner_column } : null,
      comment: s.comment ?? ''
    })),
    enums: enums.rows.map((e) => ({ name: e.name, labels: e.labels, comment: e.comment ?? '' })),
    functions,
    deps: depList,
    extensions: ext.rows.map((e) => e.name),
    schemaExtensions: ext.rows.filter((e) => e.here).map((e) => e.name),
    notCompared: [
      ...count(rels.rows.filter((r) => r.kind !== 'f' && r.ispartition).length, 'partition'),
      ...count(rels.rows.filter((r) => (r.kind === 'r' || r.kind === 'p') && r.inherits && !r.ispartition).length, 'inheriting table'),
      ...count(rels.rows.filter((r) => r.kind === 'f').length, 'foreign table'),
      ...other.rows.flatMap((o) => count(o.n, o.kind, o.kind.endsWith('y') ? o.kind.slice(0, -1) + 'ies' : o.kind + 's'))
    ]
  }
}
