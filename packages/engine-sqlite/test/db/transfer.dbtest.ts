import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import type { ObjectRef, ResultItem } from '@bettermyadmin/engine-api'
import type { Engine, NativeDumpPort, Session } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSqliteEngine } from '../../src/server/index.ts'
import { collect, inDatabase, request, run, script, workspace } from './support.ts'

/**
 * The transfer port (`nativeDump`): the script of a database or of some of its tables, loaded back
 * by the engine and by SQLite itself into the same contents; scripts loaded all or nothing; CSV in
 * and out; and a copy of the whole file. On a file that is read-only for the person, nothing loads.
 */
const ws = workspace('transfer')
const SERVER = {
  index: 1,
  engine: 'sqlite',
  sqlite_directories: [
    { path: ws.path('rw'), read_only: false, allow: { write: '*' } },
    { path: ws.path('ro'), name: 'ro', read_only: true },
  ],
}

let engine: Engine
let port: NativeDumpPort
const sessions: Session[] = []

async function open(database: string): Promise<Session> {
  const s = await engine.connector.openDedicated(request(SERVER, inDatabase(database)))
  sessions.push(s)
  return s
}

const ref = (database: string, ...rest: [string, string][]): ObjectRef => ({
  server: 1,
  path: [{ kind: 'database', name: database }, ...rest.map(([kind, name]) => ({ kind, name }))],
})
const table = (database: string, name: string) => ref(database, ['schema', 'main'], ['table', name])

async function dumpOf(database: string, objects: ObjectRef[] = [], options: Record<string, string> = {}) {
  const s = await open(database)
  let out = ''
  await port.export(
    s,
    { objects, options },
    {
      write: async (c) => {
        out += String(c)
      },
    },
  )
  return out
}

async function* bytesOf(text: string | Uint8Array): AsyncIterable<Uint8Array> {
  const all = typeof text === 'string' ? new TextEncoder().encode(text) : text
  // in small pieces: a character may be cut between two of them
  for (let i = 0; i < all.length; i += 7) yield all.subarray(i, i + 7)
}

async function load(
  database: string,
  text: string,
  options: Record<string, string> = {},
  onError?: 'stop' | 'continue',
) {
  const s = await open(database)
  return collect(
    port.import(s, bytesOf(text), {
      scope: ref(database),
      options,
      ...(onError !== undefined ? { onError } : {}),
    }),
  )
}

/** Every row of every table of a file, as SQLite returns it: the class of each value counts. */
function contents(file: string): Record<string, unknown[]> {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const out: Record<string, unknown[]> = {}
    const names = db
      .prepare(
        `SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_stat%' AND name NOT LIKE 'ft_%' ORDER BY name`,
      )
      .all() as { name: string }[]
    for (const { name } of names) {
      const q = `"${name.replace(/"/g, '""')}"`
      const { n } = db.prepare('SELECT count(*) AS n FROM pragma_table_info(?)').get(name) as { n: number }
      const order = Array.from({ length: n }, (_, i) => i + 1).join(', ')
      const st = db.prepare(`SELECT * FROM ${q} ORDER BY ${order}`)
      st.setReadBigInts(true)
      out[name] = st.all().map((r) => Object.entries(r).map(([k, v]) => [k, v, typeof v]))
    }
    out.schema = db
      .prepare(
        `SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`,
      )
      .all()
    out.pragmas = [db.prepare('PRAGMA user_version').get(), db.prepare('PRAGMA application_id').get()]
    out.fts = db.prepare(`SELECT rowid, body FROM ft WHERE ft MATCH 'quick' ORDER BY rowid`).all()
    return out
  } finally {
    db.close()
  }
}

const SOURCE = [
  'PRAGMA foreign_keys = OFF',
  `CREATE TABLE "odd ""name""" (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL,
     price REAL, data BLOB, total REAL GENERATED ALWAYS AS (price * 2) STORED, v INTEGER AS (id + 1))`,
  `CREATE TABLE child (k TEXT, parent INTEGER REFERENCES "odd ""name"""(id), PRIMARY KEY (k)) WITHOUT ROWID`,
  'CREATE TABLE strict_one (n INTEGER, r REAL, t TEXT, b BLOB, a ANY) STRICT',
  'CREATE TABLE bare (x, y)',
  'CREATE INDEX child_parent ON child (parent) WHERE parent IS NOT NULL',
  // made before the view it reads, through a rename: the stored order is not the order to create them in
  'CREATE VIEW v_tmp AS SELECT 1 AS one',
  'CREATE VIEW v_outer AS SELECT * FROM v_tmp',
  'DROP VIEW v_tmp',
  `CREATE VIEW v_tmp AS SELECT id AS one FROM "odd ""name"""`,
  'CREATE TRIGGER child_touch AFTER INSERT ON child BEGIN UPDATE bare SET y = y WHERE 0; END',
  'CREATE VIRTUAL TABLE ft USING fts5(body)',
  'PRAGMA user_version = 42',
  'PRAGMA application_id = 1234',
  `INSERT INTO "odd ""name""" (label, price, data) VALUES ('it''s', 22.049999999999997, x'00ff10'),
     ('nul' || char(0) || 'inside', 0.1, NULL), ('big', 1e300, x''), ('neg', -0.0, NULL),
     ('inf', 9e999, NULL), ('ninf', -9e999, NULL), ('whole', 3.0, NULL), ('ünï', NULL, NULL)`,
  `DELETE FROM "odd ""name""" WHERE label = 'big'`,
  `INSERT INTO child VALUES ('a', 1), ('b', NULL), ('c', 99)`,
  `INSERT INTO strict_one VALUES (9223372036854775807, 1.5, 'x', x'01', 5), (-9223372036854775808, NULL, NULL, NULL, 'text'),
     (NULL, NULL, NULL, NULL, 2.5), (NULL, NULL, NULL, NULL, x'02')`,
  `INSERT INTO bare (rowid, x, y) VALUES (10, '12', 12), (20, 12, '12'), (30, 1.0, NULL)`,
  `INSERT INTO ft (rowid, body) VALUES (5, 'the quick brown fox'), (9, 'a quick test'), (12, 'slow')`,
]

beforeAll(() => {
  engine = createSqliteEngine()
  port = engine.feature('nativeDump') as NativeDumpPort
  script(ws.path('rw', 'source.db'), ...SOURCE)
  script(ws.path('ro', 'fixed.db'), 'CREATE TABLE t (v)', 'INSERT INTO t VALUES (1)')
})

afterAll(async () => {
  for (const s of sessions) s.release()
  await engine.connector.closeAll()
  ws.cleanup()
})

describe('the script of a database', () => {
  it('is the shell .dump: foreign keys off, one transaction, tables with their rows, then the rest', async () => {
    const dump = await dumpOf('source.db')
    const lines = dump.split('\n')
    expect(lines.filter((l) => !l.startsWith('--') && l !== '').slice(0, 5)).toEqual([
      'PRAGMA foreign_keys=OFF;',
      'BEGIN TRANSACTION;',
      'PRAGMA user_version=42;',
      'PRAGMA application_id=1234;',
      expect.stringMatching(/^CREATE TABLE "odd ""name"""/),
    ])
    expect(lines.at(-2)).toBe('COMMIT;')
    // the generated columns are not written, so the columns are named
    expect(dump).toContain(
      `INSERT INTO "odd ""name"""("id","label","price","data") VALUES(1,'it''s',22.049999999999997,X'00ff10');`,
    )
    // text with a NUL character in it is text again when it is loaded
    expect(dump).toContain(`VALUES(2,CAST(X'6e756c00696e73696465' AS TEXT),0.1,NULL);`)
    expect(dump).toContain(`VALUES(5,'inf',9.0e+999,NULL);`)
    expect(dump).toContain(`VALUES(7,'whole',3.0,NULL);`)
    expect(dump).toContain(`INSERT INTO "strict_one" VALUES(9223372036854775807,1.5,'x',X'01',5);`)
    expect(dump).toMatch(
      /DELETE FROM sqlite_sequence WHERE name = 'odd "name"';\nINSERT INTO sqlite_sequence\(name, seq\) VALUES\('odd "name"', 8\);/,
    )
    // shadow tables of the full-text table are made by its CREATE; its rows keep their rowids
    expect(dump).not.toMatch(/CREATE TABLE '?"?ft_/)
    expect(dump).toContain(`INSERT INTO "ft"(rowid,"body") VALUES(5,'the quick brown fox');`)
    // a view after the view it reads, whatever order they were made in
    expect(dump.indexOf('CREATE VIEW v_tmp')).toBeLessThan(dump.indexOf('CREATE VIEW v_outer'))
    expect(dump.indexOf('CREATE INDEX child_parent')).toBeGreaterThan(dump.indexOf('INSERT INTO "child"'))
    expect(dump.indexOf('CREATE TRIGGER child_touch')).toBeGreaterThan(dump.indexOf('CREATE VIEW v_outer'))
  })

  it('loads back into the same contents, by the engine and by SQLite itself', async () => {
    const dump = await dumpOf('source.db')
    const before = contents(ws.path('rw', 'source.db'))
    script(ws.path('rw', 'copy.db'))
    const items = await load('copy.db', dump)
    expect(items.filter((i) => i.kind === 'error')).toEqual([])
    expect(contents(ws.path('rw', 'copy.db'))).toEqual(before)
    const nul = (file: string) => {
      const db = new DatabaseSync(file, { readOnly: true })
      const r = db
        .prepare(`SELECT typeof(label) AS t, hex(label) AS h FROM "odd ""name""" WHERE id = 2`)
        .get()
      db.close()
      return r
    }
    expect(nul(ws.path('rw', 'copy.db'))).toEqual({ t: 'text', h: '6E756C00696E73696465' })
    // the script is SQLite's own SQL: it runs as it is
    script(ws.path('rw', 'exec.db'), dump)
    expect(contents(ws.path('rw', 'exec.db'))).toEqual(before)
    const sqlite3 = spawnSync(process.env.BMA_SQLITE3 ?? 'sqlite3', [ws.path('rw', 'shell.db')], {
      input: dump,
    })
    if (sqlite3.error === undefined) {
      expect(sqlite3.status).toBe(0)
      expect(contents(ws.path('rw', 'shell.db'))).toEqual(before)
    }
  })

  it('of a table: the table, its rows, indexes and triggers, nothing else', async () => {
    const dump = await dumpOf('source.db', [table('source.db', 'child')], { drop: 'true' })
    expect(dump).toContain('DROP TABLE IF EXISTS "child";')
    expect(dump).toContain('CREATE TABLE child')
    expect(dump).toContain('CREATE INDEX child_parent')
    expect(dump).toContain('CREATE TRIGGER child_touch')
    expect(dump).not.toContain('CREATE TABLE "odd')
    expect(dump).not.toContain('user_version')
    expect(dump).not.toContain('CREATE VIEW')
  })

  it('structure only, data only, rows per INSERT, named columns, kept rowids', async () => {
    const schema = await dumpOf('source.db', [], { content: 'schema' })
    expect(schema).not.toContain('INSERT INTO')
    expect(schema).toContain('CREATE VIEW v_outer')
    const data = await dumpOf('source.db', [table('source.db', 'bare')], {
      content: 'data',
      rowsPerInsert: '2',
      columnNames: 'true',
      preserveRowids: 'true',
    })
    expect(data).not.toContain('CREATE')
    expect(data).toContain(`INSERT INTO "bare"(rowid,"x","y") VALUES(10,'12',12),(20,12,'12');`)
    expect(data).toContain(`INSERT INTO "bare"(rowid,"x","y") VALUES(30,1.0,NULL);`)
  })

  it('refuses another database, an unknown table and unknown options', async () => {
    const s = await open('source.db')
    const sink = { write: async () => {} }
    await expect(port.export(s, { objects: [table('copy.db', 'x')], options: {} }, sink)).rejects.toThrow(
      /copy/,
    )
    await expect(
      port.export(s, { objects: [table('source.db', 'nope')], options: {} }, sink),
    ).rejects.toThrow(/nope/)
    await expect(port.export(s, { objects: [], options: { owner: 'true' } }, sink)).rejects.toThrow(/owner/)
  })

  it('a file that is read-only for the person is dumped too', async () => {
    expect(await dumpOf('ro/fixed.db')).toContain('INSERT INTO "t" VALUES(1);')
  })
})

describe('loading a script', () => {
  it('is all or nothing: one failing statement and the file is as it was', async () => {
    script(ws.path('rw', 'atomic.db'), 'CREATE TABLE t (v INTEGER UNIQUE)', 'INSERT INTO t VALUES (1)')
    const items = await load(
      'atomic.db',
      'INSERT INTO t VALUES (2);\nCREATE TABLE u (x);\n\nINSERT INTO t VALUES (1);\nINSERT INTO t VALUES (3);',
    )
    const error = items.find((i) => i.kind === 'error') as Extract<ResultItem, { kind: 'error' }>
    expect(error.line).toBe(4)
    expect(error.error.kind).toBe('constraint')
    expect(items.some((i) => i.kind === 'notice' && /rolled back/.test(i.message))).toBe(true)
    const db = new DatabaseSync(ws.path('rw', 'atomic.db'))
    expect(db.prepare('SELECT group_concat(v) AS v FROM t').get()).toEqual({ v: '1' })
    expect(db.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE name = 'u'`).get()).toEqual({ n: 0 })
    db.close()
  })

  it('without one transaction: each statement on its own, and on with continue', async () => {
    script(ws.path('rw', 'loose.db'), 'CREATE TABLE t (v INTEGER UNIQUE)', 'INSERT INTO t VALUES (1)')
    const items = await load(
      'loose.db',
      'INSERT INTO t VALUES (2); INSERT INTO t VALUES (1); INSERT INTO t VALUES (3);',
      { singleTransaction: 'false' },
      'continue',
    )
    expect(items.filter((i) => i.kind === 'error')).toHaveLength(1)
    const db = new DatabaseSync(ws.path('rw', 'loose.db'))
    expect(db.prepare('SELECT group_concat(v) AS v FROM (SELECT v FROM t ORDER BY v)').get()).toEqual({
      v: '1,2,3',
    })
    db.close()
  })

  it('rows before the rows they refer to, with foreign keys on', async () => {
    script(
      ws.path('rw', 'keys.db'),
      'CREATE TABLE p (id INTEGER PRIMARY KEY)',
      'CREATE TABLE c (p INTEGER REFERENCES p)',
    )
    const s = await open('keys.db')
    await run(s, 'PRAGMA foreign_keys = ON')
    const items = await collect(
      port.import(s, bytesOf('INSERT INTO c VALUES (1); INSERT INTO p VALUES (1);'), {
        scope: ref('keys.db'),
      }),
    )
    expect(items.filter((i) => i.kind === 'error')).toEqual([])
    // a row that refers to nothing fails when the transaction ends, and nothing is kept
    const bad = await collect(
      port.import(s, bytesOf('INSERT INTO p VALUES (2); INSERT INTO c VALUES (7);'), {
        scope: ref('keys.db'),
      }),
    )
    expect(bad.find((i) => i.kind === 'error')).toMatchObject({ error: { kind: 'constraint' } })
    expect((await run(s, 'SELECT count(*) FROM p')).rows).toEqual([['1']])
    expect((await run(s, 'PRAGMA foreign_keys')).rows).toEqual([['1']])
  })

  it('takes the person’s guard: no file outside the rules, no VACUUM INTO, nothing on a read-only file', async () => {
    script(ws.path('rw', 'guarded.db'), 'CREATE TABLE t (v)')
    const attach = await load(
      'guarded.db',
      `ATTACH '${ws.path('rw', 'source.db')}' AS x; INSERT INTO t VALUES (1);`,
    )
    expect(attach.find((i) => i.kind === 'error')).toMatchObject({ error: { kind: 'permission' } })
    const into = await load('guarded.db', `VACUUM INTO '${ws.path('rw', 'stolen.db')}';`, {
      singleTransaction: 'false',
    })
    expect(into.find((i) => i.kind === 'error')).toMatchObject({ error: { kind: 'permission' } })
    expect(readdirSync(ws.path('rw'))).not.toContain('stolen.db')
    await expect(load('ro/fixed.db', 'INSERT INTO t VALUES (2);')).rejects.toThrow(/read-only/)
    const vacuum = await load('guarded.db', 'VACUUM;')
    expect(vacuum.find((i) => i.kind === 'error')).toMatchObject({
      error: { message: /VACUUM cannot run inside/ },
    })
  })
})

describe('CSV', () => {
  it('goes out with a header, NULL as nothing and quotes where needed', async () => {
    script(
      ws.path('rw', 'csv.db'),
      'CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, r REAL, b BLOB)',
      `INSERT INTO t VALUES (1, 'plain', 22.05, NULL), (2, 'with, comma', NULL, x'0aff'), (3, 'say "hi"' || char(10) || 'there', 1e21, NULL), (4, '', 0.5, NULL)`,
    )
    const s = await open('csv.db')
    let out = ''
    await port.bulkExport?.(
      s,
      { source: { container: table('csv.db', 't') }, format: 'csv' },
      {
        write: async (c) => {
          out += String(c)
        },
      },
    )
    expect(out).toBe(
      'id,name,r,b\n1,plain,22.05,\n2,"with, comma",,0aff\n3,"say ""hi""\nthere",1e+21,\n4,"",0.5,\n',
    )
    let q = ''
    await port.bulkExport?.(
      s,
      {
        source: { query: { language: 'sql:sqlite', text: 'SELECT id FROM t WHERE id < 3' } },
        format: 'csv',
        options: { header: 'false', delimiter: ';' },
      },
      {
        write: async (c) => {
          q += String(c)
        },
      },
    )
    expect(q).toBe('1\n2\n')
    await expect(
      port.bulkExport?.(
        s,
        { source: { query: { language: 'sql:sqlite', text: 'DELETE FROM t' } }, format: 'csv' },
        { write: async () => {} },
      ),
    ).rejects.toThrow(/reads/)
  })

  it('comes in in one transaction: a bad record and nothing is stored; conflicts skipped when asked', async () => {
    const s = await open('csv.db')
    const r = await port.bulkImport?.(s, bytesOf('id,name,r,b\n10,"ten, x",1.5,\n11,"",,\r\n12,,2,\n'), {
      container: table('csv.db', 't'),
      format: 'csv',
    })
    expect(r).toEqual({ records: 3, skipped: 0 })
    expect((await run(s, 'SELECT id, name, typeof(name), r FROM t WHERE id >= 10 ORDER BY id')).rows).toEqual(
      [
        ['10', 'ten, x', 'text', '1.5'],
        ['11', '', 'text', null],
        ['12', null, 'null', '2.0'],
      ],
    )
    await expect(
      port.bulkImport?.(s, bytesOf('20,new,,\n1,again,,\n'), {
        container: table('csv.db', 't'),
        format: 'csv',
        options: { header: 'false' },
      }),
    ).rejects.toThrow(/records 1 to 2: UNIQUE constraint failed: t.id/)
    expect((await run(s, 'SELECT count(*) FROM t WHERE id = 20')).rows).toEqual([['0']])
    const skipped = await port.bulkImport?.(s, bytesOf('20,new\n1,again\n'), {
      container: table('csv.db', 't'),
      format: 'csv',
      fields: ['id', 'name'],
      onConflict: 'skip',
      options: { header: 'false' },
    })
    expect(skipped).toEqual({ records: 1, skipped: 1 })
    await expect(
      port.bulkImport?.(s, bytesOf('1,"open\n'), {
        container: table('csv.db', 't'),
        format: 'csv',
        options: { header: 'false' },
      }),
    ).rejects.toThrow(/quoted/)
  })

  it('does not go into a read-only file', async () => {
    const s = await open('ro/fixed.db')
    await expect(
      port.bulkImport?.(s, bytesOf('5\n'), {
        container: table('ro/fixed.db', 't'),
        format: 'csv',
        options: { header: 'false' },
      }),
    ).rejects.toThrow(/read-only/)
  })
})

describe('the file', () => {
  const ours = () => readdirSync(tmpdir()).filter((n) => /^bma-sqlite-[A-Za-z0-9]{6}$/.test(n))

  it('is a copy of one moment that opens with the same contents, and leaves nothing behind', async () => {
    const before = ours()
    const s = await open('source.db')
    const pieces: Uint8Array[] = []
    await port.exportFile?.(s, { write: async (c) => void pieces.push(c as Uint8Array) })
    const file = ws.path('downloaded.db')
    writeFileSync(file, Buffer.concat(pieces))
    expect(readFileSync(file).subarray(0, 16).toString('latin1')).toBe('SQLite format 3\0')
    expect(contents(file)).toEqual(contents(ws.path('rw', 'source.db')))
    expect(ours()).toEqual(before)
  })

  it('of a read-only file too', async () => {
    const s = await open('ro/fixed.db')
    const pieces: Uint8Array[] = []
    await port.exportFile?.(s, { write: async (c) => void pieces.push(c as Uint8Array) })
    expect(Buffer.concat(pieces).subarray(0, 15).toString('latin1')).toBe('SQLite format 3')
  })
})
