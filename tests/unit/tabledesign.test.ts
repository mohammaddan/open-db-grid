import { describe, expect, it } from 'vitest'
import {
  assessDesign,
  designFingerprint,
  newColumn,
  newConstraint,
  newIndex,
  planAsScript,
  planDesign,
  type DesignColumn,
  type TableDesign
} from '@shared/design/tableDesign'
import type { ProtectionSettings } from '@shared/models/settings'

const col = (attnum: number, name: string, type: string, extra: Partial<DesignColumn> = {}): DesignColumn => ({
  ...newColumn('a' + attnum),
  name,
  type,
  ...extra
})

function orders(): TableDesign {
  return {
    schema: 'public',
    originalName: 'orders',
    name: 'orders',
    comment: '',
    estimatedRows: 5000,
    columns: [
      col(1, 'id', 'integer', { nullable: false, defaultExpr: "nextval('orders_id_seq'::regclass)" }),
      col(2, 'customer_id', 'integer'),
      col(3, 'total', 'numeric(10,2)', { defaultExpr: '0' }),
      col(4, 'note', 'text')
    ],
    constraints: [
      { ...newConstraint('c:orders_pkey', 'p'), originalName: 'orders_pkey', name: 'orders_pkey', columns: ['a1'], definition: 'PRIMARY KEY (id)' },
      {
        ...newConstraint('c:orders_customer_id_fkey', 'f'),
        originalName: 'orders_customer_id_fkey',
        name: 'orders_customer_id_fkey',
        columns: ['a2'],
        definition: 'FOREIGN KEY (customer_id) REFERENCES customers(id)'
      }
    ],
    indexes: [
      { ...newIndex('i:orders_note_idx'), originalName: 'orders_note_idx', name: 'orders_note_idx', columns: ['a4'], definition: 'CREATE INDEX …' }
    ]
  }
}
const clone = (d: TableDesign): TableDesign => structuredClone(d)
const sqls = (d: TableDesign, orig = orders()): string[] => planDesign(orig, d).statements.map((s) => s.sql)

const protection = (p: Partial<ProtectionSettings> = {}): ProtectionSettings => ({
  confirmDangerous: true,
  blockDestructiveDDL: false,
  ...p
})

describe('table designer: changes', () => {
  it('no edits, no statements', () => {
    const plan = planDesign(orders(), orders())
    expect(plan.statements).toEqual([])
    expect(plan.after).toEqual([])
    expect(plan.errors).toEqual([])
  })

  it('a renamed and retyped column is renamed, never dropped', () => {
    const d = clone(orders())
    d.columns[2].name = 'amount'
    d.columns[2].type = 'numeric(12,2)'
    const out = sqls(d)
    expect(out.join('\n')).not.toMatch(/DROP COLUMN|ADD COLUMN/)
    expect(out).toEqual([
      'ALTER TABLE "public"."orders" RENAME COLUMN "total" TO "amount"',
      // the old default comes off around the type change and goes back on
      'ALTER TABLE "public"."orders" ALTER COLUMN "amount" DROP DEFAULT',
      'ALTER TABLE "public"."orders" ALTER COLUMN "amount" TYPE numeric(12,2)',
      'ALTER TABLE "public"."orders" ALTER COLUMN "amount" SET DEFAULT 0'
    ])
  })

  it('swapping two column names goes through a temporary name', () => {
    const d = clone(orders())
    d.columns[1].name = 'note'
    d.columns[3].name = 'customer_id'
    const out = sqls(d)
    expect(out).toHaveLength(3)
    expect(out[0]).toMatch(/RENAME COLUMN "customer_id" TO "odg_tmp_1_customer_id"/)
    expect(out[1]).toMatch(/RENAME COLUMN "note" TO "customer_id"/)
    expect(out[2]).toMatch(/RENAME COLUMN "odg_tmp_1_customer_id" TO "note"/)
  })

  it('dropping a column drops what uses it first, and a new column may take its name', () => {
    const d = clone(orders())
    d.columns[3].dropped = true
    d.columns.push({ ...newColumn('n1'), name: 'note', type: 'varchar(200)' })
    const plan = planDesign(orders(), d)
    expect(plan.statements.map((s) => s.sql)).toEqual([
      'DROP INDEX "public"."orders_note_idx"',
      'ALTER TABLE "public"."orders" DROP COLUMN "note"',
      'ALTER TABLE "public"."orders" ADD COLUMN "note" varchar(200)'
    ])
    expect(plan.warnings[0]).toMatch(/Dropped with their columns: orders_note_idx/)
  })

  it('orders the whole change safely', () => {
    const d = clone(orders())
    d.name = 'purchase'
    d.comment = "Customer's orders"
    d.constraints[1].dropped = true
    d.columns[1].nullable = false
    d.columns[3].comment = 'free text'
    d.columns.push({ ...newColumn('n1'), name: 'code', type: 'text', nullable: false, defaultExpr: "''" })
    d.constraints.push({ ...newConstraint('n2', 'u'), name: 'purchase_code_key', columns: ['n1'] })
    d.constraints.push({
      ...newConstraint('n3', 'f'),
      name: 'purchase_customer_fkey',
      columns: ['a2'],
      refSchema: 'public',
      refTable: 'customers',
      refColumns: ['id'],
      onDelete: 'c',
      notValid: true
    })
    d.indexes.push({ ...newIndex('n4'), name: 'purchase_total_idx', columns: ['a3'], where: 'total > 0', concurrently: true })
    const plan = planDesign(orders(), d)
    expect(plan.errors).toEqual([])
    expect(plan.statements.map((s) => s.op)).toEqual([
      'drop-constraint',
      'add-column',
      'set-not-null',
      'comment',
      'comment',
      'add-constraint',
      'add-foreign-key',
      'rename-table'
    ])
    const out = plan.statements.map((s) => s.sql)
    expect(out[3]).toBe(`COMMENT ON COLUMN "public"."orders"."note" IS 'free text'`)
    expect(out[4]).toBe(`COMMENT ON TABLE "public"."orders" IS 'Customer''s orders'`)
    expect(out[6]).toBe(
      'ALTER TABLE "public"."orders" ADD CONSTRAINT "purchase_customer_fkey" FOREIGN KEY ("customer_id") REFERENCES "public"."customers" ("id") ON DELETE CASCADE NOT VALID'
    )
    expect(out[7]).toBe('ALTER TABLE "public"."orders" RENAME TO "purchase"')
    // after the commit, under the new name
    expect(plan.after.map((s) => s.sql)).toEqual([
      'CREATE INDEX CONCURRENTLY "purchase_total_idx" ON "public"."purchase" ("total") WHERE total > 0',
      'ALTER TABLE "public"."purchase" VALIDATE CONSTRAINT "purchase_customer_fkey"'
    ])
    expect(plan.warnings.some((w) => /NOT NULL on "customer_id"/.test(w))).toBe(true)
    expect(planAsScript(plan)).toMatch(/^BEGIN;[\s\S]*COMMIT;\n\n-- run after the commit[\s\S]*CONCURRENTLY/)
    // inside the user's transaction: no COMMIT that would end their other work
    expect(planAsScript(plan, true)).not.toMatch(/BEGIN|COMMIT/)
  })

  it('renames constraints and indexes, and USING goes with a type change', () => {
    const d = clone(orders())
    d.constraints[0].name = 'orders_pk'
    d.indexes[0].name = 'orders_note_i'
    d.columns[3].type = 'jsonb'
    d.columns[3].using = 'to_jsonb(note)'
    expect(sqls(d)).toEqual([
      'ALTER TABLE "public"."orders" RENAME CONSTRAINT "orders_pkey" TO "orders_pk"',
      'ALTER INDEX "public"."orders_note_idx" RENAME TO "orders_note_i"',
      'ALTER TABLE "public"."orders" ALTER COLUMN "note" TYPE jsonb USING to_jsonb(note)'
    ])
  })

  it('a table with rows of unknown count still gets lock warnings, without a count', () => {
    const o = orders()
    o.estimatedRows = -1
    const d = clone(o)
    d.indexes.push({ ...newIndex('n1'), name: 'x_idx', columns: ['a2'] })
    expect(planDesign(o, d).warnings).toEqual(['Building index "x_idx" blocks writes to the table until it is done.'])
  })

  it('names with quotes and capitals are quoted', () => {
    const d = clone(orders())
    d.columns[3].name = 'My "Note"'
    expect(sqls(d)).toEqual(['ALTER TABLE "public"."orders" RENAME COLUMN "note" TO "My ""Note"""'])
  })

  it('reports what cannot be applied', () => {
    const d = clone(orders())
    d.columns[1].name = 'note'
    d.columns.push({ ...newColumn('n1'), name: '', type: '' })
    d.constraints.push({ ...newConstraint('n2', 'p'), columns: ['a2'] })
    d.constraints.push({ ...newConstraint('n3', 'f'), name: 'x_fkey', columns: ['a2', 'a3'], refTable: 't', refColumns: ['id'] })
    d.indexes.push({ ...newIndex('n4'), concurrently: true, columns: ['a1'] })
    const { errors } = planDesign(orders(), d)
    expect(errors).toEqual([
      'Two columns are named "note".',
      'Every column needs a name.',
      'Every column needs a type.',
      'A table can have only one primary key.',
      '"x_fkey" needs as many referenced columns as columns (2).',
      'An index built concurrently needs a name.'
    ])
  })
})

describe('table designer: new table', () => {
  it('creates the table with its keys, comments and indexes', () => {
    const d: TableDesign = {
      schema: 'app',
      name: 'Tags',
      comment: 'labels',
      estimatedRows: 0,
      columns: [
        { ...newColumn('n1'), name: 'id', type: 'bigint', identity: 'a', nullable: false },
        { ...newColumn('n2'), name: 'label', type: 'text', nullable: false, comment: 'shown name' },
        { ...newColumn('n3'), name: 'parent', type: 'bigint' }
      ],
      constraints: [
        { ...newConstraint('n4', 'p'), name: 'tags_pkey', columns: ['n1'] },
        { ...newConstraint('n5', 'c'), name: '', check: 'length(label) > 0' },
        { ...newConstraint('n6', 'f'), name: 'tags_parent_fkey', columns: ['n3'], refSchema: 'app', refTable: 'Tags', refColumns: ['id'], onDelete: 'n' }
      ],
      indexes: [{ ...newIndex('n7'), name: 'tags_label_idx', columns: ['n2'], unique: true, method: 'hash' }]
    }
    const plan = planDesign(null, d)
    expect(plan.errors).toEqual([])
    expect(plan.statements.map((s) => s.sql)).toEqual([
      `CREATE TABLE "app"."Tags" (
  "id" bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
  "label" text NOT NULL,
  "parent" bigint,
  CONSTRAINT "tags_pkey" PRIMARY KEY ("id"),
  CHECK (length(label) > 0),
  CONSTRAINT "tags_parent_fkey" FOREIGN KEY ("parent") REFERENCES "app"."Tags" ("id") ON DELETE SET NULL
)`,
      `COMMENT ON TABLE "app"."Tags" IS 'labels'`,
      `COMMENT ON COLUMN "app"."Tags"."label" IS 'shown name'`,
      'CREATE UNIQUE INDEX "tags_label_idx" ON "app"."Tags" USING hash ("label")'
    ])
  })

  it('needs a name and a column', () => {
    expect(planDesign(null, { schema: 'public', name: '', comment: '', estimatedRows: 0, columns: [], constraints: [], indexes: [] }).errors).toEqual([
      'The table needs a name.',
      'Add at least one column.'
    ])
  })
})

describe('table designer: safety and staleness', () => {
  const drop = (i: number) => (): ReturnType<typeof planDesign> => {
    const d = clone(orders())
    d.columns[i].dropped = true
    return planDesign(orders(), d)
  }
  const dropNote = drop(3) // takes its index along
  const dropTotal = drop(2)

  it('read-only connections are blocked', () => {
    const v = assessDesign(dropNote(), { readOnly: true, production: false, protection: protection() })
    expect(v.action).toBe('block')
  })

  it('"Block DROP and TRUNCATE" blocks dropping a column', () => {
    const v = assessDesign(dropTotal(), { readOnly: false, production: false, protection: protection({ blockDestructiveDDL: true }) })
    expect(v.action === 'block' && v.reason).toMatch(/Dropping a column is blocked/)
  })

  it('drops and type changes ask first; harmless changes do not', () => {
    const v = assessDesign(dropNote(), { readOnly: false, production: false, protection: protection() })
    expect(v.action === 'confirm' && v.flagged.map((f) => f.reason)).toEqual(['DROP cannot be undone', 'drops a column and its data'])
    const d = clone(orders())
    d.columns[3].comment = 'x'
    expect(assessDesign(planDesign(orders(), d), { readOnly: false, production: false, protection: protection() }).action).toBe('run')
    // production asks for everything
    expect(assessDesign(planDesign(orders(), d), { readOnly: false, production: true, protection: protection() }).action).toBe('confirm')
  })

  it('the fingerprint changes when the table changes', () => {
    const a = orders()
    const b = orders()
    expect(designFingerprint(a)).toBe(designFingerprint(b))
    b.columns[1].type = 'bigint'
    expect(designFingerprint(a)).not.toBe(designFingerprint(b))
    const c = orders()
    c.indexes = []
    expect(designFingerprint(a)).not.toBe(designFingerprint(c))
  })
})
