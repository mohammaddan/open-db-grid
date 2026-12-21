import { describe, expect, it } from 'vitest'
import { classifyStatement, isReadOnlyBlocked } from '@shared/sql/classifier'
import { assessStatements, dropsColumn } from '@shared/sql/safety'
import { buildBrowseSql, buildWhereClause } from '@shared/sql/filters'
import { quoteIdentIn, quoteLiteralIn } from '@shared/sql/dialect'

const kind = (sql: string): string => classifyStatement(sql, 'mysql').kind

describe('MySQL classification', () => {
  it('knows MySQL statements', () => {
    expect(kind('REPLACE INTO t VALUES (1)')).toBe('INSERT')
    expect(kind('RENAME TABLE a TO b')).toBe('ALTER')
    expect(kind('DESCRIBE t')).toBe('SHOW')
    expect(kind('DESC t')).toBe('SHOW')
    expect(kind("LOAD DATA INFILE 'x' INTO TABLE t")).toBe('COPY')
    expect(kind('USE shop')).toBe('UTILITY')
    expect(kind('OPTIMIZE TABLE t')).toBe('ANALYZE_TABLE')
  })

  it('reads # comments and backticks', () => {
    expect(kind('# note\nDELETE FROM t')).toBe('DELETE')
    expect(classifyStatement('DELETE FROM `where` # WHERE id = 1', 'mysql').isBareDml).toBe(true)
    expect(classifyStatement("UPDATE t SET a = 'x\\' WHERE' WHERE id = 1", 'mysql').isBareDml).toBe(false)
  })

  it('classifies the code inside executable comments', () => {
    expect(kind('/*!40000 DROP TABLE t */')).toBe('DROP')
    expect(isReadOnlyBlocked('/*!50001 INSERT INTO t VALUES (1) */', 'mysql').blocked).toBe(true)
    expect(kind('/*+ MAX_EXECUTION_TIME(1) */ SELECT 1')).toBe('SELECT')
  })

  it('asks before bare deletes and blocks writes on read-only connections', () => {
    const protection = { confirmDangerous: true, blockDestructiveDDL: false } as never
    expect(assessStatements(['DELETE FROM t'], { dialect: 'mysql', readOnly: false, production: false, protection }).action).toBe('confirm')
    expect(assessStatements(['REPLACE INTO t VALUES (1)'], { dialect: 'mysql', readOnly: true, production: false, protection }).action).toBe('block')
    expect(assessStatements(['USE shop'], { dialect: 'mysql', readOnly: false, production: true, protection }).action).toBe('run')
  })

  it('tells dropping a column from dropping an index', () => {
    expect(dropsColumn('ALTER TABLE t DROP COLUMN a', 'mysql')).toBe(true)
    expect(dropsColumn('ALTER TABLE `t` DROP a', 'mysql')).toBe(true)
    expect(dropsColumn('ALTER TABLE t DROP INDEX i, DROP PRIMARY KEY, DROP FOREIGN KEY f', 'mysql')).toBe(false)
  })
})

describe('MySQL quoting and filters', () => {
  it('quotes identifiers with backticks and sends backslashes as hex', () => {
    expect(quoteIdentIn('mysql', 'a`b')).toBe('`a``b`')
    expect(quoteLiteralIn('mysql', "it's")).toBe("'it''s'")
    expect(quoteLiteralIn('mysql', 'a\\b')).toBe("_utf8mb4 X'615c62'")
  })

  it('builds browse SQL and filters', () => {
    expect(buildBrowseSql('shop', 'orders', [], 'mysql')).toBe('SELECT * FROM `shop`.`orders`')
    expect(
      buildWhereClause(
        [
          { id: '1', column: 'name', operator: 'contains', value: '50%_off', enabled: true } as never,
          { id: '2', column: 'id', operator: 'in', value: '1, 2', enabled: true, connector: 'OR' } as never
        ],
        'mysql'
      )
    ).toBe("LOWER(CAST(`name` AS CHAR)) LIKE LOWER('%50!%!_off%') ESCAPE '!' OR `id` IN ('1', '2')")
  })
})
