// Schema diff: everything the diff compares, as read from one schema.
//
// All SQL text in a snapshot is written as seen from inside the schema (its
// own objects are unqualified, everything else is qualified), so snapshots of
// schemas with different names compare as plain text and the migration only
// has to set search_path to the target schema.

import type { TableDesign } from '../design/tableDesign'
import type { MysqlSnapshot } from './mysqlDiff'
import type { SqliteSnapshot } from './sqliteDiff'

export interface SnapshotTrigger {
  name: string
  definition: string
  /** pg_trigger.tgenabled: O enabled, D disabled, R replica only, A always */
  enabled: 'O' | 'D' | 'R' | 'A'
}

export interface SnapshotTable {
  /** the designer's model; index definitions are unqualified */
  design: TableDesign
  /** 'RANGE (created_at)'; '' when not partitioned */
  partitionBy: string
  triggers: SnapshotTrigger[]
}

export interface SnapshotIndex {
  name: string
  definition: string
}

export interface SnapshotView {
  name: string
  materialized: boolean
  /** 'security_invoker=true'; '' for none */
  options: string
  /** the query, without a final semicolon */
  body: string
  columns: Array<{ name: string; type: string }>
  comment: string
  indexes: SnapshotIndex[]
  triggers: SnapshotTrigger[]
  /** somebody was granted privileges: dropping it loses them */
  hasGrants: boolean
}

export interface SnapshotSequence {
  name: string
  type: string
  start: string
  increment: string
  min: string
  max: string
  cache: string
  cycle: boolean
  /** the serial column it belongs to */
  ownedBy: { table: string; column: string } | null
  comment: string
}

export interface SnapshotEnum {
  name: string
  labels: string[]
  comment: string
}

export interface SnapshotFunction {
  name: string
  /** pg_get_function_identity_arguments: what tells overloads apart */
  args: string
  procedure: boolean
  result: string
  /** parameter names and modes; changing them needs a drop */
  params: string
  defaults: number
  /** CREATE OR REPLACE …, unqualified */
  definition: string
  comment: string
  hasGrants: boolean
}

/** 'table:orders', 'view:v', 'matview:m', 'sequence:s', 'type:mood', 'function:f(integer)', 'trigger:orders/audit' */
export type ObjectKey = string

export const functionKey = (f: { name: string; args: string }): ObjectKey => `function:${f.name}(${f.args})`
export const viewKey = (v: { name: string; materialized: boolean }): ObjectKey => `${v.materialized ? 'matview' : 'view'}:${v.name}`
export const triggerKey = (relation: string, name: string): ObjectKey => `trigger:${relation}/${name}`

/** `from` uses `to` (and of a table, this column) */
export interface SnapshotDep {
  from: ObjectKey
  to: ObjectKey
  column?: string
}

export interface SchemaSnapshot {
  database: string
  schema: string
  /** server_version_num */
  version: number
  tables: SnapshotTable[]
  views: SnapshotView[]
  sequences: SnapshotSequence[]
  enums: SnapshotEnum[]
  functions: SnapshotFunction[]
  deps: SnapshotDep[]
  /** installed in the database */
  extensions: string[]
  /** extensions with objects in this schema */
  schemaExtensions: string[]
  /** what the schema has that the diff does not look at: '2 domains' */
  notCompared: string[]
  /** a MySQL database: everything is in here, and the PostgreSQL lists are empty */
  mysql?: MysqlSnapshot
  /** a SQLite file: the same */
  sqlite?: SqliteSnapshot
}
