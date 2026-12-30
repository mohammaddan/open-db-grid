// ExplorerService: lazy, async metadata tree backed by the driver's catalog
// queries. The renderer never emits SQL; it requests children by typed source.

import type { FilterCondition } from '@shared/sql/filters'
import type {
  ExplorerChildrenRequest,
  ExplorerNode,
  BrowseTarget,
  SafeEditPlan,
  TableStructureInfo,
  TableSearchResult,
  TableColumnMeta
} from '@shared/models/explorer'
import type { ExecuteResult, RelationForeignKey } from '@shared/models/result'
import type { ExploreSource, BrowseOptions } from '@shared/models/explorer'
import { ConnectionService } from './ConnectionService'
import type { SchemaSnapshot } from '@shared/diff/snapshot'
import type { ApplyDesignRequest, ApplyDesignResult, LoadedTableDesign } from '@shared/design/tableDesign'

export class ExplorerService {
  constructor(private readonly connections: ConnectionService) {}

  async children(req: ExplorerChildrenRequest): Promise<ExplorerNode[]> {
    // opens the connection on demand — expanding a node must never require a
    // separate "connect" step (errors from a failed connect surface as-is)
    const session = await this.connections.ensureSession(req.connectionId)
    const source = req.parentKey === null ? ({ kind: 'roots' } as ExploreSource) : parseKey(req.parentKey)
    return session.explore(source, req.forceRefresh ?? false)
  }

  async plan(connectionId: string, sql: string, resultColumnNames: string[]): Promise<SafeEditPlan> {
    const session = await this.connections.ensureSession(connectionId)
    return session.planForSelect(sql, resultColumnNames)
  }

  async browse(
    connectionId: string,
    target: BrowseTarget,
    pageSize?: number,
    pageNumber?: number,
    filters?: FilterCondition[],
    options?: BrowseOptions
  ): Promise<ExecuteResult> {
    const session = await this.connections.ensureSession(connectionId)
    return session.browse(target, pageSize, pageNumber, filters, options)
  }

  async structure(connectionId: string, target: BrowseTarget): Promise<TableStructureInfo> {
    const session = await this.connections.ensureSession(connectionId)
    return session.tableStructure(target.schema, target.table)
  }

  async design(connectionId: string, target: BrowseTarget): Promise<LoadedTableDesign | null> {
    const session = await this.connections.ensureSession(connectionId)
    return session.tableDesign(target.schema, target.table)
  }

  private applying = new Map<string, string>()

  async applyDesign(req: ApplyDesignRequest): Promise<ApplyDesignResult> {
    const session = await this.connections.ensureSession(req.connectionId)
    this.applying.set(req.applyId, req.connectionId)
    try {
      return await session.applyTableDesign(req)
    } finally {
      this.applying.delete(req.applyId)
    }
  }

  async cancelDesign(applyId: string): Promise<void> {
    const connectionId = this.applying.get(applyId)
    if (!connectionId || !this.connections.isOpen(connectionId)) return
    await this.connections.getSession(connectionId).cancelTableDesign(applyId)
  }

  async schemaSnapshot(connectionId: string, schema: string): Promise<SchemaSnapshot> {
    const session = await this.connections.ensureSession(connectionId)
    return session.schemaSnapshot(schema)
  }

  async foreignKeys(connectionId: string, tableOids: number[]): Promise<RelationForeignKey[]> {
    const session = await this.connections.ensureSession(connectionId)
    return session.foreignKeysForTables(Array.isArray(tableOids) ? tableOids.map(Number) : [])
  }

  async columns(connectionId: string, target: { schema?: string; table: string }): Promise<TableColumnMeta[]> {
    const session = await this.connections.ensureSession(connectionId)
    return session.columnsInQuery(target.schema, target.table)
  }

  async searchTables(connectionId: string, query: string, loose = false): Promise<TableSearchResult[]> {
    const session = await this.connections.ensureSession(connectionId)
    return session.searchTables(query, loose)
  }
}

/** Converts an ExplorerNode.key into a typed explore source. */
export function parseKey(key: string): ExploreSource {
  const [prefix, ...rest] = key.split(':')
  switch (prefix) {
    case 'databases':
      return { kind: 'databases' }
    case 'schemas':
      return { kind: 'schemas' }
    case 'extensions':
      return { kind: 'schema-extensions', schema: '' }
    case 'schema':
      return { kind: 'schema-sections', schema: rest[0] }
    case 'table':
      return { kind: 'table-sections', schema: rest[0], table: rest[1] }
    case 'view':
      return { kind: 'view-columns', schema: rest[0], table: rest[1] }
    case 'matview':
      return { kind: 'matview-columns', schema: rest[0], table: rest[1] }
    case 'tables':
      return { kind: 'schema-tables', schema: rest.join(':') }
    case 'views':
      return { kind: 'schema-views', schema: rest.join(':') }
    case 'matviews':
      return { kind: 'schema-matviews', schema: rest.join(':') }
    case 'functions':
      return { kind: 'schema-functions', schema: rest[0] }
    case 'procedures':
      return { kind: 'schema-procedures', schema: rest[0] }
    case 'sequences':
      return { kind: 'schema-sequences', schema: rest[0] }
    case 'types':
      return { kind: 'schema-types', schema: rest[0] }
    case 'table-columns':
      return { kind: 'table-columns', schema: rest[0], table: rest[1] }
    case 'view-columns':
      return { kind: 'view-columns', schema: rest[0], table: rest[1] }
    case 'matview-columns':
      return { kind: 'matview-columns', schema: rest[0], table: rest[1] }
    case 'table-indexes':
      return { kind: 'table-indexes', schema: rest[0], table: rest[1] }
    case 'table-fks':
      return { kind: 'table-fks', schema: rest[0], table: rest[1] }
    case 'table-constraints':
      return { kind: 'table-constraints', schema: rest[0], table: rest[1] }
    case 'table-triggers':
      return { kind: 'table-triggers', schema: rest[0], table: rest[1] }
    default:
      return { kind: 'roots' }
  }
}