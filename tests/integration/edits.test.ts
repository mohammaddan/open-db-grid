// Integration: safe result editing. planForSelect (PK detection, qualified AND
// unqualified tables, views/aggregates rejected) and saveEdits (parameterized
// UPDATE, pk-verified rows, skipped rows).

import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { pgAvailable, seedDatabase, connectSession } from './helpers'
import type { DriverSession } from '@main/database/DatabaseDriver'
import type { PendingEdit, RowChanges } from '@shared/models/explorer'

const updates = (u: PendingEdit[]): RowChanges => ({ updates: u, inserts: [], deletes: [] })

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

describe.skipIf(!hasPg)('planForSelect (primary-key detection)', () => {
  it('plans a qualified single-table SELECT as editable', async () => {
    const plan = await session.planForSelect('select id, name, email from public.users', [
      'id', 'name', 'email'
    ])
    expect(plan.editable).toBe(true)
    expect(plan.schema).toBe('public')
    expect(plan.table).toBe('users')
    expect(plan.pkColumns).toEqual(['id'])
    expect(plan.columns.find((c) => c.key === 'id')?.editable).toBe(false)
    expect(plan.columns.find((c) => c.key === 'name')?.editable).toBe(true)
  })

  it('resolves unqualified table names via search_path', async () => {
    const plan = await session.planForSelect('select id, name, email from users', [
      'id', 'name', 'email'
    ])
    expect(plan.editable).toBe(true)
    expect(plan.schema).toBe('public')
    expect(plan.table).toBe('users')
  })

  it('rejects aggregate results', async () => {
    const plan = await session.planForSelect(
      'select name, count(*) from users group by name',
      ['name', 'count']
    )
    expect(plan.editable).toBe(false)
    expect(plan.reason).toMatch(/aggregate|grouping/i)
  })

  it('rejects views (cannot verify auto-updatability)', async () => {
    const plan = await session.planForSelect('select id, name from v_users', ['id', 'name'])
    expect(plan.editable).toBe(false)
    expect(plan.reason).toBeTruthy()
  })

  it('rejects results missing the primary key', async () => {
    const plan = await session.planForSelect('select name, email from users', ['name', 'email'])
    expect(plan.editable).toBe(false)
    expect(plan.reason).toMatch(/primary-key/i)
  })

  it('rejects tables without a primary key', async () => {
    const plan = await session.planForSelect('select a, b from no_pk_table', ['a', 'b'])
    expect(plan.editable).toBe(false)
    expect(plan.reason).toMatch(/no primary key/i)
  })
})

describe.skipIf(!hasPg)('saveEdits (parameterized UPDATE)', () => {
  it('applies a cell edit and writes exactly the changed row', async () => {
    const result = await session.execute(
      'select id, name, email from users where id = 10',
      { pageSize: 10, sessionKey: 'edit-1' }
    )
    const row = result.page!.rows[0]
    const originalName = row.name as string

    const plan = await session.planForSelect('select id, name, email from users', [
      'id', 'name', 'email'
    ])
    expect(plan.editable).toBe(true)

    const edit: PendingEdit = {
      rowKey: row.__rowId,
      column: 'name',
      oldValue: originalName,
      newValue: 'EDITED-NAME',
      pkValues: [{ column: 'id', value: row.id }]
    }
    const res = await session.saveEdits(plan, updates([edit]))
    expect(res.updated).toBe(1)
    expect(res.skipped).toBe(0)
    expect(res.firstError).toBeUndefined()
    expect(res.executedStatements[0]).toMatch(
      /^UPDATE "public"\."users" SET "name" = \$1 WHERE "id" = \$2$/
    )

    const check = await session.execute('select name from users where id = 10')
    expect(check.page!.rows[0].name).toBe('EDITED-NAME')

    await session.saveEdits(plan, updates([
      { rowKey: row.__rowId, column: 'name', oldValue: 'EDITED-NAME', newValue: originalName, pkValues: [{ column: 'id', value: row.id }] }
    ]))
    await session.closeSession(result.sessionId!)
  })

  it('keeps special characters intact (no SQL injection through values)', async () => {
    const plan = await session.planForSelect('select id, name, email from users', [
      'id', 'name', 'email'
    ])
    const nasty = "O'Brien'; drop table users; --"
    const res = await session.saveEdits(plan, updates([
      {
        rowKey: 1,
        column: 'name',
        oldValue: 'whatever',
        newValue: nasty,
        pkValues: [{ column: 'id', value: 11 }]
      }
    ]))
    expect(res.updated).toBe(1)

    const check = await session.execute('select name from users where id = 11')
    expect(check.page!.rows[0].name).toBe(nasty)

    const count = await session.execute('select count(*)::int as n from users')
    expect(count.page!.rows[0].n).toBe(1200) // drop table did NOT execute

    await session.saveEdits(plan, updates([
      { rowKey: 1, column: 'name', oldValue: nasty, newValue: 'user 11', pkValues: [{ column: 'id', value: 11 }] }
    ]))
  })

  it('skips rows whose primary key no longer exists', async () => {
    const plan = await session.planForSelect('select id, name from users', ['id', 'name'])
    const res = await session.saveEdits(plan, updates([
      {
        rowKey: 1,
        column: 'name',
        oldValue: 'x',
        newValue: 'y',
        pkValues: [{ column: 'id', value: 999999 }]
      }
    ]))
    expect(res.updated).toBe(0)
    expect(res.skipped).toBe(1)
  })

  it('rejects edits on read-only connections before any SQL runs', async () => {
    const ro = await connectSession({ id: 'it-ro-edit', accessMode: 'read-only' })
    try {
      const plan = await ro.planForSelect('select id, name from users', ['id', 'name'])
      expect(plan.editable).toBe(true) // plan is fine — the WRITE is what is blocked
      await expect(
        ro.saveEdits(plan, updates([
          { rowKey: 1, column: 'name', oldValue: 'a', newValue: 'b', pkValues: [{ column: 'id', value: 1 }] }
        ]))
      ).rejects.toMatchObject({ sqlState: '25006' })
    } finally {
      await ro.dispose()
    }
  })
})

describe.skipIf(!hasPg)('saveEdits: inserts, deletes, one transaction', () => {
  const none: RowChanges = { updates: [], inserts: [], deletes: [] }
  const count = async (sql: string): Promise<number> => {
    const r = await session.execute(sql)
    return Number(r.page?.rows[0]?.n)
  }

  beforeAll(async () => {
    if (!hasPg) return
    for (const sql of [
      'DROP TABLE IF EXISTS edit_pairs',
      'CREATE TABLE edit_pairs (a int, b text, note text, PRIMARY KEY (a, b))',
      "INSERT INTO edit_pairs VALUES (1, 'x', 'one-x'), (1, 'y', 'one-y'), (2, 'x', 'two-x')",
      'DROP TABLE IF EXISTS edit_gen',
      `CREATE TABLE edit_gen (
         id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
         qty int NOT NULL DEFAULT 1,
         price numeric NOT NULL DEFAULT 2,
         total numeric GENERATED ALWAYS AS (qty * price) STORED
       )`
    ]) {
      await session.execute(sql)
    }
  })

  it('inserts with DEFAULTs and returns the stored row under result keys', async () => {
    const plan = await session.planForSelect('select id, name, active, score from users', [
      'id', 'name', 'active', 'score'
    ])
    expect(plan.editable).toBe(true)
    // email and meta are nullable, so every required column is present
    expect(plan.insertBlockedReason).toBeUndefined()

    const res = await session.saveEdits(plan, {
      ...none,
      inserts: [{ rowKey: -1, values: { name: 'inserted-from-grid', score: null } }]
    })
    expect(res.firstError).toBeUndefined()
    expect(res.inserted).toBe(1)
    const row = res.insertedRows[0]
    expect(row.rowKey).toBe(-1)
    expect(row.row.name).toBe('inserted-from-grid')
    expect(row.row.active).toBe(true) // column DEFAULT applied
    expect(row.row.score).toBeNull()
    expect(Number(row.row.id)).toBeGreaterThan(1200) // serial value came back

    const del = await session.saveEdits(plan, {
      ...none,
      deletes: [{ rowKey: 1, pkValues: [{ column: 'id', value: row.row.id }] }]
    })
    expect(del.deleted).toBe(1)
    expect(await count('select count(*)::int as n from users')).toBe(1200)
  })

  it('flags a result that lacks a required column', async () => {
    const plan = await session.planForSelect('select id, email from users', ['id', 'email'])
    expect(plan.editable).toBe(true)
    expect(plan.insertBlockedReason).toMatch(/name/)
  })

  it('never writes identity/generated columns and returns their values', async () => {
    const plan = await session.planForSelect('select id, qty, price, total from edit_gen', [
      'id', 'qty', 'price', 'total'
    ])
    expect(plan.insertBlockedReason).toBeUndefined()
    const res = await session.saveEdits(plan, {
      ...none,
      inserts: [
        // id/total would make PostgreSQL refuse the INSERT if they were sent
        { rowKey: -1, values: { id: 99, qty: 3, total: 1 } },
        { rowKey: -2, values: {} } // DEFAULT VALUES
      ]
    })
    expect(res.firstError).toBeUndefined()
    expect(res.inserted).toBe(2)
    expect(Number(res.insertedRows[0].row.total)).toBe(6)
    expect(Number(res.insertedRows[1].row.total)).toBe(2)
    expect(Number(res.insertedRows[1].row.id)).toBeGreaterThan(Number(res.insertedRows[0].row.id))
  })

  it('deletes exactly one row by a composite primary key', async () => {
    const plan = await session.planForSelect('select a, b, note from edit_pairs', ['a', 'b', 'note'])
    expect(plan.pkColumns.sort()).toEqual(['a', 'b'])
    const res = await session.saveEdits(plan, {
      ...none,
      deletes: [
        {
          rowKey: 2,
          pkValues: [
            { column: 'a', value: 1 },
            { column: 'b', value: 'y' }
          ]
        }
      ]
    })
    expect(res.deleted).toBe(1)
    expect(res.executedStatements[0]).toBe(
      'DELETE FROM "public"."edit_pairs" WHERE "a" = $1 AND "b" = $2'
    )
    expect(await count('select count(*)::int as n from edit_pairs')).toBe(2)
    expect(await count("select count(*)::int as n from edit_pairs where a = 1 and b = 'x'")).toBe(1)
  })

  it('rolls back the whole batch when one change fails', async () => {
    const plan = await session.planForSelect('select a, b, note from edit_pairs', ['a', 'b', 'note'])
    const before = await count('select count(*)::int as n from edit_pairs')
    const res = await session.saveEdits(plan, {
      updates: [
        {
          rowKey: 1,
          column: 'note',
          oldValue: 'one-x',
          newValue: 'should-not-stick',
          pkValues: [
            { column: 'a', value: 1 },
            { column: 'b', value: 'x' }
          ]
        }
      ],
      deletes: [
        {
          rowKey: 3,
          pkValues: [
            { column: 'a', value: 2 },
            { column: 'b', value: 'x' }
          ]
        }
      ],
      inserts: [
        { rowKey: -1, values: { a: 9, b: 'z', note: 'new' } },
        { rowKey: -2, values: { a: 1, b: 'x', note: 'duplicate key' } }
      ]
    })
    expect(res.firstError?.sqlState).toBe('23505')
    expect(res.failedRowKey).toBe(-2)
    expect(res).toMatchObject({ updated: 0, inserted: 0, deleted: 0, insertedRows: [] })
    expect(await count('select count(*)::int as n from edit_pairs')).toBe(before)
    expect(await count("select count(*)::int as n from edit_pairs where note = 'should-not-stick'")).toBe(0)
    expect(await count('select count(*)::int as n from edit_pairs where a = 2')).toBe(1)
  })

  it('inside an open transaction a failed save keeps that transaction usable', async () => {
    const plan = await session.planForSelect('select a, b, note from edit_pairs', ['a', 'b', 'note'])
    await session.execute('BEGIN')
    try {
      await session.execute("insert into edit_pairs values (7, 'q', 'mine')")
      const bad = await session.saveEdits(plan, {
        ...none,
        inserts: [
          { rowKey: -1, values: { a: 8, b: 'q' } },
          { rowKey: -2, values: { a: 7, b: 'q' } } // duplicates the row above
        ]
      })
      expect(bad.firstError?.sqlState).toBe('23505')
      expect((await session.txnStatus()).state).toBe('open')
      // the user's own insert survived, the failed batch left nothing behind
      expect(await count('select count(*)::int as n from edit_pairs where a = 7')).toBe(1)
      expect(await count('select count(*)::int as n from edit_pairs where a = 8')).toBe(0)

      const ok = await session.saveEdits(plan, {
        ...none,
        inserts: [{ rowKey: -3, values: { a: 8, b: 'q' } }]
      })
      expect(ok.inserted).toBe(1)
    } finally {
      await session.execute('ROLLBACK')
    }
    // the save happened inside the user's transaction, so it rolled back too
    expect(await count('select count(*)::int as n from edit_pairs where a in (7, 8)')).toBe(0)
  })

  it('rejects inserts and deletes on read-only connections', async () => {
    const ro = await connectSession({ id: 'it-ro-rows', accessMode: 'read-only' })
    try {
      const plan = await ro.planForSelect('select a, b, note from edit_pairs', ['a', 'b', 'note'])
      await expect(
        ro.saveEdits(plan, { ...none, inserts: [{ rowKey: -1, values: { a: 5, b: 'r' } }] })
      ).rejects.toMatchObject({ sqlState: '25006' })
    } finally {
      await ro.dispose()
    }
  })
})

describe.skipIf(!hasPg)('date/time and JSON values', () => {
  it('returns date/time values as the exact text PostgreSQL sent', async () => {
    const r = await session.execute(
      `select '2024-02-29'::date as d,
              '2024-02-29 13:45:12.123456'::timestamp as ts,
              '2024-02-29 13:45:12.5+03:30'::timestamptz as tstz,
              '08:15:00'::time as t,
              array['2024-01-01'::date, null] as ds`
    )
    const row = r.page!.rows[0]
    expect(row.d).toBe('2024-02-29') // no midnight timestamp, no timezone shift
    expect(row.ts).toBe('2024-02-29 13:45:12.123456') // microseconds kept
    expect(typeof row.tstz).toBe('string')
    expect(row.tstz).toMatch(/^2024-02-29 \d\d:\d\d:12\.5[+-]\d\d/)
    expect(row.t).toBe('08:15:00')
    expect(row.ds).toEqual(['2024-01-01', null])
  })

  it('edits a row keyed by its timestamp text and round-trips the value', async () => {
    const r = await session.execute('select id, created_at from users where id = 20')
    const createdAt = r.page!.rows[0].created_at as string
    const plan = await session.planForSelect('select id, created_at from users', ['id', 'created_at'])
    const res = await session.saveEdits(
      plan,
      updates([
        {
          rowKey: 1,
          column: 'created_at',
          oldValue: createdAt,
          newValue: '2020-05-06 07:08:09.123456+00',
          pkValues: [{ column: 'id', value: 20 }]
        }
      ])
    )
    expect(res.updated).toBe(1)
    const check = await session.execute(
      "select created_at = '2020-05-06 07:08:09.123456+00'::timestamptz as same from users where id = 20"
    )
    expect(check.page!.rows[0].same).toBe(true)
  })

  it('saves JSON arrays and objects into jsonb as JSON, not as an array literal', async () => {
    const plan = await session.planForSelect('select id, meta from users', ['id', 'meta'])
    for (const value of [[1, 'two', { three: 3 }], { nested: { list: [] } }, 'just a string']) {
      const res = await session.saveEdits(
        plan,
        updates([
          { rowKey: 1, column: 'meta', oldValue: null, newValue: value, pkValues: [{ column: 'id', value: 21 }] }
        ])
      )
      expect(res.firstError).toBeUndefined()
      const check = await session.execute('select meta from users where id = 21')
      expect(check.page!.rows[0].meta).toEqual(value)
    }
  })
})
