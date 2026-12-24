// MySQL table designer: reading SHOW CREATE TABLE and planning the ALTER.

import { describe, expect, it } from 'vitest'
import {
  mysqlColumnDef,
  mysqlPlanAsScript,
  normalizeType,
  parseCreateTable,
  planMysqlDesign,
  withMysqlCascades
} from '@shared/design/mysqlDesign'
import {
  assessDesign,
  designFingerprint,
  emptyTable,
  newColumn,
  newConstraint,
  newIndex,
  suggestName,
  type DesignColumn,
  type TableDesign
} from '@shared/design/tableDesign'

// as MySQL 8.4 prints it
const DDL = [
  'CREATE TABLE `d1` (',
  '  `id` bigint unsigned NOT NULL AUTO_INCREMENT,',
  "  `name` varchar(40) CHARACTER SET latin1 COLLATE latin1_bin NOT NULL DEFAULT 'it''s \\\\ x' COMMENT 'the ''name'', (a\\nb)',",
  "  `n` int DEFAULT '5',",
  '  `d` datetime(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),',
  '  `ts` timestamp NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP,',
  '  `u` char(36) DEFAULT (uuid()),',
  "  `t` text DEFAULT (_utf8mb4'a, b'),",
  "  `b` bit(3) DEFAULT b'101',",
  '  `vb` varbinary(4) DEFAULT 0x00FF,',
  "  `e` enum('a','B,c)') DEFAULT 'a',",
  "  `emp` varchar(5) DEFAULT '',",
  "  `g` int GENERATED ALWAYS AS ((`n` * 2)) STORED COMMENT 'gen',",
  '  `gv` int GENERATED ALWAYS AS ((`n` + 1)) VIRTUAL,',
  '  `inv` int DEFAULT NULL /*!80023 INVISIBLE */,',
  '  `pt` point NOT NULL /*!80003 SRID 4326 */,',
  '  `p` int DEFAULT NULL,',
  '  `we``ird, (x` int DEFAULT NULL,',
  '  PRIMARY KEY (`id`),',
  '  UNIQUE KEY `uq` (`n`,`emp`),',
  '  KEY `pre` (`name`(10) DESC,`n`),',
  '  SPATIAL KEY `sp` (`pt`),',
  '  KEY `iv` (`e`) /*!80000 INVISIBLE */,',
  '  KEY `p` (`p`),',
  '  KEY `ex` (((`n` + 1))),',
  "  FULLTEXT KEY `ft` (`t`) COMMENT 'ftc',",
  '  CONSTRAINT `fk1` FOREIGN KEY (`p`) REFERENCES `other`.`p1` (`id`) ON DELETE SET NULL ON UPDATE CASCADE,',
  "  CONSTRAINT `ck` CHECK (((`n` > 0) and (`name` <> _utf8mb4'q\\'x'))),",
  '  CONSTRAINT `ckn` CHECK ((`p` < 1000)) /*!80016 NOT ENFORCED */',
  ") ENGINE=InnoDB AUTO_INCREMENT=42 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='tbl'"
].join('\n')

const load = (ddl = DDL, table = 'd1'): TableDesign => parseCreateTable('app', table, ddl)
const simple = (body: string): TableDesign => load(`CREATE TABLE \`t\` (\n${body}\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`, 't')
const col = (d: TableDesign, name: string): DesignColumn => d.columns.find((c) => c.name === name)!
const key = (d: TableDesign, name: string): string => col(d, name).key
const edit = (d: TableDesign, name: string, p: Partial<DesignColumn>): TableDesign => ({
  ...d,
  columns: d.columns.map((c) => (c.name === name ? { ...c, ...p } : c))
})
const sqlOf = (a: TableDesign | null, b: TableDesign): string[] => planMysqlDesign(a, b).statements.map((s) => s.sql)

describe('parseCreateTable', () => {
  const d = load()

  it('reads every column with its exact definition', () => {
    expect(d.columns.map((c) => c.name)).toEqual([
      'id', 'name', 'n', 'd', 'ts', 'u', 't', 'b', 'vb', 'e', 'emp', 'g', 'gv', 'inv', 'pt', 'p', 'we`ird, (x'
    ])
    expect(col(d, 'id')).toMatchObject({ type: 'bigint unsigned', nullable: false, identity: 'd' })
    expect(col(d, 'name')).toMatchObject({
      type: 'varchar(40)',
      collation: 'CHARACTER SET latin1 COLLATE latin1_bin',
      defaultExpr: "'it''s \\\\ x'",
      comment: "the 'name', (a\nb)"
    })
    expect(col(d, 'n').defaultExpr).toBe('5')
    expect(col(d, 'd').defaultExpr).toBe('CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)')
    expect(col(d, 'ts').defaultExpr).toBe('NULL ON UPDATE CURRENT_TIMESTAMP')
    expect(col(d, 'u').defaultExpr).toBe('(uuid())')
    expect(col(d, 't').defaultExpr).toBe("(_utf8mb4'a, b')")
    expect(col(d, 'b').defaultExpr).toBe("b'101'")
    expect(col(d, 'vb').defaultExpr).toBe('0x00FF')
    expect(col(d, 'e')).toMatchObject({ type: "enum('a','B,c)')", defaultExpr: "'a'" })
    expect(col(d, 'emp').defaultExpr).toBe("''")
    expect(col(d, 'g')).toMatchObject({ generatedExpr: '(`n` * 2)', virtual: false, comment: 'gen' })
    expect(col(d, 'gv')).toMatchObject({ generatedExpr: '(`n` + 1)', virtual: true })
    expect(col(d, 'inv')).toMatchObject({ extra: 'INVISIBLE', defaultExpr: '' })
    expect(col(d, 'pt')).toMatchObject({ extra: 'SRID 4326', nullable: false })
  })

  it('reads keys, checks and indexes with the columns they use', () => {
    const c = (name: string) => d.constraints.find((x) => x.name === name)!
    expect(c('PRIMARY')).toMatchObject({ kind: 'p', columns: [key(d, 'id')] })
    expect(c('fk1')).toMatchObject({
      kind: 'f', columns: [key(d, 'p')], refSchema: 'other', refTable: 'p1', refColumns: ['id'], onDelete: 'n', onUpdate: 'c'
    })
    expect(c('ck')).toMatchObject({ kind: 'c', columns: [key(d, 'n'), key(d, 'name')] })
    expect(c('ckn').definition).toBe('CHECK ((`p` < 1000)) NOT ENFORCED')
    const i = (name: string) => d.indexes.find((x) => x.name === name)!
    expect(i('uq')).toMatchObject({ unique: true, method: 'btree', columns: [key(d, 'n'), key(d, 'emp')] })
    expect(i('pre').definition).toBe('(`name`(10) DESC,`n`)')
    expect(i('ex')).toMatchObject({ expression: true, columns: [key(d, 'n')] })
    expect(i('ft')).toMatchObject({ method: 'fulltext' })
    expect(i('sp')).toMatchObject({ method: 'spatial' })
  })

  it('notices any change by someone else, but not the row counter', () => {
    const f = designFingerprint(d)
    expect(designFingerprint(load(DDL.replace('AUTO_INCREMENT=42', 'AUTO_INCREMENT=99')))).toBe(f)
    expect(designFingerprint(load(DDL.replace(' AUTO_INCREMENT=42', '')))).toBe(f)
    expect(designFingerprint(load(DDL.replace("COMMENT 'gen'", "COMMENT 'other'")))).not.toBe(f)
    expect(designFingerprint(load(DDL.replace('ON UPDATE CASCADE', 'ON UPDATE RESTRICT')))).not.toBe(f)
  })
})

describe('planMysqlDesign: columns', () => {
  it('plans nothing for an unchanged table', () => {
    const d = load()
    expect(planMysqlDesign(d, structuredClone(d))).toMatchObject({ statements: [], errors: [], warnings: [] })
  })

  it('repeats everything a MODIFY would otherwise reset', () => {
    const d = load()
    const one = (name: string): string => sqlOf(d, edit(d, name, { comment: 'c' }))[0]
    expect(one('name')).toBe(
      "ALTER TABLE `app`.`d1` MODIFY COLUMN `name` varchar(40) CHARACTER SET latin1 COLLATE latin1_bin NOT NULL DEFAULT 'it''s \\\\ x' COMMENT 'c'"
    )
    expect(one('ts')).toContain('timestamp NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP COMMENT')
    expect(one('g')).toContain('int GENERATED ALWAYS AS ((`n` * 2)) STORED COMMENT')
    expect(one('inv')).toContain('int INVISIBLE COMMENT')
    expect(one('pt')).toContain('point NOT NULL SRID 4326 COMMENT')
    expect(one('id')).toContain('bigint unsigned NOT NULL AUTO_INCREMENT COMMENT')
  })

  it('uses RENAME, MODIFY or CHANGE, all in one ALTER', () => {
    const d = simple('  `a` int DEFAULT NULL,\n  `b` int DEFAULT NULL,\n  `c` int DEFAULT NULL')
    let n = edit(d, 'a', { name: 'a2' })
    n = edit(n, 'b', { type: 'bigint' })
    n = edit(n, 'c', { name: 'c2', type: 'bigint' })
    const plan = planMysqlDesign(d, n)
    expect(plan.statements).toHaveLength(1)
    expect(plan.statements[0]).toMatchObject({ op: 'alter-table', changes: 3 })
    expect(plan.statements[0].sql).toBe(
      'ALTER TABLE `app`.`t`\n  RENAME COLUMN `a` TO `a2`,\n  MODIFY COLUMN `b` bigint,\n  CHANGE COLUMN `c` `c2` bigint'
    )
  })

  it('swaps names without a temporary one', () => {
    const d = simple('  `a` int DEFAULT NULL,\n  `b` text')
    const n = { ...d, columns: d.columns.map((c) => ({ ...c, name: c.name === 'a' ? 'b' : 'a' })) }
    expect(sqlOf(d, n)).toEqual(['ALTER TABLE `app`.`t`\n  RENAME COLUMN `a` TO `b`,\n  RENAME COLUMN `b` TO `a`'])
  })

  it('keeps the character set with a string type, and drops it with another', () => {
    const c = col(load(), 'name')
    expect(mysqlColumnDef({ ...c, type: 'text', defaultExpr: '' })).toContain('text CHARACTER SET latin1')
    expect(mysqlColumnDef({ ...c, type: 'varchar(9) CHARACTER SET utf8mb4' })).not.toContain('latin1')
    expect(mysqlColumnDef({ ...c, type: 'int', defaultExpr: '1' })).not.toContain('latin1')
    expect(mysqlColumnDef({ ...col(load(), 'pt'), type: 'json' })).not.toContain('SRID')
  })

  it('does not take another spelling for a change', () => {
    expect(normalizeType(' INTEGER  UNSIGNED')).toBe('int unsigned')
    expect(normalizeType('Decimal( 10 , 2 )')).toBe('decimal(10,2)')
    expect(normalizeType("ENUM('A', 'b')")).toBe("enum('A','b')")
    expect(normalizeType('boolean')).toBe('tinyint(1)')
    const d = load()
    expect(sqlOf(d, edit(d, 'n', { type: 'INT' }))).toEqual([])
  })

  it('refuses names that differ only in case', () => {
    const d = simple('  `a` int DEFAULT NULL,\n  `b` int DEFAULT NULL')
    expect(planMysqlDesign(d, edit(d, 'b', { name: 'A' })).errors).toEqual(['Two columns are named "A" (MySQL ignores case).'])
  })

  it('escapes comments', () => {
    const d = simple('  `a` int DEFAULT NULL')
    expect(sqlOf(d, edit(d, 'a', { comment: "it's a \\ b" }))[0]).toContain("COMMENT 'it''s a \\\\ b'")
  })
})

describe('planMysqlDesign: what depends on a column', () => {
  it('refuses to rename or drop a column an expression uses', () => {
    const d = load()
    const renamed = planMysqlDesign(d, edit(d, 'n', { name: 'm' })).errors.join('\n')
    expect(renamed).toContain('the generated column "g" is computed from it')
    expect(renamed).toContain('the check "ck" uses it')
    expect(renamed).toContain('the index "ex" computes from it')
    expect(planMysqlDesign(d, edit(d, 'n', { dropped: true })).errors.join('\n')).toContain('"n" cannot be dropped: the generated column "g"')
  })

  it('drops foreign keys and checks with their column', () => {
    const d = load()
    const plan = planMysqlDesign(d, edit(d, 'p', { dropped: true }))
    expect(plan.errors).toEqual([])
    expect(plan.statements[0].sql).toBe(
      'ALTER TABLE `app`.`d1`\n  DROP FOREIGN KEY `fk1`,\n  DROP CHECK `ckn`,\n  DROP INDEX `p`,\n  DROP COLUMN `p`'
    )
    expect(plan.warnings[0]).toBe('Dropped with their columns: fk1, ckn, p.')
  })

  it('says when an index shrinks, and refuses it for keys', () => {
    const d = simple('  `a` int NOT NULL,\n  `b` int NOT NULL,\n  `c` int DEFAULT NULL,\n  PRIMARY KEY (`a`,`b`),\n  UNIQUE KEY `u` (`b`,`c`),\n  KEY `k` (`c`,`b`)')
    const plan = planMysqlDesign(d, edit(d, 'b', { dropped: true }))
    expect(plan.errors).toHaveLength(2)
    expect(plan.errors[0]).toContain('The primary key uses a dropped column')
    expect(plan.errors[1]).toContain('Unique index "u"')
    expect(plan.warnings).toContain('Index "k" loses the dropped column and keeps "c".')
    expect(withMysqlCascades(edit(d, 'b', { dropped: true })).cascaded).toEqual([])
  })

  it('keeps the index a foreign key needs', () => {
    const d = simple('  `a` int DEFAULT NULL,\n  `b` int DEFAULT NULL,\n  KEY `k` (`a`,`b`),\n  CONSTRAINT `f` FOREIGN KEY (`a`) REFERENCES `x` (`id`)')
    const without = { ...d, indexes: [{ ...d.indexes[0], dropped: true }] }
    expect(planMysqlDesign(d, without).errors[0]).toContain('Index "k" is needed by the foreign key "f"')
    const other = { ...without, indexes: [...without.indexes, { ...newIndex('n1'), name: 'k2', columns: [key(d, 'a')] }] }
    expect(planMysqlDesign(d, other).errors).toEqual([])
    const noFk = { ...without, constraints: d.constraints.map((c) => ({ ...c, dropped: true })) }
    expect(planMysqlDesign(d, noFk).errors).toEqual([])
  })

  it('needs a key for AUTO_INCREMENT, and allows one', () => {
    const d = simple('  `id` int NOT NULL AUTO_INCREMENT,\n  `b` int DEFAULT NULL,\n  PRIMARY KEY (`id`)')
    expect(planMysqlDesign(d, { ...d, constraints: [{ ...d.constraints[0], dropped: true }] }).errors[0]).toContain('must be the first column')
    expect(planMysqlDesign(d, edit(d, 'b', { identity: 'd' })).errors).toContain('Only one column can be AUTO_INCREMENT.')
  })
})

describe('planMysqlDesign: keys and indexes', () => {
  const d = simple('  `a` int DEFAULT NULL,\n  `t` text,\n  KEY `k` (`a`),\n  CONSTRAINT `f` FOREIGN KEY (`a`) REFERENCES `x` (`id`)')

  it('adds indexes with lengths, and asks for one on TEXT', () => {
    const idx = { ...newIndex('n1'), name: 'i', columns: [key(d, 't'), key(d, 'a')] }
    expect(planMysqlDesign(d, { ...d, indexes: [...d.indexes, idx] }).errors[0]).toContain('needs a length')
    const plan = planMysqlDesign(d, { ...d, indexes: [...d.indexes, { ...idx, unique: true, prefixes: { [key(d, 't')]: 20 } }] })
    expect(plan.errors).toEqual([])
    expect(plan.statements[0].sql).toBe('ALTER TABLE `app`.`t` ADD UNIQUE INDEX `i` (`t`(20), `a`)')
  })

  it('needs another statement for a second FULLTEXT index, under the new table name', () => {
    const ft = (n: string) => ({ ...newIndex(n), name: n, method: 'fulltext', columns: [key(d, 't')] })
    const plan = planMysqlDesign(d, { ...d, name: 't2', indexes: [...d.indexes, ft('f1'), ft('f2')] })
    expect(plan.statements.map((s) => s.sql)).toEqual([
      'ALTER TABLE `app`.`t`\n  ADD FULLTEXT INDEX `f1` (`t`),\n  RENAME TO `app`.`t2`',
      'ALTER TABLE `app`.`t2` ADD FULLTEXT INDEX `f2` (`t`)'
    ])
    expect(plan.warnings.at(-1)).toContain('cannot undo a finished one')
  })

  it('re-adds a foreign key under a dropped name in a second statement', () => {
    const f = { ...newConstraint('n1', 'f'), name: 'F', columns: [key(d, 'a')], refTable: 'x', refColumns: ['id'], onDelete: 'c' as const }
    const draft = { ...d, constraints: [{ ...d.constraints[0], dropped: true }, f] }
    expect(sqlOf(d, draft)).toEqual([
      'ALTER TABLE `app`.`t` DROP FOREIGN KEY `f`',
      'ALTER TABLE `app`.`t` ADD CONSTRAINT `F` FOREIGN KEY (`a`) REFERENCES `app`.`x` (`id`) ON DELETE CASCADE'
    ])
    const other = { ...draft, constraints: [draft.constraints[0], { ...f, name: 'g' }] }
    expect(sqlOf(d, other)).toHaveLength(1)
  })
})

describe('planMysqlDesign: a new table', () => {
  it('writes one CREATE TABLE with everything in it', () => {
    const t: TableDesign = { ...emptyTable('app'), name: 'orders', comment: "Tom's" }
    t.columns = [
      { ...newColumn('n1'), name: 'id', type: 'bigint', identity: 'd', nullable: false },
      { ...newColumn('n2'), name: 'item', type: 'int', nullable: false, defaultExpr: '0' },
      { ...newColumn('n3'), name: 'at', type: 'datetime', defaultExpr: 'CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP', comment: 'when' }
    ]
    t.constraints = [
      { ...newConstraint('n4', 'p'), columns: ['n1'] },
      { ...newConstraint('n5', 'c'), name: 'ck', check: 'item >= 0' },
      { ...newConstraint('n6', 'f'), columns: ['n2'], refSchema: 'app', refTable: 'items', refColumns: ['id'] }
    ]
    t.indexes = [{ ...newIndex('n7'), name: 'by_item', columns: ['n2', 'n3'] }]
    const plan = planMysqlDesign(null, t)
    expect(plan.errors).toEqual([])
    expect(plan.statements.map((s) => s.sql)).toEqual([
      [
        'CREATE TABLE `app`.`orders` (',
        '  `id` bigint NOT NULL AUTO_INCREMENT,',
        '  `item` int NOT NULL DEFAULT 0,',
        "  `at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT 'when',",
        '  PRIMARY KEY (`id`),',
        '  INDEX `by_item` (`item`, `at`),',
        '  CONSTRAINT `ck` CHECK (item >= 0),',
        '  FOREIGN KEY (`item`) REFERENCES `app`.`items` (`id`)',
        ") COMMENT = 'Tom''s'"
      ].join('\n')
    ])
    expect(mysqlPlanAsScript(plan)).not.toMatch(/BEGIN|COMMIT;/)
  })

  it('suggests names MySQL takes', () => {
    const t = { ...emptyTable('app'), name: 'x'.repeat(70) }
    expect(suggestName(t, 'p', [], 'mysql')).toBe('')
    expect(suggestName(t, 'i', [], 'mysql')).toHaveLength(64)
  })
})

describe('assessDesign with a combined ALTER', () => {
  const protection = { confirmDangerous: true, blockDestructiveDDL: false } as never
  const d = simple('  `a` int DEFAULT NULL,\n  `b` int DEFAULT NULL,\n  KEY `k` (`b`)')
  const draft = { ...edit(edit(d, 'a', { dropped: true }), 'b', { type: 'text' }), indexes: [{ ...d.indexes[0], dropped: true }] }
  const ctx = { dialect: 'mysql' as const, readOnly: false, production: false, protection }

  it('names every dangerous part', () => {
    const v = assessDesign(planMysqlDesign(d, draft), ctx)
    expect(v.action).toBe('confirm')
    expect(v.action === 'confirm' && v.flagged.map((f) => f.reason)).toEqual([
      'drops the index "k"; drops the column "a" and its data; changes the type of "b" from int to text'
    ])
  })

  it('keeps the block on dropped columns, and lets harmless changes run', () => {
    expect(assessDesign(planMysqlDesign(d, draft), { ...ctx, protection: { ...(protection as object), blockDestructiveDDL: true } as never }).action).toBe('block')
    expect(assessDesign(planMysqlDesign(d, edit(d, 'a', { comment: 'x' })), ctx).action).toBe('run')
  })
})
