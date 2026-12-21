import { describe, expect, it } from 'vitest'
import { afterPredicate, orderByClause, orderTerms, orderValueColumns, planPage, reversed } from '@shared/sql/keyset'

describe('orderTerms', () => {
  it('orders by the key, after the sort column', () => {
    expect(orderTerms(['id'])).toEqual([{ column: 'id', desc: false, nullable: false }])
    expect(orderTerms(['a', 'b'], { column: 'name', direction: 'desc' })).toEqual([
      { column: 'name', desc: true, nullable: true },
      { column: 'a', desc: false, nullable: false },
      { column: 'b', desc: false, nullable: false }
    ])
  })

  it('does not repeat a key column that is also the sort', () => {
    expect(orderTerms(['a', 'b'], { column: 'b', direction: 'desc' })).toEqual([
      { column: 'b', desc: true, nullable: false },
      { column: 'a', desc: false, nullable: false }
    ])
  })
})

describe('order SQL', () => {
  it('puts NULLs last ascending and first descending, and flips both going back', () => {
    const terms = orderTerms(['id'], { column: 'grp', direction: 'asc' })
    expect(orderByClause(terms)).toBe('"grp" ASC NULLS LAST, "id" ASC NULLS LAST')
    expect(orderByClause(reversed(terms))).toBe('"grp" DESC NULLS FIRST, "id" DESC NULLS FIRST')
  })

  it('selects order values as text, quoted', () => {
    expect(orderValueColumns(orderTerms(['we"ird']), '__o')).toBe('"we""ird"::text AS "__o0"')
  })
})

describe('afterPredicate', () => {
  it('uses a row comparison for the key alone', () => {
    expect(afterPredicate(orderTerms(['id']), ['41'])).toEqual({ sql: '"id" > $1', params: ['41'] })
    expect(afterPredicate(orderTerms(['a', 'b']), ['1', 'x'], 3)).toEqual({ sql: '("a", "b") > ($3, $4)', params: ['1', 'x'] })
    expect(afterPredicate(reversed(orderTerms(['a', 'b'])), ['1', 'x'])).toEqual({ sql: '("a", "b") < ($1, $2)', params: ['1', 'x'] })
  })

  it('after a value ascending: larger values, the NULLs after them, or a tie broken by the key', () => {
    const terms = orderTerms(['id'], { column: 'grp', direction: 'asc' })
    expect(afterPredicate(terms, ['5', '70'])).toEqual({
      sql: '(("grp" > $1 OR "grp" IS NULL) OR ("grp" = $1 AND "id" > $2))',
      params: ['5', '70']
    })
  })

  it('after a NULL ascending: only later NULLs', () => {
    const terms = orderTerms(['id'], { column: 'grp', direction: 'asc' })
    expect(afterPredicate(terms, [null, '70'])).toEqual({ sql: '(("grp" IS NULL AND "id" > $1))', params: ['70'] })
  })

  it('descending: NULLs come first, so after a NULL come all values', () => {
    const terms = orderTerms(['id'], { column: 'grp', direction: 'desc' })
    expect(afterPredicate(terms, [null, '7'])).toEqual({
      sql: '("grp" IS NOT NULL OR ("grp" IS NULL AND "id" > $1))',
      params: ['7']
    })
    expect(afterPredicate(terms, ['3', '7'])).toEqual({ sql: '("grp" < $1 OR ("grp" = $1 AND "id" > $2))', params: ['3', '7'] })
  })

  it('refuses values that do not match the order', () => {
    expect(() => afterPredicate(orderTerms(['a', 'b']), ['1'])).toThrow()
  })
})

describe('planPage', () => {
  const bounds = { after: { 2: ['100'], 5: ['400'] }, first: { 3: ['201'] } }
  it('starts page 1 from the top', () => {
    expect(planPage(1, 100, bounds)).toEqual({ how: 'start' })
  })
  it('follows the page before', () => {
    expect(planPage(5, 100, bounds)).toEqual({ how: 'after', values: ['400'], offset: 0 })
  })
  it('comes back from the page after', () => {
    expect(planPage(2, 100, { after: {}, first: { 3: ['201'] } })).toEqual({ how: 'before', values: ['201'] })
  })
  it('skips from the nearest page seen', () => {
    expect(planPage(8, 100, bounds)).toEqual({ how: 'after', values: ['400'], offset: 300 })
  })
  it('falls back to OFFSET with nothing near', () => {
    expect(planPage(4, 100, { after: {}, first: {} })).toEqual({ how: 'offset', offset: 300 })
    expect(planPage(4, 100)).toEqual({ how: 'offset', offset: 300 })
  })
})

describe('MySQL keyset SQL', () => {
  const terms = orderTerms(['id'], { column: 'grp', direction: 'asc' }).map((t) => (t.column === 'id' ? { ...t, cast: 'SIGNED' } : t))

  it('emulates NULLS LAST/FIRST, which MySQL lacks', () => {
    expect(orderByClause(terms, 'mysql')).toBe('(`grp` IS NULL) ASC, `grp` ASC, `id` ASC')
    expect(orderByClause(reversed(terms), 'mysql')).toBe('(`grp` IS NULL) DESC, `grp` DESC, `id` DESC')
  })

  it('selects order values with CAST AS CHAR', () => {
    expect(orderValueColumns(terms, '__o', 'mysql')).toBe('CAST(`grp` AS CHAR) AS `__o0`, CAST(`id` AS CHAR) AS `__o1`')
  })

  it('writes values as literals (mysql2 would fill a ? inside a filter literal), cast where the type needs it', () => {
    expect(afterPredicate(terms, ['5', '70'], 1, 'mysql')).toEqual({
      sql: "((`grp` > '5' OR `grp` IS NULL) OR (`grp` = '5' AND `id` > CAST('70' AS SIGNED)))",
      params: []
    })
    // no row comparison: MySQL scans the index for one but seeks a range for this
    expect(afterPredicate(orderTerms(['a', 'b']), ["it's?", 'x\\y'], 1, 'mysql')).toEqual({
      sql: "(`a` > 'it''s?' OR (`a` = 'it''s?' AND `b` > _utf8mb4 X'785c79'))",
      params: []
    })
  })
})
