import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type ServerInput, resolveConfig } from '@bettermyadmin/config'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { testApp } from '../support/app.ts'

/**
 * The forms of a SQLite server over the engine-neutral API: tables written by ALTER TABLE or
 * written again, emptied, copied within a file and into another, relations of the Designer, the
 * normalization wizard and find and replace. Who may change a file is decided by the rules of the
 * configuration: without the right to write, each of these routes refuses and nothing is written.
 */
// biome-ignore lint/suspicious/noExplicitAny: the tests assert on what they read
type Json = Record<string, any>
type App = ReturnType<typeof testApp>

let dir: string
let writer: App
let reader: App
const file = (name: string) => join(dir, `${name}.db`)

const client = (t: () => App) => ({
  post: async (path: string, body: unknown = {}) => {
    const r = await t().req('POST', path, body)
    return { ...r, json: r.json as Json }
  },
  get: async (path: string) => {
    const r = await t().req('GET', path)
    return { ...r, json: r.json as Json }
  },
})
const w = client(() => writer)
const r = client(() => reader)

const db = '/api/servers/1/databases/shop'
const tableRef = (name: string, database = 'shop') => [
  { kind: 'database', name: database },
  { kind: 'schema', name: 'main' },
  { kind: 'table', name },
]
const texts = (x: { json: Json }): string[] => (x.json.statements as Json[]).map((s) => s.text)

function read(name: string, sql: string): Array<Record<string, unknown>> {
  const d = new DatabaseSync(file(name), { readOnly: true })
  try {
    return d.prepare(sql).all() as Array<Record<string, unknown>>
  } finally {
    d.close()
  }
}
/** Everything a file holds: its schema and each table's records with their rowids. */
function dump(name: string): unknown {
  const schema = read(name, 'SELECT type, name, sql FROM sqlite_schema ORDER BY name')
  const data = schema
    .filter((x) => x.type === 'table' && !String(x.name).startsWith('sqlite_'))
    .map((x) => read(name, `SELECT * FROM "${String(x.name)}"`))
  return JSON.parse(JSON.stringify({ schema, data }, (_k, v) => (typeof v === 'bigint' ? String(v) : v)))
}
const FILES = ['shop', 'archive', 'vault', 'hidden']

function load(): void {
  for (const name of FILES) {
    const d = new DatabaseSync(file(name))
    d.exec(
      `PRAGMA foreign_keys = OFF;
       DROP VIEW IF EXISTS spenders;
       DROP TABLE IF EXISTS orders; DROP TABLE IF EXISTS customers; DROP TABLE IF EXISTS made;
       DROP TABLE IF EXISTS orders_copy; DROP TABLE IF EXISTS cities; DROP TABLE IF EXISTS stolen;
       CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, city TEXT, zip TEXT);
       CREATE TABLE orders (
         id INTEGER PRIMARY KEY,
         customer_id INTEGER NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
         total NUMERIC CHECK (total >= 0),
         note TEXT);
       CREATE INDEX orders_by_customer ON orders (customer_id);
       CREATE VIEW spenders AS SELECT customer_id, sum(total) AS spent FROM orders GROUP BY customer_id;
       CREATE TRIGGER orders_noted AFTER UPDATE OF note ON orders BEGIN SELECT 1; END;
       INSERT INTO customers VALUES (1, 'a@example.com', 'Ulm', '89073'), (2, 'b@example.com', 'Ulm', '89073'), (7, 'c@example.com', 'Bonn', '53111');
       INSERT INTO orders VALUES (10, 1, 5, 'first order'), (20, 1, 7.5, 'second order'), (35, 7, 0, NULL);`,
    )
    d.close()
  }
}

const rule = (name: string, allow: Record<string, string>, readOnly = false) => ({
  path: file(name),
  name,
  read_only: readOnly,
  allow,
})
const start = (files: NonNullable<ServerInput['sqlite_files']>): App =>
  testApp(
    resolveConfig({
      blowfish_secret: 'test-secret-test-secret-test-secret!',
      DataDir: '',
      Servers: [
        { engine: 'sqlite', auth_type: 'config', user: 'ada', single_user: true, sqlite_files: files },
      ],
    }),
  )

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bma-ddl-sqlite-'))
  load()
  writer = start([
    rule('shop', { write: 'ada' }),
    rule('archive', { write: 'ada' }),
    rule('vault', { open: 'ada', write: 'bob' }),
    rule('hidden', { open: 'bob', write: 'bob' }),
  ])
  await writer.req('GET', '/api/auth/state')
  // the same person where the rules let her open the shop and not change it
  reader = start([rule('shop', { open: 'ada', write: 'bob' }), rule('archive', { write: 'ada' })])
  await reader.req('GET', '/api/auth/state')
})
afterAll(async () => {
  for (const t of [writer, reader]) {
    await t.deps.engines.closeAll()
    await t.close()
  }
  rmSync(dir, { recursive: true, force: true })
})
beforeEach(async () => {
  await writer.deps.engines.closeAll()
  await reader.deps.engines.closeAll()
  load()
})

const FORMS = [
  'structure.create',
  'structure.alter',
  'structure.rename',
  'structure.duplicate',
  'structure.empty',
  'structure.normalize',
  'ddl.preview',
  'edit.findReplace',
  'edit.findReplaceRegex',
]
const capsOf = async (c: typeof w): Promise<string[]> => {
  const scope = await c.get(
    `/api/servers/1/scope?ref=${encodeURIComponent(JSON.stringify([{ kind: 'database', name: 'shop' }]))}`,
  )
  expect(scope.status, JSON.stringify(scope.json)).toBe(200)
  return scope.json.caps as string[]
}

describe('the forms of a file the person may change', () => {
  it('has the capabilities of the forms', async () => {
    expect(await capsOf(w)).toEqual(expect.arrayContaining(FORMS))
  })

  it('creates a table from the form, previewed first', async () => {
    const column = (name: string, more: Record<string, string> = {}) => ({
      map: { name, type: 'TEXT', ...more },
    })
    const change = {
      ref: tableRef('made'),
      before: null,
      after: {
        kind: 'table',
        values: {
          name: 'made',
          columns: {
            list: [
              column('id', { type: 'INTEGER', primaryKey: 'true', autoincrement: 'true' }),
              column('code', { notNull: 'true', unique: 'true' }),
            ],
          },
          strict: 'true',
        },
      },
    }
    const shown = await w.post(`${db}/objects/changes/preview`, change)
    expect(shown.status, JSON.stringify(shown.json)).toBe(200)
    expect(texts(shown).join('\n')).toContain('CREATE TABLE "main"."made"')
    expect(read('shop', "SELECT count(*) AS n FROM sqlite_schema WHERE name = 'made'")[0]?.n).toBe(0)
    const ran = await w.post(`${db}/objects/changes`, change)
    expect(ran.status, JSON.stringify(ran.json)).toBe(200)
    expect(texts(ran)).toEqual(texts(shown))
    expect(String(read('shop', "SELECT sql FROM sqlite_schema WHERE name = 'made'")[0]?.sql)).toMatch(
      /STRICT$/,
    )
  })

  it('writes a table again when ALTER TABLE cannot make the change, and keeps what belongs to it', async () => {
    const before = (await w.post(`${db}/objects/properties`, { ref: tableRef('orders') })).json
    expect(before.kind, JSON.stringify(before)).toBe('table')
    const columns = (before.values.columns.list as Json[]).map((c) =>
      c.map.name === 'note' ? { map: { ...c.map, notNull: 'false', type: 'VARCHAR(80)' } } : c,
    )
    const change = {
      ref: tableRef('orders'),
      before,
      after: { kind: 'table', values: { ...before.values, columns: { list: columns } } },
    }
    const shown = texts(await w.post(`${db}/objects/changes/preview`, change))
    expect(shown).toContain('BEGIN')
    expect(shown).toContain('PRAGMA "main".foreign_key_check')
    const was = dump('shop') as { data: unknown[] }
    const ran = await w.post(`${db}/objects/changes`, change)
    expect(ran.status, JSON.stringify(ran.json)).toBe(200)
    const now = dump('shop') as { schema: Json[]; data: unknown[] }
    expect(now.data).toEqual(was.data)
    expect(now.schema.map((x) => x.name)).toEqual(
      expect.arrayContaining(['orders', 'orders_by_customer', 'orders_noted', 'spenders']),
    )
    expect(String(now.schema.find((x) => x.name === 'orders')?.sql)).toContain('VARCHAR(80)')
    expect(read('shop', 'SELECT spent FROM spenders ORDER BY customer_id').map((x) => x.spent)).toEqual([
      12.5, 0,
    ])
  })

  it('refuses a change that would break the records of another table, and changes nothing', async () => {
    const before = (await w.post(`${db}/objects/properties`, { ref: tableRef('customers') })).json
    const was = dump('shop')
    // without the column the orders refer to
    const columns = (before.values.columns.list as Json[]).filter((c) => c.map.name !== 'id')
    const ran = await w.post(`${db}/objects/changes`, {
      ref: tableRef('customers'),
      before,
      after: { kind: 'table', values: { ...before.values, columns: { list: columns } } },
    })
    expect(ran.status).toBeGreaterThanOrEqual(400)
    expect(dump('shop')).toEqual(was)
  })

  it('empties a table: the statement first, then every record and nothing else', async () => {
    const shown = await w.post(`${db}/objects/empty/preview`, { ref: tableRef('orders') })
    expect(shown.status, JSON.stringify(shown.json)).toBe(200)
    expect(texts(shown)).toEqual(['DELETE FROM "main"."orders"'])
    expect(read('shop', 'SELECT count(*) AS n FROM orders')[0]?.n).toBe(3)
    const ran = await w.post(`${db}/objects/empty`, { ref: tableRef('orders') })
    expect(ran.status, JSON.stringify(ran.json)).toBe(200)
    expect(read('shop', 'SELECT count(*) AS n FROM orders')[0]?.n).toBe(0)
    expect(
      read('shop', "SELECT name FROM sqlite_schema WHERE tbl_name = 'orders' ORDER BY name").map(
        (x) => x.name,
      ),
    ).toEqual(['orders', 'orders_by_customer', 'orders_noted'])
    expect(read('shop', 'SELECT count(*) AS n FROM customers')[0]?.n).toBe(3)
    // a table that is not there
    expect((await w.post(`${db}/objects/empty`, { ref: tableRef('nothing') })).status).toBe(404)
  })

  it('copies a table within the file and into another file the person may change', async () => {
    const within = {
      source: tableRef('orders'),
      target: tableRef('orders_copy'),
      content: 'structure_and_data',
    }
    const one = await w.post(`${db}/objects/copy`, within)
    expect(one.status, JSON.stringify(one.json)).toBe(200)
    expect(one.json.byDump).toBe(false)
    expect(read('shop', 'SELECT id, note FROM orders_copy ORDER BY id')).toEqual(
      read('shop', 'SELECT id, note FROM orders ORDER BY id'),
    )
    // into the other file, under another name: the engine attaches it, no dump is involved
    const across = { ...within, target: tableRef('stolen', 'archive') }
    const shown = await w.post(`${db}/objects/copy/preview`, across)
    expect(shown.status, JSON.stringify(shown.json)).toBe(200)
    expect(shown.json.byDump).toBe(false)
    expect(texts(shown)[0]).toBe(`ATTACH 'archive' AS "bma_copy_target"`)
    expect(read('archive', "SELECT count(*) AS n FROM sqlite_schema WHERE name = 'stolen'")[0]?.n).toBe(0)
    const two = await w.post(`${db}/objects/copy`, across)
    expect(two.status, JSON.stringify(two.json)).toBe(200)
    expect(read('archive', 'SELECT id, total FROM stolen ORDER BY id')).toEqual(
      read('shop', 'SELECT id, total FROM orders ORDER BY id'),
    )
  })

  it.each([
    ['a file she may open and not change', 'vault', 403],
    ['a file she does not see', 'hidden', 404],
    ['a file no rule names', 'nowhere', 404],
    ['a path', '/etc/passwd', 404],
  ])('refuses a copy into %s', async (_what, database, status) => {
    const was = FILES.map(dump)
    for (const content of ['structure_and_data', 'structure', 'data']) {
      const copy = {
        source: tableRef('orders'),
        target: tableRef(content === 'data' ? 'orders' : 'stolen', database),
        content,
      }
      for (const path of ['objects/copy/preview', 'objects/copy']) {
        const got = await w.post(`${db}/${path}`, copy)
        expect(got.status, `${path} ${content} ${JSON.stringify(got.json)}`).toBe(status)
      }
    }
    expect(FILES.map(dump)).toEqual(was)
  })

  it('adds and removes a relation of the Designer by writing the table again', async () => {
    const d = new DatabaseSync(file('shop'))
    d.exec("CREATE TABLE cities (name TEXT PRIMARY KEY); INSERT INTO cities VALUES ('Ulm'), ('Bonn')")
    d.close()
    const add = {
      action: 'add',
      source: { owner: 'main', table: 'customers', field: 'city' },
      target: { owner: 'main', table: 'cities', field: 'name' },
      onDelete: 'SET NULL',
    }
    const shown = await w.post(`${db}/designer/relation`, add)
    expect(shown.status, JSON.stringify(shown.json)).toBe(200)
    expect(texts(shown).join('\n')).toContain('REFERENCES "cities" ("name") ON DELETE SET NULL')
    const was = read('shop', 'SELECT * FROM customers ORDER BY id')
    const ran = await w.post(`${db}/designer/relation`, { ...add, apply: true })
    expect(ran.status, JSON.stringify(ran.json)).toBe(200)
    expect(read('shop', 'SELECT * FROM customers ORDER BY id')).toEqual(was)
    const keys = read(
      'shop',
      'SELECT "table", "from", "to", on_delete FROM pragma_foreign_key_list(\'customers\')',
    )
    expect(keys).toEqual([{ table: 'cities', from: 'city', to: 'name', on_delete: 'SET NULL' }])
    // the orders still refer to the customers
    expect(read('shop', 'PRAGMA foreign_key_check')).toEqual([])
    const page = await w.get(`${db}/designer`)
    expect(page.status, JSON.stringify(page.json)).toBe(200)
    const dropped = await w.post(`${db}/designer/relation`, {
      action: 'drop',
      apply: true,
      owner: 'main',
      table: 'customers',
      constraint: 'customers_city_fkey',
    })
    expect(dropped.status, JSON.stringify(dropped.json)).toBe(200)
    expect(read('shop', "SELECT count(*) AS n FROM pragma_foreign_key_list('customers')")[0]?.n).toBe(0)
    expect(read('shop', 'SELECT * FROM customers ORDER BY id')).toEqual(was)
  })

  it('refuses a relation the records do not keep, and changes nothing', async () => {
    const d = new DatabaseSync(file('shop'))
    d.exec("CREATE TABLE cities (name TEXT PRIMARY KEY); INSERT INTO cities VALUES ('Ulm')")
    d.close()
    const was = dump('shop')
    const ran = await w.post(`${db}/designer/relation`, {
      action: 'add',
      apply: true,
      source: { owner: 'main', table: 'customers', field: 'city' },
      target: { owner: 'main', table: 'cities', field: 'name' },
    })
    expect(ran.status).toBeGreaterThanOrEqual(400)
    expect(JSON.stringify(ran.json)).toContain('Nothing was changed')
    expect(dump('shop')).toEqual(was)
  })

  it('runs a step of the normalization wizard', async () => {
    const facts = await w.post(`${db}/objects/normalize/facts`, { ref: tableRef('customers') })
    expect(facts.status, JSON.stringify(facts.json)).toBe(200)
    expect(facts.json.primaryKey).toEqual(['id'])
    const deps = await w.post(`${db}/objects/normalize/dependencies`, { ref: tableRef('customers') })
    expect(deps.status, JSON.stringify(deps.json)).toBe(200)
  })

  it('finds and replaces in a text field', async () => {
    const base = `${db}/schemas/main/tables/orders`
    const shown = await w.post(`${base}/replace/preview`, {
      field: ['note'],
      find: 'order',
      replaceWith: 'sale',
    })
    expect(shown.status, JSON.stringify(shown.json)).toBe(200)
    expect(shown.json.rows).toEqual([
      { original: 'first order', replaced: 'first sale', count: 1 },
      { original: 'second order', replaced: 'second sale', count: 1 },
    ])
    const ran = await w.post(`${base}/replace`, {
      field: ['note'],
      find: '^(\\w+) order$',
      replaceWith: 'order, $1',
      regex: true,
    })
    expect(ran.status, JSON.stringify(ran.json)).toBe(200)
    expect(ran.json.affected).toBe(2)
    expect(read('shop', 'SELECT note FROM orders ORDER BY id').map((x) => x.note)).toEqual([
      'order, first',
      'order, second',
      null,
    ])
  })
})

describe('the forms of a file the person may open and not change', () => {
  it('has none of the capabilities of the forms', async () => {
    const caps = await capsOf(r)
    for (const key of [...FORMS, 'edit.rows']) expect(caps, key).not.toContain(key)
    // and still reads the file
    const page = await r.get(`${db}/schemas/main/tables/orders`)
    expect(page.status, JSON.stringify(page.json)).toBe(200)
  })

  it('is refused by every route that would change it, preview or not, and nothing is written', async () => {
    const was = [dump('shop'), dump('archive')]
    const properties = (await w.post(`${db}/objects/properties`, { ref: tableRef('orders') })).json
    const create = {
      ref: tableRef('made'),
      before: null,
      after: {
        kind: 'table',
        values: { name: 'made', columns: { list: [{ map: { name: 'a', type: 'TEXT' } }] } },
      },
    }
    const copy = {
      source: tableRef('orders'),
      target: tableRef('orders_copy'),
      content: 'structure_and_data',
    }
    const relation = {
      action: 'add',
      source: { owner: 'main', table: 'orders', field: 'note' },
      target: { owner: 'main', table: 'customers', field: 'email' },
    }
    const step = { kind: 'split', key: ['zip'], dependents: ['city'], target: 'cities' }
    const base = `${db}/schemas/main/tables/orders`
    const asked: [string, unknown][] = [
      ['objects/changes/preview', create],
      ['objects/changes', create],
      ['objects/changes', { ref: tableRef('orders'), before: properties, after: null }],
      [
        'objects/changes',
        {
          ref: tableRef('orders'),
          before: properties,
          after: { ...properties, values: { ...properties.values, name: 'o2' } },
        },
      ],
      ['objects/empty/preview', { ref: tableRef('orders') }],
      ['objects/empty', { ref: tableRef('orders') }],
      ['objects/copy/options', { ref: tableRef('orders') }],
      ['objects/copy/preview', copy],
      ['objects/copy', copy],
      // not even into a file she may change: the forms belong to the file that is open
      ['objects/copy', { ...copy, target: tableRef('stolen', 'archive') }],
      ['designer/relation', relation],
      ['designer/relation', { ...relation, apply: true }],
      ['objects/normalize/facts', { ref: tableRef('customers') }],
      ['objects/normalize/preview', { ref: tableRef('customers'), step }],
      ['objects/normalize', { ref: tableRef('customers'), step }],
    ]
    for (const [path, body] of asked) {
      const got = await r.post(`${db}/${path}`, body)
      expect(got.status, `${path}: ${JSON.stringify(got.json)}`).toBe(404)
      expect(got.json.error.code, path).toBe('UNSUPPORTED')
    }
    for (const path of ['replace/preview', 'replace']) {
      const got = await r.post(`${base}/${path}`, { field: ['note'], find: 'order', replaceWith: 'x' })
      expect(got.status, `${path}: ${JSON.stringify(got.json)}`).toBe(404)
    }
    expect([dump('shop'), dump('archive')]).toEqual(was)
  })
})
