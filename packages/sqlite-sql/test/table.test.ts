import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { indexCondition, indexTerms, parseCreateTable, parseTriggerHead } from '../src/index.ts'

const TABLES = [
  `CREATE TABLE plain (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL DEFAULT 'x, y' COLLATE NOCASE, n NUMERIC(10, 2) DEFAULT (1 + 2), u UNIQUE)`,
  `CREATE TABLE "we ird" ([a b] VARCHAR(20) CONSTRAINT pos CHECK ("a b" <> ')' AND length([a b]) > 0), \`c\` DOUBLE PRECISION DEFAULT -1.5, d, CHECK (d IS NULL OR d > 0), CONSTRAINT named CHECK (d <> 5))`,
  'CREATE TABLE child (a INT, b INT REFERENCES plain ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED, c INT, CONSTRAINT fk FOREIGN KEY (a, c) REFERENCES pair (x, y) ON UPDATE SET NULL ON DELETE NO ACTION, FOREIGN KEY (c) REFERENCES plain (id) NOT DEFERRABLE INITIALLY DEFERRED)',
  `CREATE TABLE pair (x INT, y INT, z TEXT GENERATED ALWAYS AS (x || ',' || y) STORED, w INT AS (x + y), v INT AS (x * (y + 1)) VIRTUAL NOT NULL, PRIMARY KEY (x, y DESC)) WITHOUT ROWID, STRICT`,
  'CREATE TABLE strict_one (a INTEGER PRIMARY KEY DESC, b ANY, c BLOB NOT NULL ON CONFLICT REPLACE) STRICT',
  'CREATE TABLE /* c */ main.cm -- d\n(a /* type? */ INT, -- note\n b TEXT)',
]

describe('CREATE TABLE as text', () => {
  it('agrees with what SQLite reports of the same statement', () => {
    const db = new DatabaseSync(':memory:')
    try {
      for (const sql of TABLES) {
        db.exec(sql)
        const parsed = parseCreateTable(sql)
        if (parsed === null) throw new Error(`not parsed: ${sql}`)
        const info = db.prepare('SELECT * FROM pragma_table_xinfo(?)').all(parsed.name) as {
          name: string
          type: string
          notnull: number
          pk: number
          hidden: number
        }[]
        expect(
          parsed.columns.map((c) => c.name),
          sql,
        ).toEqual(info.map((c) => c.name))
        for (const [i, c] of parsed.columns.entries()) {
          const row = info[i]
          if (row === undefined) throw new Error('column')
          // SQLite drops GENERATED ALWAYS from the type it reports
          expect(c.type.toUpperCase(), `${parsed.name}.${c.name}`).toBe(row.type.toUpperCase())
          expect(c.generated !== null, `${parsed.name}.${c.name}`).toBe(row.hidden === 2 || row.hidden === 3)
          if (c.generated !== null) expect(c.generated.stored).toBe(row.hidden === 3)
          expect(c.primaryKey || (parsed.primaryKey ?? []).includes(c.name)).toBe(row.pk > 0)
        }
        const list = db.prepare('SELECT * FROM pragma_table_list(?)').get(parsed.name) as {
          wr: number
          strict: number
        }
        expect([parsed.withoutRowid, parsed.strict], sql).toEqual([list.wr === 1, list.strict === 1])
        const fks = db.prepare('SELECT DISTINCT id, "table" FROM pragma_foreign_key_list(?)').all(parsed.name)
        expect(parsed.foreignKeys.length, sql).toBe(fks.length)
      }
    } finally {
      db.close()
    }
  })

  it('reads what no pragma reports', () => {
    const plain = parseCreateTable(TABLES[0] as string)
    expect(plain?.autoincrement).toBe(true)
    expect(plain?.columns[0]).toMatchObject({ primaryKey: true, autoincrement: true })
    expect(plain?.columns[1]).toMatchObject({ notNull: true, collation: 'NOCASE' })
    expect(plain?.columns[3]).toMatchObject({ name: 'u', type: '', unique: true })
    const weird = parseCreateTable(TABLES[1] as string)
    expect(weird?.name).toBe('we ird')
    expect(weird?.checks).toEqual([
      { name: 'pos', expression: `"a b" <> ')' AND length([a b]) > 0` },
      { name: null, expression: 'd IS NULL OR d > 0' },
      { name: 'named', expression: 'd <> 5' },
    ])
    const child = parseCreateTable(TABLES[2] as string)
    expect(child?.foreignKeys).toEqual([
      { name: null, columns: ['b'], table: 'plain', targetColumns: null, deferred: true },
      { name: 'fk', columns: ['a', 'c'], table: 'pair', targetColumns: ['x', 'y'], deferred: false },
      { name: null, columns: ['c'], table: 'plain', targetColumns: ['id'], deferred: false },
    ])
    const pair = parseCreateTable(TABLES[3] as string)
    expect(pair?.primaryKey).toEqual(['x', 'y'])
    expect(pair?.columns.map((c) => c.generated)).toEqual([
      null,
      null,
      { expression: "x || ',' || y", stored: true },
      { expression: 'x + y', stored: false },
      { expression: 'x * (y + 1)', stored: false },
    ])
    expect(pair?.columns[4]?.notNull).toBe(true)
    expect(parseCreateTable(TABLES[5] as string)).toMatchObject({ schema: 'main', name: 'cm' })
    expect(parseCreateTable('CREATE TEMP TABLE IF NOT EXISTS t (a)')).toMatchObject({
      temporary: true,
      name: 't',
    })
  })

  it('is none for anything else', () => {
    expect(parseCreateTable('CREATE TABLE t AS SELECT 1')).toBeNull()
    expect(parseCreateTable('CREATE VIRTUAL TABLE v USING fts5(a)')).toBeNull()
    expect(parseCreateTable('CREATE VIEW v AS SELECT 1')).toBeNull()
    expect(parseCreateTable('')).toBeNull()
  })
})

describe('triggers and indexes as text', () => {
  it('reads when a trigger fires', () => {
    expect(parseTriggerHead('CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END')).toEqual({
      name: 'tr',
      timing: 'after',
      event: 'insert',
      columns: null,
      table: 't',
    })
    expect(
      parseTriggerHead(
        'CREATE TEMP TRIGGER IF NOT EXISTS main."t r" INSTEAD OF UPDATE OF a, "b c" ON main.v BEGIN SELECT 1; END',
      ),
    ).toEqual({ name: 't r', timing: 'instead of', event: 'update', columns: ['a', 'b c'], table: 'v' })
    expect(parseTriggerHead('CREATE TRIGGER d DELETE ON [t] WHEN old.a > 1 BEGIN SELECT 1; END')).toEqual({
      name: 'd',
      timing: 'before',
      event: 'delete',
      columns: null,
      table: 't',
    })
    expect(parseTriggerHead('CREATE TABLE t(a)')).toBeNull()
  })

  it('reads the condition of a partial index', () => {
    expect(indexCondition('CREATE INDEX i ON t (a, (b + 1)) WHERE a > 0 AND b IS NOT NULL;')).toBe(
      'a > 0 AND b IS NOT NULL',
    )
    expect(indexCondition('CREATE UNIQUE INDEX i ON t (a)')).toBeNull()
    expect(indexCondition("CREATE INDEX i ON t (a) WHERE b = 'where'")).toBe("b = 'where'")
  })

  it('reads the terms of an index, expressions as written', () => {
    expect(indexTerms('CREATE INDEX i ON t (a, (b + 1), lower(c) COLLATE NOCASE DESC) WHERE a > 0')).toEqual([
      'a',
      '(b + 1)',
      'lower(c) COLLATE NOCASE DESC',
    ])
    expect(indexTerms('CREATE UNIQUE INDEX IF NOT EXISTS "s"."i" ON "t" ( "a,b" )')).toEqual(['"a,b"'])
    expect(indexTerms("CREATE INDEX i ON t (substr(a, 1, 2), 'on')")).toEqual(['substr(a, 1, 2)', "'on'"])
    expect(indexTerms('CREATE TABLE t (a)')).toBeNull()
  })
})
