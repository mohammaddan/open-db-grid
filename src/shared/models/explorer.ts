// Database explorer node model. The explorer is a lazy tree addressed by a
// stable node key; the main process resolves the key against PostgreSQL
// catalogs, so the renderer never issues metadata SQL itself.

import type { QueryErrorInfo } from './result'
import type { BrowseSort, PageBounds } from '../sql/keyset'

/** Result column descriptors come from the result model. */
export type { QueryColumn } from './result'

export type ExplorerNodeKind =
  | 'connection'
  | 'databases'
  | 'database'
  | 'schemas'
  | 'schema'
  | 'tables'
  | 'table'
  | 'views'
  | 'view'
  | 'matviews'
  | 'matview'
  | 'functions'
  | 'function'
  | 'procedures'
  | 'procedure'
  | 'sequences'
  | 'sequence'
  | 'types'
  | 'type'
  | 'extensions'
  | 'extension'
  | 'columns'
  | 'column'
  | 'indexes'
  | 'index'
  | 'foreign-keys'
  | 'foreign-key'
  | 'constraints'
  | 'constraint'
  | 'triggers'
  | 'trigger'
  | 'catalog-or-metadata'

export interface ExplorerNode {
  /** addressable key: `schema|table` etc. */
  key: string
  name: string
  kind: ExplorerNodeKind
  hasChildren: boolean
  /** pagination hint for large lists (tables/views/functions/…) */
  count?: number
  comment?: string
  meta?: Record<string, unknown>
}

export interface ExplorerChildrenRequest {
  connectionId: string
  parentKey: string | null
  forceRefresh?: boolean
}

export interface BrowseTarget {
  schema: string
  table: string
}

/** how a table tab asks for a page */
export interface BrowseOptions {
  /** server-side sort on one column (the key breaks ties) */
  sort?: BrowseSort | null
  /** where the pages this tab has seen start and end, for keyset paging */
  bounds?: PageBounds
  /** the last page: read the order backwards from the end */
  toEnd?: boolean
}

export interface TableIdentity {
  schema: string
  table: string
  kind: 'table' | 'view' | 'matview'
}

// ---------------------------------------------------------------------------
// Safe-edit planning
// ---------------------------------------------------------------------------

export interface EditPlanColumn {
  /** result column name */
  key: string
  /** underlying table column name (after alias resolution) */
  column: string
  dataType: string
  /** the result column is a real column of the source table */
  fromTable?: boolean
  /** existing rows: the cell may be updated (false for PK, generated and computed columns) */
  editable: boolean
  /** new rows: a value may be supplied (false for generated / GENERATED ALWAYS columns) */
  insertable?: boolean
  /** the table supplies a value when the column is left out (DEFAULT, serial, identity, generated) */
  hasDefault?: boolean
  nullable?: boolean
}

export interface SafeEditPlan {
  editable: boolean
  /** when not editable, a human explanation shown in the UI */
  reason?: string
  schema?: string
  table?: string
  /** primary-key columns; edits are keyed on their values */
  pkColumns: string[]
  columns: EditPlanColumn[]
  /** set when new rows cannot be inserted through this result (e.g. a
   *  required column is missing from it); deleting still works */
  insertBlockedReason?: string
}

export interface PendingEdit {
  rowKey: number
  /** result column key */
  column: string
  oldValue: unknown
  newValue: unknown
  /** PK column values captured from the row at edit time (for the WHERE clause) */
  pkValues: Array<{ column: string; value: unknown }>
}

/** A new row added in the grid. Keyed by result column; a key that is absent
 *  means DEFAULT, an explicit `null` means NULL. */
export interface PendingInsert {
  /** temporary negative row id, never collides with a real __rowId */
  rowKey: number
  values: Record<string, unknown>
}

/** An existing row marked for deletion, targeted by its full primary key. */
export interface PendingDelete {
  rowKey: number
  pkValues: Array<{ column: string; value: unknown }>
}

/** Everything pending on one result, saved in a single transaction. */
export interface RowChanges {
  updates: PendingEdit[]
  inserts: PendingInsert[]
  deletes: PendingDelete[]
}

export interface SaveEditsResult {
  updated: number
  inserted: number
  deleted: number
  /** rows skipped because the pk row no longer exists */
  skipped: number
  /** new rows as the server stored them (defaults, serials), keyed by result column */
  insertedRows: Array<{ rowKey: number; row: Record<string, unknown> }>
  /** parameterized SQL executed (for display/debug); excludes secret values */
  executedStatements: string[]
  /** set when the save failed; the whole batch was rolled back */
  firstError?: QueryErrorInfo
  /** the row whose statement failed */
  failedRowKey?: number
}

/**
 * Addressable explorer context. The renderer sends these; drivers translate
 * them into catalog queries so the UI never embeds engine-specific SQL.
 */
export type ExploreSource =
  | { kind: 'roots' }
  | { kind: 'databases' }
  | { kind: 'schemas' }
  | { kind: 'schema-sections'; schema: string }
  | { kind: 'table-sections'; schema: string; table: string }
  | { kind: 'schema-tables'; schema: string }
  | { kind: 'schema-views'; schema: string }
  | { kind: 'schema-matviews'; schema: string }
  | { kind: 'schema-functions'; schema: string }
  | { kind: 'schema-procedures'; schema: string }
  | { kind: 'schema-sequences'; schema: string }
  | { kind: 'schema-types'; schema: string }
  | { kind: 'schema-extensions'; schema: string }
  | { kind: 'table-columns'; schema: string; table: string }
  | { kind: 'table-indexes'; schema: string; table: string }
  | { kind: 'table-fks'; schema: string; table: string }
  | { kind: 'table-constraints'; schema: string; table: string }
  | { kind: 'table-triggers'; schema: string; table: string }
  | { kind: 'view-columns'; schema: string; table: string }
  | { kind: 'matview-columns'; schema: string; table: string }

export interface TableColumnMeta {
  name: string
  dataType: string
  nullable: boolean
  isPk: boolean
  position: number
  defaultValue?: string | null
  comment?: string | null
  /** pg_attribute.attidentity: 'a' (ALWAYS), 'd' (BY DEFAULT) or '' */
  identity?: string
  /** stored generated column (GENERATED ALWAYS AS (...) STORED) */
  generated?: boolean
}

export interface TableIndexInfo {
  name: string
  definition: string
  isPrimary: boolean
  isUnique: boolean
  columns?: string[]
}

export interface TableConstraintInfo {
  name: string
  type: string
  definition: string
}

export interface TableForeignKeyInfo {
  name: string
  definition: string
}

export interface TableTriggerInfo {
  name: string
  definition: string
  enabled: string
}

export interface TableStructureInfo {
  schema: string
  table: string
  kind: 'table' | 'view' | 'matview'
  columns: TableColumnMeta[]
  indexes: TableIndexInfo[]
  constraints: TableConstraintInfo[]
  foreignKeys: TableForeignKeyInfo[]
  triggers: TableTriggerInfo[]
  comment?: string | null
  ddl?: string
}

export interface TableSearchResult {
  schema: string
  name: string
  kind: 'table' | 'view' | 'matview'
  comment?: string | null
}