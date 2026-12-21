import { describe, expect, it } from 'vitest'
import { splitSqlStatements, statementAtOffset } from '@shared/sql/splitter'

const texts = (sql: string): string[] => splitSqlStatements(sql, 'mysql').map((s) => s.text)

describe('MySQL splitter', () => {
  it('splits on semicolons outside quotes, backticks and comments', () => {
    expect(
      texts("SELECT 'a;b', \"c;\\\"d\", `e;f` FROM t; # one; two\nSELECT 2 -- x;y\n; /* ; */ SELECT 3")
    ).toEqual(["SELECT 'a;b', \"c;\\\"d\", `e;f` FROM t", 'SELECT 2 -- x;y', 'SELECT 3'])
  })

  it('reads backslash escapes in both quote styles', () => {
    expect(texts("SELECT 'it\\'s;'; SELECT \"\\\";\"")).toEqual(["SELECT 'it\\'s;'", 'SELECT "\\";"'])
  })

  it('treats -- as a comment only before whitespace, and $ as an ordinary character', () => {
    expect(texts('SELECT 1--1; SELECT $$x; SELECT 2')).toEqual(['SELECT 1--1', 'SELECT $$x', 'SELECT 2'])
  })

  it('does not nest block comments', () => {
    expect(texts('/* a /* b */ SELECT 1; SELECT 2')).toEqual(['SELECT 1', 'SELECT 2'])
  })

  it('follows DELIMITER lines like the mysql client', () => {
    const sql = [
      'DELIMITER //',
      'CREATE PROCEDURE p()',
      'BEGIN',
      '  SELECT 1;',
      '  SELECT 2;',
      'END //',
      'DELIMITER ;',
      'CALL p();',
      'SELECT 3;'
    ].join('\n')
    const parts = splitSqlStatements(sql, 'mysql')
    expect(parts.map((p) => p.text)).toEqual([
      'CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND',
      'CALL p()',
      'SELECT 3'
    ])
    expect(parts[0].terminator).toBe('//')
  })

  it('keeps a routine body whole without DELIMITER', () => {
    const sql = [
      'CREATE DEFINER=`root`@`%` PROCEDURE p(x INT)',
      'BEGIN',
      '  DECLARE y INT DEFAULT 0;',
      '  IF x > 0 THEN SET y = 1; END IF;',
      '  CASE y WHEN 1 THEN SELECT 1; ELSE SELECT 2; END CASE;',
      '  SET y = CASE WHEN x > 1 THEN 2 ELSE 3 END;',
      '  lbl: LOOP LEAVE lbl; END LOOP;',
      '  BEGIN SELECT y; END;',
      'END;',
      'SELECT 9;'
    ].join('\n')
    const parts = texts(sql)
    expect(parts).toHaveLength(2)
    expect(parts[0]).toMatch(/^CREATE DEFINER=`root`@`%` PROCEDURE p\(x INT\)\nBEGIN[\s\S]*\nEND$/)
    expect(parts[1]).toBe('SELECT 9')
  })

  it('keeps triggers whole, and splits a transaction BEGIN normally', () => {
    expect(
      texts('CREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW BEGIN SET NEW.a = 1; SET NEW.b = 2; END; BEGIN; SELECT 1; COMMIT')
    ).toEqual(['CREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW BEGIN SET NEW.a = 1; SET NEW.b = 2; END', 'BEGIN', 'SELECT 1', 'COMMIT'])
  })

  it('drops leading # comments from a statement', () => {
    expect(texts('# setup\nSELECT 1')).toEqual(['SELECT 1'])
  })

  it('finds the statement at the caret', () => {
    const sql = 'SELECT 1;\nSELECT `a;b`;\nSELECT 3'
    expect(statementAtOffset(sql, sql.indexOf('a;b'), 'mysql')?.text).toBe('SELECT `a;b`')
  })

  it('leaves PostgreSQL splitting as it was', () => {
    expect(splitSqlStatements('SELECT `a;b`').map((s) => s.text)).toEqual(['SELECT `a', 'b`'])
  })
})

describe('MySQL splitter: other delimiters and dump files', () => {
  it.each(['$$', ';;', '//'])('splits on DELIMITER %s', (d) => {
    const sql = `DELIMITER ${d}\nCREATE FUNCTION f() RETURNS INT\nBEGIN\n  RETURN 1;\nEND ${d}\n-- back to normal\nDELIMITER ;\nSELECT f();\nSELECT 2`
    expect(texts(sql)).toEqual(['CREATE FUNCTION f() RETURNS INT\nBEGIN\n  RETURN 1;\nEND', 'SELECT f()', 'SELECT 2'])
  })

  it('keeps executable comments, which MySQL runs', () => {
    expect(texts('/*!40101 SET NAMES utf8mb4 */;\n/* plain */ SELECT 1;')).toEqual(['/*!40101 SET NAMES utf8mb4 */', 'SELECT 1'])
  })
})
