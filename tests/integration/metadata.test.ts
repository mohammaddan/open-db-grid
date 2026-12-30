// Integration: lazy metadata explorer against real PostgreSQL catalogs.

import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { pgAvailable, seedDatabase, connectSession, PG } from './helpers'
import type { DriverSession } from '@main/database/DatabaseDriver'

const hasPg = await pgAvailable()
let session: DriverSession

beforeAll(async () => {
  if (!hasPg) return
  await seedDatabase()
  session = await connectSession()
})

afterAll(async () => {
  await session?.dispose()
})

describe.skipIf(!hasPg)('Explorer tree', () => {
  it('lists root sections', async () => {
    const roots = await session.explore({ kind: 'roots' })
    expect(roots.map((r) => r.kind)).toEqual(['databases', 'schemas', 'extensions'])
  })

  it('lists databases including the test database', async () => {
    const dbs = await session.explore({ kind: 'databases' })
    expect(dbs.map((d) => d.name)).toContain(PG.database)
  })

  it('lists user schemas including public', async () => {
    const schemas = await session.explore({ kind: 'schemas' })
    const names = schemas.map((s) => s.name)
    expect(names).toContain('public')
    expect(names).not.toContain('pg_catalog')
  })

  it('lists tables, views and materialized views per schema', async () => {
    const tables = (await session.explore({ kind: 'schema-tables', schema: 'public' })).map((n) => n.name)
    expect(tables).toContain('users')
    expect(tables).toContain('order_items')
    expect(tables).toContain('no_pk_table')

    const views = (await session.explore({ kind: 'schema-views', schema: 'public' })).map((n) => n.name)
    expect(views).toContain('v_users')

    const matviews = (await session.explore({ kind: 'schema-matviews', schema: 'public' })).map((n) => n.name)
    expect(matviews).toContain('mv_user_stats')
  })

  it('lists columns with types and pk flags', async () => {
    const cols = await session.tableColumns('public', 'users')
    const byName = Object.fromEntries(cols.map((c) => [c.name, c]))
    expect(byName.id.isPk).toBe(true)
    expect(byName.id.dataType).toBe('integer')
    expect(byName.email.nullable).toBe(true)
    expect(byName.created_at.dataType).toMatch(/timestamp/)
  })

  it('lists indexes including the primary key index', async () => {
    const nodes = await session.explore({ kind: 'table-indexes', schema: 'public', table: 'users' })
    expect(nodes.map((n) => n.name)).toContain('users_pkey')
  })

  it('lists foreign keys on order_items', async () => {
    const nodes = await session.explore({ kind: 'table-fks', schema: 'public', table: 'order_items' })
    expect(nodes.length).toBe(1)
    expect(nodes[0].comment).toMatch(/REFERENCES/i)
  })

  it('lists sequences, functions and extensions', async () => {
    const seqs = (await session.explore({ kind: 'schema-sequences', schema: 'public' })).map((n) => n.name)
    expect(seqs).toContain('seq_test')

    const fns = (await session.explore({ kind: 'schema-functions', schema: 'public' })).map((n) => n.name)
    expect(fns.some((n) => n.startsWith('add_one('))).toBe(true)

    const exts = (await session.explore({ kind: 'schema-extensions', schema: '' })).map((n) => n.name)
    expect(exts).toContain('plpgsql')
  })

  it('refreshes metadata when forced', async () => {
    const first = await session.explore({ kind: 'schemas' }, false)
    const second = await session.explore({ kind: 'schemas' }, true)
    expect(second.map((s) => s.name)).toEqual(first.map((s) => s.name))
  })

  it('lists table sections when expanding a table node', async () => {
    const sections = await session.explore({ kind: 'table-sections', schema: 'public', table: 'users' })
    const kinds = sections.map((s) => s.kind)
    expect(kinds).toContain('columns')
    expect(kinds).toContain('indexes')
    expect(kinds).toContain('foreign-keys')
    expect(kinds).toContain('constraints')
    expect(kinds).toContain('triggers')
  })

  it('fetches full table structure with columns, indexes, constraints, and DDL', async () => {
    const structure = await session.tableStructure('public', 'users')
    expect(structure.schema).toBe('public')
    expect(structure.table).toBe('users')
    expect(structure.columns.length).toBeGreaterThanOrEqual(3)
    const idCol = structure.columns.find((c) => c.name === 'id')
    expect(idCol?.isPk).toBe(true)

    expect(structure.indexes.length).toBeGreaterThanOrEqual(1)
    const pkIdx = structure.indexes.find((i) => i.isPrimary)
    expect(pkIdx).toBeDefined()
    expect(pkIdx?.name).toBe('users_pkey')

    expect(structure.ddl).toContain('CREATE TABLE')
    expect(structure.ddl).toContain('users')
  })

  it('searches tables and views matching pattern', async () => {
    const matches = await session.searchTables('user')
    const names = matches.map((m) => m.name)
    expect(names).toContain('users')
    expect(names).toContain('mv_user_stats')
    expect(names).toContain('v_users')
  })
})

describe.skipIf(!hasPg)('columns for the suggestion menu', () => {
  const names = async (schema: string | undefined, table: string): Promise<string[]> =>
    (await session.columnsInQuery(schema, table)).map((c) => c.name)

  it('finds a table with or without its schema, in any case', async () => {
    const users = await names('public', 'users')
    expect(users.slice(0, 3)).toEqual(['id', 'name', 'email'])
    expect(await names(undefined, 'users')).toEqual(users)
    expect(await names(undefined, 'USERS')).toEqual(users)
    expect(await names('Public', 'Users')).toEqual(users)
    expect(await names(undefined, 'v_users')).toEqual(['id', 'name', 'email'])
    expect(await names(undefined, 'mv_user_stats')).toEqual(['total'])
  })

  it('finds tables by letters in their order when asked, closer names first', async () => {
    const find = async (text: string, loose?: boolean): Promise<string[]> => (await session.searchTables(text, loose)).map((t) => t.name)
    expect(await find('ordite', true)).toContain('order_items')
    expect(await find('ORDITE', true)).toContain('order_items')
    expect(await find('ordite')).toEqual([])
    expect(await find('itemsorder', true)).not.toContain('order_items')
    expect((await find('users', true))[0]).toBe('users')
    // _ and % are letters of the name, not wildcards
    expect(await find('order%', true)).toEqual([])
    expect(await find('order_', true)).toContain('order_items')
  })

  it('has nothing for unknown names, and leaves an open transaction usable', async () => {
    await session.begin()
    try {
      await session.execute('CREATE TABLE "Only Here" (a int)')
      expect(await names(undefined, 'Only Here')).toEqual(['a'])
      expect(await names(undefined, 'nowhere')).toEqual([])
      expect(await names('nowhere', 'users')).toEqual([])
      // the menu asks this too: a name before a dot may be a schema
      for (const kind of ['schema-tables', 'schema-views', 'schema-matviews'] as const) {
        expect(await session.explore({ kind, schema: 'nowhere' }, true)).toEqual([])
      }
      expect((await session.searchTables("it's %_")).length).toBe(0)
      expect((await session.txnStatus()).state).toBe('open')
      expect((await session.execute('SELECT 1 AS one')).page!.rows[0].one).toBe(1)
    } finally {
      await session.rollback()
    }
  })
})
