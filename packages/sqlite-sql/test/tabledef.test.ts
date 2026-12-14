import { describe, expect, it } from 'vitest'
import {
  constraintEntries,
  readTableDefinition,
  withCreatedName,
  withCreatedSchema,
  withOnTable,
  writeCreateTable,
  writeReference,
} from '../src/index.ts'

const SQL = `CREATE TABLE "main"."orders" (
  id INTEGER PRIMARY KEY DESC ON CONFLICT ROLLBACK AUTOINCREMENT,
  customer_id INT NOT NULL CONSTRAINT to_customer REFERENCES "customers" (id) ON DELETE CASCADE ON UPDATE SET NULL DEFERRABLE INITIALLY DEFERRED,
  code VARCHAR ( 10 ) COLLATE NOCASE UNIQUE ON CONFLICT IGNORE DEFAULT 'a,b',
  net REAL DEFAULT -1.5 CHECK (net >= 0 /* a ) in a comment */),
  tax DEFAULT (round(net * 0.2, 2)),
  gross GENERATED ALWAYS AS (net + tax) STORED,
  [label] TEXT AS (code || ',' || id),
  parent REFERENCES orders,
  note, -- trailing
  CONSTRAINT "sane" CHECK (tax <= net),
  UNIQUE (code, customer_id DESC),
  FOREIGN KEY (parent, code) REFERENCES orders (id, code) MATCH SIMPLE ON DELETE RESTRICT NOT DEFERRABLE,
  PRIMARY KEY (id AUTOINCREMENT)
) WITHOUT ROWID, STRICT`

describe('readTableDefinition', () => {
  const def = readTableDefinition(SQL)
  if (def === null) throw new Error('not read')

  it('reads the name and the options', () => {
    expect(def).toMatchObject({
      schema: 'main',
      name: 'orders',
      temporary: false,
      withoutRowid: true,
      strict: true,
    })
  })

  it('keeps every column as written, with what each clause says', () => {
    expect(def.columns.map((c) => [c.name, c.type])).toEqual([
      ['id', 'INTEGER'],
      ['customer_id', 'INT'],
      ['code', 'VARCHAR ( 10 )'],
      ['net', 'REAL'],
      ['tax', ''],
      ['gross', ''],
      ['label', 'TEXT'],
      ['parent', ''],
      ['note', ''],
    ])
    expect(def.columns[0]?.clauses).toEqual([
      {
        kind: 'primary',
        name: null,
        text: 'PRIMARY KEY DESC ON CONFLICT ROLLBACK AUTOINCREMENT',
        descending: true,
        autoincrement: true,
      },
    ])
    expect(def.columns[1]?.clauses.map((c) => [c.kind, c.name, c.text])).toEqual([
      ['notnull', null, 'NOT NULL'],
      [
        'references',
        'to_customer',
        'CONSTRAINT to_customer REFERENCES "customers" (id) ON DELETE CASCADE ON UPDATE SET NULL DEFERRABLE INITIALLY DEFERRED',
      ],
    ])
    expect(def.columns[1]?.clauses[1]).toMatchObject({
      references: {
        table: 'customers',
        columns: ['id'],
        onDelete: 'CASCADE',
        onUpdate: 'SET NULL',
        deferrable: 'deferred',
      },
    })
    expect(def.columns[2]?.clauses.map((c) => c.text)).toEqual([
      'COLLATE NOCASE',
      'UNIQUE ON CONFLICT IGNORE',
      "DEFAULT 'a,b'",
    ])
    expect(def.columns[3]?.clauses).toMatchObject([
      { kind: 'default', value: '-1.5' },
      { kind: 'check', expression: 'net >= 0 /* a ) in a comment */' },
    ])
    expect(def.columns[4]?.clauses).toMatchObject([{ kind: 'default', value: '(round(net * 0.2, 2))' }])
    expect(def.columns[5]?.clauses).toMatchObject([
      { kind: 'generated', expression: 'net + tax', stored: true },
    ])
    expect(def.columns[6]?.clauses).toMatchObject([
      { kind: 'generated', expression: "code || ',' || id", stored: false },
    ])
    expect(def.columns[7]?.clauses).toMatchObject([
      { kind: 'references', references: { table: 'orders', columns: null, deferrable: '' } },
    ])
    expect(def.columns[8]).toMatchObject({ clauses: [], text: 'note' })
    // every piece is the text between its commas, word for word
    for (const c of def.columns) expect(SQL).toContain(c.text)
  })

  it('reads the table constraints', () => {
    expect(def.constraints.map((c) => [c.name, c.type, c.columns, c.body])).toEqual([
      ['sane', 'check', [], 'CHECK (tax <= net)'],
      [null, 'unique', ['code', 'customer_id'], 'UNIQUE (code, customer_id DESC)'],
      [
        null,
        'foreign',
        ['parent', 'code'],
        'FOREIGN KEY (parent, code) REFERENCES orders (id, code) MATCH SIMPLE ON DELETE RESTRICT NOT DEFERRABLE',
      ],
      [null, 'primary', ['id'], 'PRIMARY KEY (id AUTOINCREMENT)'],
    ])
    expect(def.constraints[0]?.expression).toBe('tax <= net')
    expect(def.constraints[2]?.references).toEqual({
      table: 'orders',
      columns: ['id', 'code'],
      onUpdate: 'NO ACTION',
      onDelete: 'RESTRICT',
      deferrable: '',
      match: 'SIMPLE',
    })
    expect(def.constraints[3]?.autoincrement).toBe(true)
  })

  it('writes the same table from its pieces', () => {
    const again = writeCreateTable(
      '"x"',
      [...def.columns.map((c) => c.text), ...def.constraints.map((c) => c.text)],
      def,
    )
    expect(again.endsWith(') WITHOUT ROWID, STRICT')).toBe(true)
    const back = readTableDefinition(again)
    expect(back?.columns).toEqual(def.columns)
    expect(back?.constraints).toEqual(def.constraints)
  })

  it('gives every constraint a name, its own or one made from the table and its columns', () => {
    expect(constraintEntries(def).map((e) => [e.name, e.given, e.type, e.definition])).toEqual([
      [
        'to_customer',
        true,
        'foreign',
        'FOREIGN KEY ("customer_id") REFERENCES "customers" (id) ON DELETE CASCADE ON UPDATE SET NULL DEFERRABLE INITIALLY DEFERRED',
      ],
      ['orders_parent_fkey', false, 'foreign', 'FOREIGN KEY ("parent") REFERENCES orders'],
      ['sane', true, 'check', 'CHECK (tax <= net)'],
      ['orders_code_customer_id_key', false, 'unique', 'UNIQUE (code, customer_id DESC)'],
      [
        'orders_parent_code_fkey',
        false,
        'foreign',
        'FOREIGN KEY (parent, code) REFERENCES orders (id, code) MATCH SIMPLE ON DELETE RESTRICT NOT DEFERRABLE',
      ],
      ['orders_pkey', false, 'primary', 'PRIMARY KEY (id AUTOINCREMENT)'],
    ])
  })

  it('tells made names apart, from each other and from the names that were given', () => {
    const d = readTableDefinition(
      'CREATE TABLE t (a, b, CHECK (a), CHECK (b), CONSTRAINT t_check2 CHECK (1), UNIQUE (a), UNIQUE (a))',
    )
    if (d === null) throw new Error('not read')
    expect(constraintEntries(d).map((e) => e.name)).toEqual([
      't_check',
      't_check3',
      't_check2',
      't_a_key',
      't_a_key2',
    ])
  })

  it('is null for what is no list of columns', () => {
    for (const sql of [
      'CREATE VIRTUAL TABLE d USING fts5(body)',
      'CREATE TABLE t AS SELECT 1',
      'CREATE INDEX i ON t (a)',
      'CREATE TABLE t (a',
      'CREATE TABLE t ()',
      'CREATE TABLE t (a,, b)',
      '',
    ])
      expect(readTableDefinition(sql), sql).toBeNull()
  })

  it('reads a column named like a keyword when it is quoted, and a temporary table', () => {
    const d = readTableDefinition(
      'CREATE TEMP TABLE IF NOT EXISTS "t" ("check" INT, "primary" TEXT, `unique`)',
    )
    expect(d?.temporary).toBe(true)
    expect(d?.columns.map((c) => c.name)).toEqual(['check', 'primary', 'unique'])
  })
})

describe('writeReference', () => {
  it('writes only what is not the default', () => {
    const base = {
      table: 'p t',
      columns: null,
      onUpdate: 'NO ACTION',
      onDelete: 'NO ACTION',
      deferrable: '',
      match: null,
    } as const
    expect(writeReference(base)).toBe('REFERENCES "p t"')
    expect(
      writeReference({
        ...base,
        columns: ['a', 'b"c'],
        onUpdate: 'CASCADE',
        onDelete: 'SET DEFAULT',
        deferrable: 'deferred',
      }),
    ).toBe(
      'REFERENCES "p t" ("a", "b""c") ON UPDATE CASCADE ON DELETE SET DEFAULT DEFERRABLE INITIALLY DEFERRED',
    )
  })
})

describe('stored statements under another name', () => {
  it('writes the created name, with or without a schema before it', () => {
    expect(withCreatedName('CREATE TABLE t (a)', '"s"."n"')).toBe('CREATE TABLE "s"."n" (a)')
    expect(withCreatedName('create unique index if not exists main . "i x" on t (a)', '"aux"."j"')).toBe(
      'create unique index if not exists "aux"."j" on t (a)',
    )
    expect(withCreatedName('CREATE TEMP TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END', '"x"')).toBe(
      'CREATE TEMP TRIGGER "x" AFTER INSERT ON t BEGIN SELECT 1; END',
    )
    expect(withCreatedName('SELECT 1', '"x"')).toBeNull()
  })

  it('writes a schema before the name as it was spelt', () => {
    expect(withCreatedSchema('CREATE INDEX [my idx] ON t (a)', '"main"')).toBe(
      'CREATE INDEX "main".[my idx] ON t (a)',
    )
    expect(withCreatedSchema('CREATE VIEW temp.v AS SELECT 1', '"aux"')).toBe(
      'CREATE VIEW "aux".v AS SELECT 1',
    )
    expect(withCreatedSchema('DROP TABLE t', '"main"')).toBeNull()
  })

  it('writes the table after ON', () => {
    expect(withOnTable('CREATE INDEX i ON t (a) WHERE a > 0', '"other"')).toBe(
      'CREATE INDEX i ON "other" (a) WHERE a > 0',
    )
    expect(
      withOnTable('CREATE TRIGGER tr AFTER UPDATE OF a, b ON "t" WHEN 1 BEGIN SELECT 1; END', '"n"'),
    ).toBe('CREATE TRIGGER tr AFTER UPDATE OF a, b ON "n" WHEN 1 BEGIN SELECT 1; END')
    expect(withOnTable('CREATE TABLE t (a)', '"n"')).toBeNull()
  })
})
