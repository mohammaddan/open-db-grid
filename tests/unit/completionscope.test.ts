// What the suggestion menu reads from an unfinished statement. A | marks the cursor.

import { describe, expect, it } from 'vitest'
import { completionScope, nameForSql, startsKeyword, tableNamed } from '@shared/sql/completionScope'
import type { SqlDialect } from '@shared/sql/dialect'

function at(text: string, dialect: SqlDialect = 'postgresql') {
  const pos = text.indexOf('|')
  return completionScope(text.slice(0, pos) + text.slice(pos + 1), pos, dialect)
}
/** the table the name before the dot stands for */
function means(text: string, dialect: SqlDialect = 'postgresql'): string | undefined {
  const scope = at(text, dialect)
  if (!scope || scope.path.length !== 1) return 'no path'
  const t = tableNamed(scope, scope.path[0])
  return t && (t.derived ? 'derived' : (t.schema ? t.schema + '.' : '') + t.table)
}
const names = (text: string, dialect: SqlDialect = 'postgresql') => at(text, dialect)?.tables.map((t) => t.name)

describe('names before a dot', () => {
  it.each([
    ['select p.| from walletorder_parcel p', 'walletorder_parcel'],
    ['select p.tra| from walletorder_parcel p', 'walletorder_parcel'],
    ['select p.id, p.|\nfrom walletorder_parcel as p\nwhere p.id = 1', 'walletorder_parcel'],
    ['select * from walletorder_parcel p where p.|', 'walletorder_parcel'],
    ['select * from walletorder_parcel p where p.|\norder by 1', 'walletorder_parcel'],
    ['select walletorder_parcel.| from walletorder_parcel', 'walletorder_parcel'],
    ['select P.| from shop.parcel p', 'shop.parcel'],
    ['select p.| from only "My ""Shop""".parcel "P"', 'My "Shop".parcel'],
    ['select b.| from a, b.c b, d', 'b.c'],
    ['select * from a x join b y on x.id = y.| join c z on true', 'b'],
    ['select * from a x left join b y using (id), c z where z.|', 'c'],
    ['select * from (a x join b y on x.id = y.id) where y.|', 'b'],
    ['update parcel p set code = 1 where p.|', 'parcel'],
    ['update parcel set code = s.| from source s', 'source'],
    ['delete from parcel p using orders o where o.|', 'orders'],
    ['insert into parcel (code) select o.| from orders o', 'orders'],
    ['select 1; select p.| from b p; select p.x from c p', 'b'],
    ['select p.x from a p\n\nselect p.| from b p', 'b'],
    ['select p.x from a p union all select p.| from b p', 'b'],
    ['select p.| from a p union all select p.x from b p', 'a'],
    ['select x.| from a p', undefined]
  ])('%s', (sql, table) => expect(means(sql)).toBe(table))

  it('looks outwards from a subquery, never into one', () => {
    expect(means('select * from a p where exists (select 1 from b q where q.x = p.|)')).toBe('a')
    expect(means('select * from a p where exists (select 1 from b p where p.|)')).toBe('b')
    expect(means('select q.| from a p where exists (select 1 from b q)')).toBeUndefined()
  })

  it('knows subqueries and CTEs from tables', () => {
    expect(means('select s.| from (select * from a) s')).toBe('derived')
    expect(means('with t as (select 1) select t.| from t')).toBe('derived')
    expect(means('with t (a, b) as materialized (select 1, 2), u as (select 1) select x.| from u x')).toBe('derived')
    expect(means('with orders as (select o.| from orders o) select * from orders')).toBe('orders')
    expect(means('with t as (select 1) select p.| from t join parcel p on true')).toBe('parcel')
  })

  it('is not misled by other uses of FROM, UPDATE and commas', () => {
    expect(names('select extract(year from p.created), | from parcel p')).toEqual(['p'])
    expect(names('select a is distinct from b, | from parcel p')).toEqual(['p'])
    expect(names('select | from parcel p for update')).toEqual(['p'])
    expect(names('select | from parcel p where a in (1, 2) order by a, b')).toEqual(['p'])
    expect(names("select 'from x', | from parcel p -- from y\n")).toEqual(['p'])
    expect(names('select | from generate_series(1, 3) g, parcel p')).toContain('p')
  })

  it('reads schemas and unfinished words', () => {
    expect(at('select * from shop.par|')).toMatchObject({ from: 19, path: ['shop'] })
    expect(at('select shop.parcel.co| from shop.parcel')).toMatchObject({ path: ['shop', 'parcel'] })
    expect(at('select co| from parcel')).toMatchObject({ from: 7, path: [] })
    expect(names('select * from parcel p where |')).toEqual(['p'])
    expect(names('select * from parcel p; |')).toEqual([])
  })

  it('tells a table and a new alias from other words', () => {
    const position = (sql: string) => at(sql)?.position
    for (const sql of ['select * from wal|', 'select * from |', 'select * from a join wa|', 'select * from a, wa|', 'select * from a x left join wa| y on true', 'update wa|', 'insert into wa|', 'delete from wa|', 'select * from (wa|']) {
      expect(position(sql), sql).toBe('table')
    }
    for (const sql of ['select * from parcel p|', 'select * from parcel as pa|', 'select * from a join parcel p| on true', 'select * from (select 1) s|']) {
      expect(position(sql), sql).toBe('alias')
    }
    for (const sql of ['select wa| from a', 'select * from a where wa|', 'select * from a x join b y on wa|', 'select * from a order by b, wa|', 'update a set wa|', 'insert into a (wa|', 'select * from a p |']) {
      expect(position(sql), sql).toBe('other')
    }
    expect([startsKeyword('wh'), startsKeyword('le'), startsKeyword('w'), startsKeyword('pa')]).toEqual([true, true, false, true])
  })

  it('stays quiet in comments, strings and numbers', () => {
    for (const sql of ["select 'p.|' from a p", 'select 1 -- p.|', 'select 1 /* p.| */', 'select $$ p.| $$', 'select 1.|', "select 'p.|"]) {
      expect(at(sql), sql).toBeNull()
    }
  })

  it("reads each engine's quotes and comments", () => {
    expect(means('select p.| from `my shop`.`parcel` p # from x y', 'mysql')).toBe('my shop.parcel')
    expect(means('select `p`.| from parcel p', 'mysql')).toBe('parcel')
    expect(at('select "p.|" from parcel p', 'mysql')).toBeNull()
    expect(means('select p.| from [my parcel] p', 'sqlite')).toBe('my parcel')
    expect(means('select p.| from "main".`parcel` as p', 'sqlite')).toBe('main.parcel')
  })
})

it('quotes a name only when it needs it', () => {
  expect(nameForSql('tracking_code', 'postgresql')).toBe('tracking_code')
  expect(nameForSql('createdAt', 'postgresql')).toBe('"createdAt"')
  expect(nameForSql('createdAt', 'mysql')).toBe('createdAt')
  expect(nameForSql('order', 'mysql')).toBe('`order`')
  expect(nameForSql('unit price', 'sqlite')).toBe('"unit price"')
})
