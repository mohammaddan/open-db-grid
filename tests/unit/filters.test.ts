import { describe, it, expect } from 'vitest'
import {
  buildWhereClause,
  buildBrowseSql,
  quoteLiteral,
  type FilterCondition
} from '../../src/shared/sql/filters'

let n = 0
function c(partial: Partial<FilterCondition>): FilterCondition {
  return {
    id: String(n++),
    connector: 'AND',
    column: 'name',
    operator: '=',
    value: '',
    enabled: true,
    ...partial
  }
}

describe('filters → SQL', () => {
  it('returns empty clause when nothing is active', () => {
    expect(buildWhereClause([])).toBe('')
    expect(buildWhereClause([c({ value: '' })])).toBe('')
    expect(buildWhereClause([c({ value: 'x', enabled: false })])).toBe('')
    expect(buildBrowseSql('public', 'users', [])).toBe('SELECT * FROM "public"."users"')
  })

  it('quotes identifiers and escapes literals', () => {
    expect(buildWhereClause([c({ column: 'we"ird', value: "O'Brien" })])).toBe(
      `"we""ird" = 'O''Brien'`
    )
    expect(quoteLiteral('a\\b')).toBe("E'a\\\\b'")
  })

  it('renders comparison operators', () => {
    expect(buildWhereClause([c({ column: 'id', operator: '!=', value: '5' })])).toBe(`"id" <> '5'`)
    expect(buildWhereClause([c({ column: 'id', operator: '>=', value: '5' })])).toBe(`"id" >= '5'`)
    expect(buildWhereClause([c({ operator: 'is_null' })])).toBe(`"name" IS NULL`)
    expect(buildWhereClause([c({ operator: 'in', value: 'a, b,,c' })])).toBe(
      `"name" IN ('a', 'b', 'c')`
    )
  })

  it('escapes LIKE wildcards for contains-style operators', () => {
    expect(buildWhereClause([c({ operator: 'contains', value: '50%_off' })])).toBe(
      `"name"::text ILIKE E'%50\\\\%\\\\_off%'`
    )
    expect(buildWhereClause([c({ operator: 'like', value: 'a%' })])).toBe(`"name"::text LIKE 'a%'`)
  })

  it('combines conditions with AND/OR left to right', () => {
    const a = c({ column: 'a', value: '1' })
    const b = c({ column: 'b', value: '2' })
    const d = c({ column: 'd', value: '3', connector: 'OR' })
    expect(buildWhereClause([a, b])).toBe(`"a" = '1' AND "b" = '2'`)
    expect(buildWhereClause([a, b, d])).toBe(`("a" = '1' AND "b" = '2') OR "d" = '3'`)
    // first row's connector is ignored
    expect(buildWhereClause([{ ...d }, a])).toBe(`"d" = '3' AND "a" = '1'`)
  })

  it('rejects unknown operators', () => {
    expect(buildWhereClause([c({ operator: 'drop' as never, value: 'x' })])).toBe('')
  })
})
