import { DatabaseSync } from 'node:sqlite'
import { type Cell, type ObjectRef, ref } from '@bettermyadmin/engine-api'
import type { DdlPort, ObjectProperties, Session } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createSqliteEngine } from '../../src/server/index.ts'
import { inDatabase, request, run, serverOf, workspace } from './support.ts'

/**
 * The `ddl` port against database files: what SQLite changes in place is ALTER TABLE, everything
 * else writes the table again, and whatever happens the records, the indexes, the triggers, the
 * views and the references of other tables are what they were, or the change did not happen.
 */
const ws = workspace('ddl')
const DB = 'ddl.db'
const SERVER = serverOf(ws.root)
const engine = createSqliteEngine()
const ddl = engine.feature('ddl') as DdlPort

let s: Session
const table = (name: string, ...part: [string, string][]): ObjectRef =>
  ref(1, ['database', DB], ['schema', 'main'], ['table', name], ...part)
const view = (name: string): ObjectRef => ref(1, ['database', DB], ['schema', 'main'], ['view', name])
const SCHEMA = ref(1, ['database', DB], ['schema', 'main'])

/** Runs statements from outside the engine, on a connection of the test's own. */
function exec(...statements: string[]): void {
  const db = new DatabaseSync(ws.path(DB))
  try {
    db.exec('PRAGMA foreign_keys = OFF')
    for (const sql of statements) db.exec(sql)
  } finally {
    db.close()
  }
}
const rows = async (text: string) => {
  const out = await run(s, text)
  if (out.error !== null) throw new Error(`${text}: ${out.error.message}`)
  return out.rows
}
const one = async (text: string) => (await rows(text))[0]?.[0]
/** Everything SQLite stores about the schema, and every row of every table as it is stored. */
async function snapshot(): Promise<{ schema: Cell[][]; data: Record<string, Cell[][]> }> {
  const schema = await rows(
    "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
  )
  const data: Record<string, Cell[][]> = {}
  for (const r of schema.filter((x) => x[0] === 'table')) {
    const name = String(r[1])
    const cols = (await rows(`SELECT name FROM pragma_table_info('${name}')`)).map((c) => `"${c[0]}"`)
    const rowid = /WITHOUT ROWID/i.test(String(r[3])) ? '' : 'rowid, '
    data[name] = await rows(
      `SELECT ${rowid}${cols.map((c) => `typeof(${c}), quote(${c})`).join(', ')} FROM "${name}" ORDER BY 1, 2, 3`,
    )
  }
  return { schema, data }
}
type Row = Record<string, Cell>
const columnsOf = (p: ObjectProperties): Row[] =>
  (p.values.columns as { list: { map: Row }[] }).list.map((x) => ({ ...x.map }))
const withColumns = (p: ObjectProperties, columns: Row[], more: Row = {}): ObjectProperties => ({
  kind: p.kind,
  values: { ...p.values, ...more, columns: { list: columns.map((map) => ({ map })) } },
})
/** Changes a table's form and applies it; the statements that ran. */
async function alter(
  name: string,
  /** Changes the columns in place, or answers the new ones. */
  change: (columns: Row[]) => unknown,
  more: Row = {},
): Promise<string[]> {
  const before = await ddl.properties(s, table(name))
  const columns = columnsOf(before)
  const changed = change(columns)
  const after = withColumns(before, Array.isArray(changed) ? (changed as Row[]) : columns, more)
  const shown = await ddl.script(s, { ref: table(name), before, after })
  const ran = await ddl.apply(s, { ref: table(name), before, after })
  expect(ran).toEqual(shown)
  return ran.map((q) => q.text)
}
const failure = async (f: () => Promise<unknown>): Promise<{ kind: string; message: string } | null> => {
  try {
    await f()
    return null
  } catch (e) {
    const error = engine.connector.normaliseError(e)
    if (error === null) throw e
    return { kind: error.kind, message: error.message }
  }
}
const col = (name: string, more: Row = {}): Row => ({ name, type: 'TEXT', ...more })
const create = (kind: string, parent: ObjectRef, values: Row) =>
  ddl.apply(s, {
    ref: { server: 1, path: [...parent.path, { kind, name: String(values.name) }] },
    before: null,
    after: { kind, values },
  })
const drop = async (r: ObjectRef) => ddl.apply(s, { ref: r, before: await ddl.properties(s, r), after: null })
const healthy = async () => {
  expect(await one('PRAGMA integrity_check')).toBe('ok')
  expect(await rows('PRAGMA foreign_key_check')).toEqual([])
  expect(await one('PRAGMA foreign_keys')).toBe('1')
  expect(await one('PRAGMA legacy_alter_table')).toBe('0')
  expect(s.transaction).toBe('idle')
}

/** A shop: a table with references in and out, indexes of every kind, triggers, a view. */
function shop(): void {
  exec(
    'DROP VIEW IF EXISTS order_totals',
    'DROP TABLE IF EXISTS order_lines',
    'DROP TABLE IF EXISTS audit',
    'DROP TABLE IF EXISTS orders',
    'DROP TABLE IF EXISTS purchases',
    'DROP TABLE IF EXISTS log',
    'DROP TABLE IF EXISTS customers',
    'CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL)',
    `CREATE TABLE orders (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       customer_id INTEGER NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
       code TEXT COLLATE NOCASE UNIQUE,
       net REAL DEFAULT 0 CHECK (net >= 0),
       tax REAL DEFAULT (0.0),
       gross REAL GENERATED ALWAYS AS (net + tax) STORED,
       label TEXT AS (code || '/' || id) VIRTUAL,
       note TEXT, -- a comment inside the definition
       CONSTRAINT sane CHECK (tax <= net)
     )`,
    'CREATE TABLE order_lines (id INTEGER PRIMARY KEY, order_id INTEGER REFERENCES orders (id) ON DELETE CASCADE, qty INT)',
    'CREATE TABLE audit (at TEXT, what TEXT)',
    'INSERT INTO order_lines VALUES (1, 1, 3), (2, 2, 1)',
    'CREATE INDEX orders_customer ON orders (customer_id)',
    'CREATE UNIQUE INDEX orders_code_lower ON orders (lower(code))',
    'CREATE INDEX orders_big ON orders (net DESC) WHERE net > 100',
    "CREATE TRIGGER orders_audit AFTER UPDATE OF net ON orders WHEN new.net <> old.net BEGIN INSERT INTO audit VALUES ('now', 'net of ' || new.id); END",
    "CREATE TRIGGER lines_audit AFTER INSERT ON order_lines BEGIN UPDATE orders SET note = 'has lines' WHERE id = new.order_id; END",
    'CREATE VIEW order_totals AS SELECT o.id, c.name, o.gross FROM orders o JOIN customers c ON c.id = o.customer_id',
    "INSERT INTO customers VALUES (1, 'Ann'), (2, 'Bob')",
    "INSERT INTO orders (id, customer_id, code, net, tax, note) VALUES (1, 1, 'A-1', 10, 1, NULL), (2, 1, 'a-2', 200.5, 20, 'x'), (7, 2, NULL, 0, 0, '')",
    'DELETE FROM orders WHERE id = 7',
  )
}

beforeAll(async () => {
  exec('PRAGMA journal_mode = WAL')
  s = await engine.connector.open(request(SERVER, inDatabase(DB)))
})

afterAll(async () => {
  s?.release()
  await engine.connector.closeAll()
  ws.cleanup()
})

describe('capabilities and kinds', () => {
  it('has the forms of a connection that may write', async () => {
    const caps = await engine.capabilities(s)
    for (const key of [
      'structure.create',
      'structure.alter',
      'structure.rename',
      'structure.duplicate',
      'structure.empty',
      'structure.normalize',
      'ddl.preview',
      'edit.findReplace',
      'edit.findReplaceRegex',
    ] as const)
      expect(caps.has(key), key).toBe(true)
    expect(ddl.kinds(s).map((k) => k.kind)).toEqual(['table', 'constraint', 'index', 'view', 'trigger'])
  })
})

describe('creating a table', () => {
  it('writes every clause the form has, shows the statement first, and reads it back', async () => {
    exec(
      'DROP TABLE IF EXISTS made',
      'DROP TABLE IF EXISTS customers',
      'CREATE TABLE customers (id INTEGER PRIMARY KEY)',
    )
    const values: Row = {
      name: 'made',
      columns: {
        list: [
          { map: col('id', { type: 'INTEGER', primaryKey: 'true', autoincrement: 'true' }) },
          { map: col('code', { notNull: 'true', unique: 'true', collation: 'NOCASE', default: "'none'" }) },
          { map: col('qty', { type: 'INTEGER', default: '1 + 1', check: 'qty >= 0' }) },
          { map: col('double', { type: 'INTEGER', generated: 'stored', default: 'qty * 2' }) },
          { map: col('customer', { type: 'INTEGER' }) },
        ],
      },
      constraints:
        'FOREIGN KEY (customer) REFERENCES customers (id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED\nCHECK (qty < 1000)',
      strict: 'true',
    }
    const change = { ref: table('made'), before: null, after: { kind: 'table', values } }
    const [shown] = await ddl.script(s, change)
    expect(shown?.text).toBe(
      [
        'CREATE TABLE "main"."made" (',
        '  "id" INTEGER PRIMARY KEY AUTOINCREMENT,',
        `  "code" TEXT NOT NULL UNIQUE DEFAULT 'none' COLLATE NOCASE,`,
        '  "qty" INTEGER CHECK (qty >= 0) DEFAULT (1 + 1),',
        '  "double" INTEGER GENERATED ALWAYS AS (qty * 2) STORED,',
        '  "customer" INTEGER,',
        '  FOREIGN KEY (customer) REFERENCES customers (id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED,',
        '  CHECK (qty < 1000)',
        ') STRICT',
      ].join('\n'),
    )
    expect(await one("SELECT count(*) FROM sqlite_schema WHERE name = 'made'")).toBe('0')
    await ddl.apply(s, change)
    await rows('INSERT INTO made (customer) VALUES (NULL)')
    expect(await rows('SELECT id, code, qty, double FROM made')).toEqual([['1', 'none', '2', '4']])
    const read = columnsOf(await ddl.properties(s, table('made')))
    expect(read.map((c) => c.name)).toEqual(['id', 'code', 'qty', 'double', 'customer'])
    expect(read[1]).toMatchObject({ notNull: 'true', unique: 'true', collation: 'NOCASE', default: "'none'" })
    expect(read[2]).toMatchObject({ default: '(1 + 1)', check: 'qty >= 0' })
    expect(read[3]).toMatchObject({ generated: 'stored', default: 'qty * 2' })
    const d = await engine.catalog.describe(s, table('made'))
    expect(d.native).toMatchObject({ strict: true, autoincrement: true })
    expect(d.relations.map((r) => [r.name, r.onDelete, r.deferrable])).toEqual([
      ['made_customer_fkey', 'SET NULL', 'deferred'],
    ])
    await drop(table('made'))
    expect(await one("SELECT count(*) FROM sqlite_schema WHERE name = 'made'")).toBe('0')
  })

  it('makes a WITHOUT ROWID table with a key over two columns', async () => {
    exec('DROP TABLE IF EXISTS pairs')
    await create('table', SCHEMA, {
      name: 'pairs',
      columns: { list: [{ map: col('a') }, { map: col('b') }, { map: col('v', { type: '' }) }] },
      constraints: 'PRIMARY KEY (a, b)',
      withoutRowid: 'true',
    })
    expect((await engine.catalog.describe(s, table('pairs'))).native).toMatchObject({ withoutRowid: true })
    expect(
      await failure(() => create('table', SCHEMA, { name: 'pairs', columns: { list: [{ map: col('a') }] } })),
    ).toMatchObject({ kind: 'conflict' })
  })

  it('does not let a field end its clause and start another statement', async () => {
    for (const bad of [
      col('a', { default: '1); DROP TABLE customers; --' }),
      col('a', { default: "'open" }),
      col('a', { check: 'a > 0) , b CHECK (1' }),
      col('a', { type: 'TEXT); DROP TABLE customers' }),
      col('a', { default: '1 -- rest' }),
    ]) {
      const got = await failure(() =>
        create('table', SCHEMA, { name: 'bad', columns: { list: [{ map: bad }] } }),
      )
      expect(got?.message, JSON.stringify(bad)).toMatch(/not one complete piece|is not a type/)
    }
    expect(await one("SELECT count(*) FROM sqlite_schema WHERE name IN ('bad', 'customers')")).toBe('1')
  })
})

describe('what SQLite changes in place', () => {
  beforeEach(shop)

  it('adds, renames and drops a column and renames the table with ALTER TABLE alone', async () => {
    const before = await snapshot()
    const ran = await alter(
      'orders',
      (c) => {
        const note = c.find((x) => x.name === 'note') as Row
        note.name = 'remark'
        c.push(col('extra', { type: 'INTEGER', notNull: 'true', default: '5' }))
      },
      { name: 'purchases' },
    )
    expect(ran).toEqual([
      'BEGIN',
      'ALTER TABLE "main"."orders" RENAME COLUMN "note" TO "remark"',
      'ALTER TABLE "main"."orders" ADD COLUMN "extra" INTEGER NOT NULL DEFAULT 5',
      'ALTER TABLE "main"."orders" RENAME TO "purchases"',
      'COMMIT',
    ])
    // SQLite itself rewrote what names the table and the column
    expect(await one("SELECT sql FROM sqlite_schema WHERE name = 'lines_audit'")).toContain(
      'UPDATE "purchases" SET "remark"',
    )
    expect(await one("SELECT sql FROM sqlite_schema WHERE name = 'order_lines'")).toContain(
      'REFERENCES "purchases"',
    )
    expect(await rows('SELECT id, remark, extra FROM purchases ORDER BY id')).toEqual([
      ['1', null, '5'],
      ['2', 'x', '5'],
    ])
    expect(await rows('SELECT * FROM order_totals ORDER BY id')).toHaveLength(2)
    expect(before.data.customers).toEqual((await snapshot()).data.customers)
    await healthy()
    expect(await alter('purchases', (c) => c.filter((x) => x.name !== 'extra'))).toEqual([
      'BEGIN',
      'ALTER TABLE "main"."purchases" DROP COLUMN "extra"',
      'COMMIT',
    ])
    await healthy()
  })

  it('renames a table with the form of the table alone', async () => {
    expect(await alter('audit', () => {}, { name: 'log' })).toEqual([
      'ALTER TABLE "main"."audit" RENAME TO "log"',
    ])
    expect(await one("SELECT sql FROM sqlite_schema WHERE name = 'orders_audit'")).toContain(
      'INSERT INTO "log"',
    )
  })

  it('changes nothing when the form is as the table is', async () => {
    expect(await alter('orders', () => {})).toEqual([])
  })
})

describe('writing a table again', () => {
  beforeEach(shop)

  const rebuilt = (ran: string[]) => {
    expect(ran[0]).toBe('PRAGMA foreign_keys = OFF')
    expect(ran[1]).toBe('BEGIN')
    expect(ran.some((x) => x.startsWith('CREATE TABLE "main"."bma_new_orders"'))).toBe(true)
    expect(ran).toContain('DROP TABLE "main"."orders"')
    expect(ran).toContain('ALTER TABLE "main"."bma_new_orders" RENAME TO "orders"')
    expect(ran.slice(-3)).toEqual(['PRAGMA "main".foreign_key_check', 'COMMIT', 'PRAGMA foreign_keys = ON'])
  }

  it('keeps records, rowids, indexes, triggers, views and the references in and out', async () => {
    const before = await snapshot()
    const ran = await alter('orders', (c) => {
      const note = c.find((x) => x.name === 'note') as Row
      note.default = "'-'"
      note.notNull = 'false'
    })
    rebuilt(ran)
    const after = await snapshot()
    // the records as they were stored, rowid by rowid, in every table
    expect(after.data).toEqual(before.data)
    // everything but the table's own definition is the text it was
    const others = (x: { schema: Cell[][] }) => x.schema.filter((r) => r[1] !== 'orders')
    expect(others(after)).toEqual(others(before))
    const sql = String(await one("SELECT sql FROM sqlite_schema WHERE name = 'orders'"))
    expect(sql).toContain(`"note" TEXT DEFAULT '-'`)
    // what the form did not touch is written as it was, word for word
    expect(sql).toContain('customer_id INTEGER NOT NULL REFERENCES customers (id) ON DELETE CASCADE')
    expect(sql).toContain("label TEXT AS (code || '/' || id) VIRTUAL")
    expect(sql).toContain('CONSTRAINT sane CHECK (tax <= net)')
    // the number AUTOINCREMENT gave last stays the last, though its record is gone
    expect(await rows('SELECT name, seq FROM sqlite_sequence')).toEqual([['orders', '7']])
    await rows("INSERT INTO orders (customer_id, code) VALUES (2, 'new')")
    expect(await one("SELECT id FROM orders WHERE code = 'new'")).toBe('8')
    // the trigger of the table, the trigger of another table that names it, the view, the cascade
    await rows('UPDATE orders SET net = 11 WHERE id = 1')
    expect(await rows('SELECT what FROM audit')).toEqual([['net of 1']])
    await rows('INSERT INTO order_lines VALUES (3, 8, 1)')
    expect(await one('SELECT note FROM orders WHERE id = 8')).toBe('has lines')
    expect(await rows('SELECT id, gross FROM order_totals ORDER BY id')).toEqual([
      ['1', '12.0'],
      ['2', '220.5'],
      ['8', '0.0'],
    ])
    await rows('DELETE FROM customers WHERE id = 1')
    expect(await rows('SELECT id FROM order_lines ORDER BY id')).toEqual([['3']])
    expect((await run(s, "INSERT INTO orders (customer_id, code) VALUES (2, 'NEW')")).error?.kind).toBe(
      'constraint',
    )
    await healthy()
  })

  it('moves columns, changes types and keys, and renames in the same change', async () => {
    const ran = await alter('orders', (c) => {
      const note = c.find((x) => x.name === 'note') as Row
      note.name = 'remark'
      note.type = 'VARCHAR(40)'
      const tax = c.find((x) => x.name === 'tax') as Row
      tax.notNull = 'true'
      return [note, ...c.filter((x) => x !== note)]
    })
    rebuilt(ran)
    expect(ran).toContain('ALTER TABLE "main"."orders" RENAME COLUMN "note" TO "remark"')
    expect(
      (await rows("SELECT name FROM pragma_table_xinfo('orders') ORDER BY cid")).map((r) => r[0]),
    ).toEqual(['remark', 'id', 'customer_id', 'code', 'net', 'tax', 'gross', 'label'])
    expect(await rows('SELECT id, remark, gross, label FROM orders ORDER BY id')).toEqual([
      ['1', null, '11.0', 'A-1/1'],
      ['2', 'x', '220.5', 'a-2/2'],
    ])
    expect(await one("SELECT sql FROM sqlite_schema WHERE name = 'lines_audit'")).toContain('SET "remark" =')
    await healthy()
  })

  it('drops a column with the index on it, and refuses when a view or trigger needs the column', async () => {
    // `customer_id` is indexed and referenced: not in place
    exec('DROP VIEW order_totals')
    const ran = await alter('orders', (c) => c.filter((x) => x.name !== 'customer_id'))
    rebuilt(ran)
    expect(ran.some((x) => x.includes('orders_customer'))).toBe(false)
    expect(await one("SELECT count(*) FROM sqlite_schema WHERE name = 'orders_customer'")).toBe('0')
    expect(await rows("SELECT * FROM pragma_foreign_key_list('orders')")).toEqual([])
    await healthy()

    shop()
    // in place: SQLite itself refuses for the view that reads `gross`; the trigger of another table
    // that writes `note` it does not look at, and the check before the end of the transaction finds
    let before = await snapshot()
    for (const [column, needs] of [
      ['gross', 'error in view order_totals'],
      ['note', 'a trigger on "order_lines" (INSERT)'],
    ] as const) {
      const got = await failure(() => alter('orders', (c) => c.filter((x) => x.name !== column)))
      expect(got?.message, column).toContain(needs)
      expect(await snapshot()).toEqual(before)
      await healthy()
    }
    // `customer_id` is indexed, so the table is written again: what then no longer compiles is found before the end
    for (const [made, needs] of [
      ['CREATE VIEW codes AS SELECT customer_id FROM orders', 'view "codes"'],
      [
        'CREATE TRIGGER audit_codes AFTER INSERT ON audit BEGIN UPDATE orders SET customer_id = 1 WHERE id = 0; END',
        'a trigger on "audit" (INSERT)',
      ],
    ] as const) {
      shop()
      exec('DROP VIEW IF EXISTS codes', made)
      before = await snapshot()
      const got = await failure(() => alter('orders', (c) => c.filter((x) => x.name !== 'customer_id')))
      expect(got?.message, made).toContain(needs)
      expect(got?.message).toContain('Nothing was changed')
      expect(await snapshot()).toEqual(before)
      await healthy()
    }
    exec('DROP VIEW IF EXISTS codes')
  })

  it('rolls everything back when the change would break a reference', async () => {
    const before = await snapshot()
    // order 2 has a line; a reference to a customer nobody has cannot be added
    exec('PRAGMA foreign_keys = OFF', 'UPDATE order_lines SET qty = 99 WHERE id = 2')
    const got = await failure(() =>
      create('constraint', table('order_lines'), {
        name: 'qty_is_customer',
        definition: 'FOREIGN KEY (qty) REFERENCES customers (id)',
      }),
    )
    expect(got).toMatchObject({ kind: 'constraint' })
    expect(got?.message).toContain('a record of "order_lines" refers to "customers"')
    const after = await snapshot()
    expect(after.schema).toEqual(before.schema)
    expect(await one('SELECT qty FROM order_lines WHERE id = 2')).toBe('99')
    await healthy()
  })

  it('does not hold a broken reference that was there before against the change', async () => {
    exec('PRAGMA foreign_keys = OFF', 'INSERT INTO order_lines VALUES (50, 12345, 1)')
    expect(await rows('PRAGMA foreign_key_check')).toHaveLength(1)
    await alter('order_lines', (c) => {
      ;(c.find((x) => x.name === 'qty') as Row).default = '1'
    })
    expect(await one("SELECT sql FROM sqlite_schema WHERE name = 'order_lines'")).toContain('DEFAULT 1')
    expect(await rows('PRAGMA foreign_key_check')).toHaveLength(1)
  })

  it('rolls back when the records do not fit the table as it would be', async () => {
    const before = await snapshot()
    const got = await failure(() =>
      alter('orders', (c) => {
        ;(c.find((x) => x.name === 'note') as Row).notNull = 'true'
      }),
    )
    expect(got).toMatchObject({ kind: 'constraint' })
    expect(await snapshot()).toEqual(before)
    await healthy()
  })

  it('refuses inside a transaction that is open, where foreign keys cannot be switched off', async () => {
    await rows('BEGIN')
    try {
      const got = await failure(() =>
        alter('orders', (c) => {
          ;(c.find((x) => x.name === 'note') as Row).default = '1'
        }),
      )
      expect(got?.message).toContain('commit or roll back first')
    } finally {
      await rows('ROLLBACK')
    }
    await healthy()
  })

  it('writes a WITHOUT ROWID table and a STRICT table again', async () => {
    exec(
      'DROP TABLE IF EXISTS wr',
      'DROP TABLE IF EXISTS st',
      'CREATE TABLE wr (a TEXT, b INT, v, PRIMARY KEY (a, b)) WITHOUT ROWID',
      "INSERT INTO wr VALUES ('x', 1, x'00ff'), ('x', 2, 1.5), ('y', 1, NULL)",
      'CREATE TABLE st (id INTEGER PRIMARY KEY, n INT NOT NULL, t TEXT, x ANY) STRICT',
      "INSERT INTO st VALUES (1, 5, 'five', x'01'), (9, -1, NULL, 'text')",
    )
    const before = await snapshot()
    let ran = await alter('wr', (c) => {
      ;(c.find((x) => x.name === 'v') as Row).default = '0'
    })
    expect(ran.find((x) => x.startsWith('CREATE TABLE'))).toMatch(/\) WITHOUT ROWID$/)
    expect(ran.find((x) => x.startsWith('INSERT'))).toBe(
      'INSERT INTO "main"."bma_new_wr" ("a", "b", "v") SELECT "a", "b", "v" FROM "main"."wr"',
    )
    ran = await alter('st', (c) => {
      ;(c.find((x) => x.name === 't') as Row).default = "''"
    })
    expect(ran.find((x) => x.startsWith('CREATE TABLE'))).toMatch(/\) STRICT$/)
    const after = await snapshot()
    expect(after.data).toEqual(before.data)
    expect((await engine.catalog.describe(s, table('wr'))).native).toMatchObject({ withoutRowid: true })
    expect((await engine.catalog.describe(s, table('st'))).native).toMatchObject({ strict: true })
    // STRICT is switched on only when every value is of its column's type
    exec(
      'DROP TABLE IF EXISTS loose',
      'CREATE TABLE loose (n INTEGER)',
      "INSERT INTO loose VALUES ('not a number')",
    )
    const kept = await snapshot()
    expect(await failure(() => alter('loose', () => {}, { strict: 'true' }))).not.toBeNull()
    expect(await snapshot()).toEqual(kept)
    exec('DELETE FROM loose')
    await alter('loose', () => {}, { strict: 'true' })
    expect((await engine.catalog.describe(s, table('loose'))).native).toMatchObject({ strict: true })
    await healthy()
  })

  it('keeps the rowids of a table that has no key', async () => {
    exec(
      'DROP TABLE IF EXISTS heap',
      'CREATE TABLE heap (a, b)',
      "INSERT INTO heap VALUES (1, 'a'), (2, 'b'), (3, 'c'), (4, 'd')",
      'DELETE FROM heap WHERE a IN (1, 3)',
      "INSERT INTO heap (rowid, a, b) VALUES (1000, 5, 'e')",
    )
    const ran = await alter('heap', (c) => [...c].reverse())
    expect(ran.find((x) => x.startsWith('INSERT'))).toBe(
      'INSERT INTO "main"."bma_new_heap" (rowid, "b", "a") SELECT rowid, "b", "a" FROM "main"."heap"',
    )
    expect(await rows('SELECT rowid, a, b FROM heap ORDER BY rowid')).toEqual([
      ['2', '2', 'b'],
      ['4', '4', 'd'],
      ['1000', '5', 'e'],
    ])
  })

  it('refuses a table it cannot read as columns and constraints, and a virtual table', async () => {
    exec('DROP TABLE IF EXISTS derived', 'CREATE TABLE derived AS SELECT 1 AS one')
    // CREATE TABLE … AS is stored as an ordinary definition: it reads
    expect(columnsOf(await ddl.properties(s, table('derived'))).map((c) => c.name)).toEqual(['one'])
    exec('DROP TABLE IF EXISTS docs', 'CREATE VIRTUAL TABLE docs USING fts5(body)')
    expect((await failure(() => ddl.properties(s, table('docs'))))?.message).toContain('virtual table')
    exec('DROP TABLE docs')
  })
})

describe('constraints, which SQLite keeps inside the table', () => {
  beforeEach(shop)

  it('lists the constraints of a table, a reference written with its column among them', async () => {
    const list = await ddl.list(s, table('orders'), 'constraint')
    expect(list.map((o) => [o.label, o.summary.definition])).toEqual([
      ['orders_customer_id_fkey', 'FOREIGN KEY ("customer_id") REFERENCES customers (id) ON DELETE CASCADE'],
      ['sane', 'CHECK (tax <= net)'],
    ])
    expect((await engine.catalog.describe(s, table('orders'))).relations[0]?.name).toBe(
      'orders_customer_id_fkey',
    )
  })

  it('adds and removes a reference the way a diagram asks for it', async () => {
    const relationChange = ddl.relationChange as NonNullable<DdlPort['relationChange']>
    expect(ddl.relationRules?.(s)).toEqual(['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'])
    exec('ALTER TABLE audit ADD COLUMN customer INTEGER')
    const before = await snapshot()
    const add = await relationChange(s, {
      action: 'add',
      source: table('audit'),
      fields: ['customer'],
      target: table('customers'),
      targetFields: ['id'],
      onDelete: 'SET NULL',
    })
    expect(add.after?.values).toEqual({
      name: 'audit_customer_fkey',
      definition: 'FOREIGN KEY ("customer") REFERENCES "customers" ("id") ON DELETE SET NULL',
    })
    await ddl.apply(s, add)
    const d = await engine.catalog.describe(s, table('audit'))
    expect(d.relations.map((r) => [r.name, r.fields, r.onDelete])).toEqual([
      ['audit_customer_fkey', [['customer']], 'SET NULL'],
    ])
    // the reference a column was written with is removed by the name the catalogue gives it
    const name = (await engine.catalog.describe(s, table('orders'))).relations[0]?.name as string
    await ddl.apply(s, await relationChange(s, { action: 'drop', source: table('orders'), name }))
    expect(await rows("SELECT * FROM pragma_foreign_key_list('orders')")).toEqual([])
    expect(String(await one("SELECT sql FROM sqlite_schema WHERE name = 'orders'"))).toContain(
      '"customer_id" INTEGER NOT NULL,',
    )
    await ddl.apply(
      s,
      await relationChange(s, { action: 'drop', source: table('audit'), name: 'audit_customer_fkey' }),
    )
    expect((await snapshot()).data).toEqual(before.data)
    await healthy()
  })

  it('creates, changes, renames and drops a check and a key', async () => {
    await create('constraint', table('audit'), { name: 'known', definition: "CHECK (what <> '')" })
    expect((await run(s, "INSERT INTO audit VALUES ('t', '')")).error?.kind).toBe('constraint')
    const r = table('audit', ['constraint', 'known'])
    const before = await ddl.properties(s, r)
    await ddl.apply(s, {
      ref: r,
      before,
      after: { kind: 'constraint', values: { name: 'named', definition: 'UNIQUE (at, what)' } },
    })
    expect(
      (await ddl.list(s, table('audit'), 'constraint')).map((o) => [o.label, o.summary.definition]),
    ).toEqual([['named', 'UNIQUE (at, what)']])
    expect(
      (await failure(() => create('constraint', table('audit'), { name: 'named', definition: 'CHECK (1)' })))
        ?.kind,
    ).toBe('conflict')
    await drop(table('audit', ['constraint', 'named']))
    expect(await ddl.list(s, table('audit'), 'constraint')).toEqual([])
    await healthy()
  })

  it('takes a definition apart into the fields of a form and puts it together again', async () => {
    const apart = ddl.takeApart as NonNullable<DdlPort['takeApart']>
    const together = ddl.putTogether as NonNullable<DdlPort['putTogether']>
    const fk = 'FOREIGN KEY ("customer_id") REFERENCES customers (id) ON DELETE CASCADE'
    const parts = await apart(s, 'constraint', 'definition', fk)
    expect(parts).toEqual({
      type: 'foreign',
      columns: ['customer_id'],
      refSchema: '',
      refTable: 'customers',
      refColumns: ['id'],
      onUpdate: 'NO ACTION',
      onDelete: 'CASCADE',
      deferrable: '',
    })
    expect(await together(s, 'constraint', 'definition', parts as never)).toBe(
      'FOREIGN KEY ("customer_id") REFERENCES "customers" ("id") ON DELETE CASCADE',
    )
    expect(await apart(s, 'constraint', 'definition', 'CHECK (tax <= net)')).toEqual({
      type: 'check',
      expression: 'tax <= net',
    })
    // what the fields cannot say stays text
    expect(
      await apart(s, 'constraint', 'definition', 'UNIQUE (a COLLATE NOCASE) ON CONFLICT IGNORE'),
    ).toBeNull()
    expect(await apart(s, 'index', 'columns', 'lower(code), net DESC')).toEqual({
      columns: [
        { expression: 'lower(code)', descending: false },
        { expression: 'net', descending: true },
      ],
    })
    // the parts sent as the value of the field are a definition like any other
    await create('constraint', table('audit'), {
      name: 'by_parts',
      definition: { map: { type: 'unique', columns: { list: ['at', 'what'] } } },
    })
    expect((await ddl.properties(s, table('audit', ['constraint', 'by_parts']))).values.definition).toBe(
      'UNIQUE ("at", "what")',
    )
  })
})

describe('indexes, views and triggers', () => {
  beforeEach(shop)

  it('creates, changes and drops an index: unique, partial, on an expression', async () => {
    await create('index', table('orders'), {
      name: 'by_note',
      unique: 'true',
      columns: 'lower(note), id DESC',
      where: 'note IS NOT NULL',
    })
    expect(await one("SELECT sql FROM sqlite_schema WHERE name = 'by_note'")).toBe(
      'CREATE UNIQUE INDEX "by_note" ON "orders" (lower(note), id DESC) WHERE note IS NOT NULL',
    )
    const r = table('orders', ['index', 'by_note'])
    const before = await ddl.properties(s, r)
    expect(before.values).toEqual({
      name: 'by_note',
      unique: 'true',
      columns: 'lower(note), id DESC',
      where: 'note IS NOT NULL',
    })
    const after = { kind: 'index', values: { ...before.values, name: 'notes', unique: 'false', where: null } }
    expect((await ddl.apply(s, { ref: r, before, after })).map((q) => q.text)).toEqual([
      'BEGIN',
      'DROP INDEX "main"."by_note"',
      'CREATE INDEX "main"."notes" ON "orders" (lower(note), id DESC)',
      'COMMIT',
    ])
    expect((await ddl.list(s, table('orders'), 'index')).map((o) => o.label)).toEqual([
      'notes',
      'orders_big',
      'orders_code_lower',
      'orders_customer',
    ])
    await drop(table('orders', ['index', 'notes']))
    expect(await one("SELECT count(*) FROM sqlite_schema WHERE name = 'notes'")).toBe('0')
  })

  it('creates a view, changes it keeping its triggers, and refuses a change that breaks another view', async () => {
    await create('view', SCHEMA, {
      name: 'big',
      columns: 'order_id, amount',
      definition: 'SELECT id, gross FROM orders WHERE gross > 100;',
    })
    expect(await rows('SELECT * FROM big')).toEqual([['2', '220.5']])
    exec(
      "CREATE TRIGGER big_insert INSTEAD OF INSERT ON big BEGIN INSERT INTO audit VALUES ('v', new.order_id); END",
    )
    exec('CREATE VIEW bigger AS SELECT order_id FROM big')
    const before = await ddl.properties(s, view('big'))
    expect(before.values).toEqual({
      name: 'big',
      columns: '"order_id", "amount"',
      definition: 'SELECT id, gross FROM orders WHERE gross > 100',
    })
    await ddl.apply(s, {
      ref: view('big'),
      before,
      after: {
        kind: 'view',
        values: { ...before.values, definition: 'SELECT id, gross FROM orders WHERE gross > 5' },
      },
    })
    expect(await rows('SELECT order_id FROM big ORDER BY 1')).toEqual([['1'], ['2']])
    await rows('INSERT INTO big VALUES (77, 0)')
    expect(await rows('SELECT what FROM audit')).toEqual([['77']])
    const now = await ddl.properties(s, view('big'))
    const got = await failure(() =>
      ddl.apply(s, {
        ref: view('big'),
        before: now,
        after: { kind: 'view', values: { ...now.values, columns: 'x, y' } },
      }),
    )
    expect(got?.message).toContain('view "bigger"')
    expect((await ddl.properties(s, view('big'))).values.columns).toBe('"order_id", "amount"')
    exec('DROP VIEW bigger')
    await drop(view('big'))
    expect(await one("SELECT count(*) FROM sqlite_schema WHERE name IN ('big', 'big_insert')")).toBe('0')
  })

  it('creates, reads, changes and drops a trigger', async () => {
    await create('trigger', table('customers'), {
      name: 'renamed',
      timing: 'AFTER',
      event: 'UPDATE',
      of: 'name',
      when: 'new.name <> old.name',
      definition: "INSERT INTO audit VALUES ('c', old.name);\nINSERT INTO audit VALUES ('c', new.name)",
    })
    await rows("UPDATE customers SET name = 'Anna' WHERE id = 1")
    expect(await rows('SELECT what FROM audit ORDER BY rowid')).toEqual([['Ann'], ['Anna']])
    const r = table('customers', ['trigger', 'renamed'])
    const before = await ddl.properties(s, r)
    expect(before.values).toEqual({
      name: 'renamed',
      timing: 'AFTER',
      event: 'UPDATE',
      of: '"name"',
      when: 'new.name <> old.name',
      definition: "INSERT INTO audit VALUES ('c', old.name);\nINSERT INTO audit VALUES ('c', new.name);",
    })
    await ddl.apply(s, {
      ref: r,
      before,
      after: {
        kind: 'trigger',
        values: {
          ...before.values,
          event: 'DELETE',
          of: null,
          when: null,
          definition: "INSERT INTO audit VALUES ('gone', old.name)",
        },
      },
    })
    expect(
      ((await engine.catalog.describe(s, table('customers'))).triggers ?? []).map((t) => [t.name, t.events]),
    ).toEqual([['renamed', ['delete']]])
    // a body that ends the trigger and starts another statement is not one statement
    const bad = await failure(() =>
      create('trigger', table('customers'), {
        name: 'bad',
        definition: 'SELECT 1; END; DROP TABLE audit; CREATE TRIGGER x AFTER INSERT ON audit BEGIN SELECT 1',
      }),
    )
    expect(bad?.message).toContain('do not make one statement')
    await drop(r)
    expect(await ddl.list(s, table('customers'), 'trigger')).toEqual([])
  })
})

describe('emptying a table', () => {
  beforeEach(shop)

  it('shows the statement, removes every record and keeps the table', async () => {
    expect((await ddl.emptyScript?.(s, table('order_lines')))?.map((q) => q.text)).toEqual([
      'DELETE FROM "main"."order_lines"',
    ])
    expect(await one('SELECT count(*) FROM order_lines')).toBe('2')
    await ddl.empty?.(s, table('order_lines'))
    expect(await one('SELECT count(*) FROM order_lines')).toBe('0')
    expect(await one("SELECT count(*) FROM sqlite_schema WHERE name = 'order_lines'")).toBe('1')
    // the engine's own rules decide: customers are referenced with a cascade, a view is no table
    expect(await failure(() => ddl.empty?.(s, view('order_totals')) as Promise<unknown>)).not.toBeNull()
  })
})

// ── Records survive whatever the change ─────────────────────────────────────────────────────────

/** A small generator of numbers that gives the same sequence for the same seed. */
function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('records survive a table written again', () => {
  const VALUES = [
    'NULL',
    '0',
    '-1',
    '9223372036854775807',
    '-9223372036854775808',
    '1.5',
    '-0.0',
    '1e300',
    "''",
    "'text'",
    "'it''s'",
    "'ünï©ödé 😀'",
    "'line\nbreak'",
    "'  spaces  '",
    "'123'",
    "x''",
    "x'00ff10'",
    "'null'",
  ]
  // same affinity, other spelling: the stored values do not change with the declared type
  const TYPES: Record<string, string[]> = {
    '': ['', 'BLOB'],
    BLOB: ['BLOB', ''],
    TEXT: ['TEXT', 'VARCHAR(50)', 'CLOB'],
    INTEGER: ['INTEGER', 'BIGINT', 'INT'],
    REAL: ['REAL', 'DOUBLE', 'FLOAT'],
    NUMERIC: ['NUMERIC', 'DECIMAL(10,2)'],
  }

  it.each(Array.from({ length: 24 }, (_, i) => i + 1))('seed %i', async (seed) => {
    const rnd = seeded(seed * 7919)
    const pick = <T>(from: readonly T[]): T => from[Math.floor(rnd() * from.length)] as T
    const name = `prop_${seed}`
    const shape = pick(['heap', 'alias', 'key', 'without rowid', 'autoincrement'] as const)
    const n = 2 + Math.floor(rnd() * 5)
    const cols = Array.from({ length: n }, (_, i) => ({ name: `c${i} "q"`, type: pick(Object.keys(TYPES)) }))
    const defs = cols.map((c) => `"${c.name.replace(/"/g, '""')}" ${c.type}`)
    const key =
      shape === 'alias'
        ? ['k INTEGER PRIMARY KEY']
        : shape === 'autoincrement'
          ? ['k INTEGER PRIMARY KEY AUTOINCREMENT']
          : shape === 'heap'
            ? []
            : ['k TEXT NOT NULL', 'k2 INT NOT NULL']
    const tail = shape === 'key' || shape === 'without rowid' ? [', PRIMARY KEY (k, k2)'] : []
    const count = Math.floor(rnd() * 40)
    const inserts: string[] = []
    for (let i = 0; i < count; i++) {
      const k =
        shape === 'heap'
          ? []
          : shape === 'key' || shape === 'without rowid'
            ? [`'k${i % 7}'`, String(i)]
            : [String(i * 3 + 1)]
      inserts.push(`INSERT INTO "${name}" VALUES (${[...k, ...cols.map(() => pick(VALUES))].join(', ')})`)
    }
    exec(
      `DROP TABLE IF EXISTS "${name}"`,
      `CREATE TABLE "${name}" (${[...key, ...defs].join(', ')}${tail.join('')})${shape === 'without rowid' ? ' WITHOUT ROWID' : ''}`,
      ...inserts,
      ...(count > 3
        ? [`DELETE FROM "${name}" WHERE rowid % 5 = 2`].filter(() => shape !== 'without rowid')
        : []),
      `CREATE INDEX "${name}_i" ON "${name}" ("${cols[0]?.name.replace(/"/g, '""')}")`,
    )
    const quoted = (c: string) => `"${c.replace(/"/g, '""')}"`
    const read = async (columns: string[]) =>
      rows(
        `SELECT ${shape === 'without rowid' ? '' : 'rowid, '}${columns.map((c) => `typeof(${quoted(c)}), quote(${quoted(c)})`).join(', ')} FROM "${name}" ORDER BY ${shape === 'without rowid' ? 'k, k2' : 'rowid'}`,
      )
    for (let step = 0; step < 3; step++) {
      const p = await ddl.properties(s, table(name))
      const before = columnsOf(p)
      const free = before.filter((c) => !['k', 'k2'].includes(String(c.name)))
      const what = pick(['reorder', 'default', 'retype', 'drop', 'add', 'check', 'rename'] as const)
      let columns = before.map((c) => ({ ...c }))
      const chosen = pick(free).name
      const target = columns.find((c) => c.name === chosen) as Row
      let kept = before.map((c) => String(c.name))
      const renames = new Map<string, string>()
      if (what === 'reorder') columns = [...columns].sort(() => rnd() - 0.5)
      else if (what === 'default') target.default = pick(["'d'", '7', '(1 + 1)', null])
      else if (what === 'retype') target.type = pick(TYPES[String(target.type ?? '')] ?? ['']) || null
      else if (what === 'check') target.check = target.check == null ? '1' : null
      else if (what === 'drop' && free.length > 1 && target.name !== cols[0]?.name) {
        columns = columns.filter((c) => c !== target)
        kept = kept.filter((c) => c !== target.name)
      } else if (what === 'add') {
        // a unique column takes the same value in every record only when that value is NULL
        const unique = pick(['true', 'false'])
        columns.push({
          name: `n${step}`,
          type: 'TEXT',
          default: unique === 'true' ? null : pick(["'new'", null, '(2 * 2)']),
          unique,
        })
      } else if (what === 'rename') {
        renames.set(String(target.name), `${String(target.name)}_r${step}`)
        target.name = `${String(target.name)}_r${step}`
        // with something that is not done in place, so both happen in one change
        if (rnd() < 0.5) columns = [...columns].reverse()
      }
      const was = await read(kept)
      await ddl.apply(s, { ref: table(name), before: p, after: withColumns(p, columns) })
      expect(await read(kept.map((c) => renames.get(c) ?? c)), `${what} at step ${step}`).toEqual(was)
      expect(await one('PRAGMA integrity_check')).toBe('ok')
    }
    exec(`DROP TABLE "${name}"`)
  })
})
