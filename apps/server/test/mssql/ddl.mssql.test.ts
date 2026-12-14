import { resolveConfig } from '@bettermyadmin/config'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  CREDS,
  SERVER,
  admin,
  adminRows,
  dropDatabase,
  freshDatabase,
  named,
} from '../../../../packages/engine-mssql/test/db/support.ts'
import { testApp } from '../support/app.ts'

/**
 * The structure routes on a SQL Server: the forms of the `ddl` port (a preview runs nothing, an
 * apply runs what the preview showed), the statement of a routine's Execute form, a relation drawn
 * in the designer, a copy of a table, a step of the normalization wizard and find and replace.
 * Everything runs as the login of the session: a login the server gives no right is refused by
 * the server, in its words.
 */
// biome-ignore lint/suspicious/noExplicitAny: the tests assert on what they read
type Json = Record<string, any>

const DB = named('routes')
const OTHER = named('routes_other')
const COPY = named('routes_copy')
const LOGIN = named('routes_reader')
const PASSWORD = 'Reader-Pass-2026!'
let t: ReturnType<typeof testApp>
let reader: ReturnType<typeof testApp>
const post = async (path: string, body: unknown = {}, app = t) => {
  const r = await app.req('POST', path, body)
  return { ...r, json: r.json as Json }
}
const get = async (path: string) => {
  const r = await t.req('GET', path)
  return { ...r, json: r.json as Json }
}
const db = `/api/servers/1/databases/${encodeURIComponent(DB)}`
const at = (...path: [string, string][]) => [
  { kind: 'database', name: DB },
  ...path.map(([kind, name]) => ({ kind, name })),
]
const texts = (json: Json): string[] => (json.statements as { text: string }[]).map((x) => x.text)
const scalar = async (text: string, database = DB) => (await adminRows(database, text))[0]?.[0] ?? null
const list = (rows: Record<string, unknown>[]) => ({ list: rows.map((map) => ({ map })) })

const config = (user: string, password: string) =>
  resolveConfig({
    blowfish_secret: 'test-secret-test-secret-test-secret!',
    Servers: [
      {
        host: String(SERVER.host),
        port: Number(SERVER.port),
        engine: 'mssql',
        trust_server_certificate: true,
        auth_type: 'config',
        user,
        password,
      },
    ],
  })

beforeAll(async () => {
  await freshDatabase(DB)
  await freshDatabase(OTHER)
  await admin('master', `IF SUSER_ID(N'${LOGIN}') IS NOT NULL DROP LOGIN [${LOGIN}]`)
  await admin('master', `CREATE LOGIN [${LOGIN}] WITH PASSWORD = '${PASSWORD}', CHECK_POLICY = OFF`)
  await admin(
    DB,
    'CREATE SCHEMA shop',
    'CREATE TABLE shop.customers (id int NOT NULL CONSTRAINT pk_customers PRIMARY KEY, name nvarchar(40) NOT NULL)',
    'CREATE TABLE shop.orders (id int NOT NULL CONSTRAINT pk_orders PRIMARY KEY, customer_id int NOT NULL, note nvarchar(100) NULL)',
    'CREATE TABLE shop.heap (a int NULL, b nvarchar(20) NULL)',
    `CREATE TABLE shop.flat (id int NOT NULL, line int NOT NULL, city nvarchar(40) NULL, qty int NULL,
       CONSTRAINT pk_flat PRIMARY KEY (id, line))`,
    "INSERT INTO shop.customers VALUES (1, N'Ann'), (2, N'Bob')",
    "INSERT INTO shop.orders VALUES (1, 1, N'red apple'), (2, 2, N'green apple'), (3, 2, N'pear')",
    "INSERT INTO shop.heap VALUES (1, N'x'), (2, N'y')",
    "INSERT INTO shop.flat VALUES (1, 1, N'Oslo', 3), (1, 2, N'Oslo', 4), (2, 1, N'Rome', 5)",
    `CREATE PROCEDURE shop.add_note @order int, @note nvarchar(100) = N'none', @count int OUTPUT AS
       BEGIN UPDATE shop.orders SET note = @note WHERE id = @order; SET @count = @@ROWCOUNT; RETURN 7 END`,
    'CREATE FUNCTION shop.twice (@n int) RETURNS int AS BEGIN RETURN @n * 2 END',
    `CREATE USER [${LOGIN}] FOR LOGIN [${LOGIN}]`,
    `ALTER ROLE db_datareader ADD MEMBER [${LOGIN}]`,
  )
  t = testApp(config(CREDS.user, CREDS.password))
  reader = testApp(config(LOGIN, PASSWORD))
  await t.req('GET', '/api/auth/state')
  await reader.req('GET', '/api/auth/state')
}, 120_000)
afterAll(async () => {
  await t.deps.engines.closeAll()
  await t.close()
  await reader.deps.engines.closeAll()
  await reader.close()
  await dropDatabase(DB)
  await dropDatabase(OTHER)
  await dropDatabase(COPY)
  await admin('master', `IF SUSER_ID(N'${LOGIN}') IS NOT NULL DROP LOGIN [${LOGIN}]`)
})

describe('the forms of objects on a SQL Server', () => {
  it('describes its kinds and lists the objects of a schema', async () => {
    const kinds = await get(`${db}/objects/kinds`)
    expect(kinds.status, JSON.stringify(kinds.json)).toBe(200)
    expect((kinds.json.kinds as { kind: string }[]).map((k) => k.kind)).toEqual(
      expect.arrayContaining(['database', 'schema', 'table', 'index', 'constraint', 'sequence', 'synonym']),
    )
    const tables = await post(`${db}/objects/list`, { parent: at(['schema', 'shop']), kind: 'table' })
    expect(tables.status, JSON.stringify(tables.json)).toBe(200)
    expect((tables.json.objects as { label: string }[]).map((o) => o.label)).toEqual(
      expect.arrayContaining(['customers', 'orders', 'heap']),
    )
  })

  it('previews a new table without making it, then makes, alters and drops it', async () => {
    const ref = at(['schema', 'shop'], ['table', 'parcel'])
    const values = {
      name: 'parcel',
      columns: list([
        { name: 'id', type: 'int', identity: 'true', primaryKey: 'true' },
        { name: 'label', type: 'nvarchar(30)', notNull: 'true', default: "N'new'" },
      ]),
    }
    const change = { ref, before: null, after: { kind: 'table', values } }
    const preview = await post(`${db}/objects/changes/preview`, change)
    expect(preview.status, JSON.stringify(preview.json)).toBe(200)
    expect(texts(preview.json)[0]).toContain('CREATE TABLE [shop].[parcel]')
    expect(await scalar("SELECT OBJECT_ID(N'shop.parcel')")).toBeNull()

    const made = await post(`${db}/objects/changes`, change)
    expect(made.status, JSON.stringify(made.json)).toBe(200)
    expect(texts(made.json)).toEqual(texts(preview.json))
    expect(await scalar("SELECT OBJECT_ID(N'shop.parcel')")).not.toBeNull()

    const read = await post(`${db}/objects/properties`, { ref })
    expect(read.status, JSON.stringify(read.json)).toBe(200)
    const before = { kind: read.json.kind, values: read.json.values }
    const columns = (before.values.columns.list as { map: Json }[]).map((c) => c.map)
    expect(columns.map((c) => c.name)).toEqual(['id', 'label'])
    // a wider column that has a default: the default is dropped and put back around the change
    const wider = columns.map((c) => (c.name === 'label' ? { ...c, type: 'nvarchar(60)' } : c))
    const altered = await post(`${db}/objects/changes`, {
      ref,
      before,
      after: { kind: 'table', values: { ...before.values, columns: list(wider) } },
    })
    expect(altered.status, JSON.stringify(altered.json)).toBe(200)
    expect(texts(altered.json).join('\n')).toContain('ALTER COLUMN [label] nvarchar(60) NOT NULL')
    expect(
      await scalar(
        "SELECT max_length FROM sys.columns WHERE object_id = OBJECT_ID(N'shop.parcel') AND name = N'label'",
      ),
    ).toBe('120')
    expect(
      await scalar(
        "SELECT COUNT(*) FROM sys.default_constraints WHERE parent_object_id = OBJECT_ID(N'shop.parcel')",
      ),
    ).toBe('1')

    const again = await post(`${db}/objects/properties`, { ref })
    const dropped = await post(`${db}/objects/changes`, {
      ref,
      before: { kind: again.json.kind, values: again.json.values },
      after: null,
    })
    expect(dropped.status, JSON.stringify(dropped.json)).toBe(200)
    expect(texts(dropped.json)).toEqual(['DROP TABLE [shop].[parcel]'])
    expect(await scalar("SELECT OBJECT_ID(N'shop.parcel')")).toBeNull()
  })

  it('writes the statement of the Execute form of a procedure and of a function', async () => {
    const facts = await post(`${db}/objects/facts`, {
      ref: at(['schema', 'shop'], ['procedure', 'add_note']),
    })
    expect(facts.status, JSON.stringify(facts.json)).toBe(200)
    const call = await post(`${db}/objects/statement`, {
      ref: at(['schema', 'shop'], ['procedure', 'add_note']),
      action: 'invoke',
      values: [{ value: '3' }, { default: true }],
    })
    expect(call.status, JSON.stringify(call.json)).toBe(200)
    const text = texts(call.json).join('\n')
    expect(text).toContain('EXEC @return_value = [shop].[add_note]')
    expect(text).toContain('@count = @count OUTPUT')
    expect(text).not.toContain('@note =')
    // the statement runs as written: the return value and the output parameter come back as a row
    const rows = await adminRows(DB, text)
    expect(rows.at(-1)).toEqual(['7', '1'])
    expect(await scalar('SELECT note FROM shop.orders WHERE id = 3')).toBe('none')

    const fn = await post(`${db}/objects/statement`, {
      ref: at(['schema', 'shop'], ['function', 'twice']),
      action: 'invoke',
      values: [{ value: '21' }],
    })
    expect(fn.status, JSON.stringify(fn.json)).toBe(200)
    expect((await adminRows(DB, texts(fn.json).join('\n')))[0]).toEqual(['42'])
  })

  it('refuses a change the server does not give the login, in the words of the server', async () => {
    const ref = at(['schema', 'shop'], ['table', 'not_mine'])
    const r = await post(
      `${db}/objects/changes`,
      {
        ref,
        before: null,
        after: { kind: 'table', values: { name: 'not_mine', columns: list([{ name: 'id', type: 'int' }]) } },
      },
      reader,
    )
    expect(r.status).toBeGreaterThanOrEqual(400)
    expect(JSON.stringify(r.json)).toMatch(/permission/i)
    expect(await scalar("SELECT OBJECT_ID(N'shop.not_mine')")).toBeNull()
    // what the login may read, it reads
    const seen = await post(`${db}/schemas/shop/tables/orders/browse`, {}, reader)
    expect(seen.status, JSON.stringify(seen.json)).toBe(200)
    // and the catalogue says who may alter the table: what hangs on that follows it
    const path = `${db}/schemas/shop/tables/orders/transformations`
    expect((await t.req('GET', path)).json).toMatchObject({ editable: true })
    expect((await reader.req('GET', path)).json).toMatchObject({ editable: false })
  })
})

describe('the designer on a SQL Server', () => {
  it('adds a relation after a preview that runs nothing, and removes it', async () => {
    const page = await get(`${db}/designer`)
    expect(page.status, JSON.stringify(page.json)).toBe(200)
    expect(page.json.relationRules).toEqual(['NO ACTION', 'CASCADE', 'SET NULL', 'SET DEFAULT'])
    const add = {
      action: 'add',
      source: { owner: 'shop', table: 'orders', field: 'customer_id' },
      target: { owner: 'shop', table: 'customers', field: 'id' },
      onDelete: 'CASCADE',
    }
    const preview = await post(`${db}/designer/relation`, add)
    expect(preview.status, JSON.stringify(preview.json)).toBe(200)
    expect(texts(preview.json).join('\n')).toContain(
      'FOREIGN KEY ([customer_id]) REFERENCES [shop].[customers] ([id])',
    )
    expect(texts(preview.json).join('\n')).toContain('ON DELETE CASCADE')
    const count = () =>
      scalar("SELECT COUNT(*) FROM sys.foreign_keys WHERE parent_object_id = OBJECT_ID(N'shop.orders')")
    expect(await count()).toBe('0')
    const made = await post(`${db}/designer/relation`, { ...add, apply: true })
    expect(made.status, JSON.stringify(made.json)).toBe(200)
    expect(await count()).toBe('1')
    const name = String(
      await scalar("SELECT name FROM sys.foreign_keys WHERE parent_object_id = OBJECT_ID(N'shop.orders')"),
    )
    const shown = await get(`${db}/designer`)
    expect(JSON.stringify(shown.json.relations)).toContain('customer_id')
    const dropped = await post(`${db}/designer/relation`, {
      action: 'drop',
      apply: true,
      owner: 'shop',
      table: 'orders',
      constraint: name,
    })
    expect(dropped.status, JSON.stringify(dropped.json)).toBe(200)
    expect(await count()).toBe('0')
  })
})

describe('copies of a table on a SQL Server', () => {
  it('copies structure and data in the schema, and into another database of the server', async () => {
    const source = at(['schema', 'shop'], ['table', 'orders'])
    const options = await post(`${db}/objects/copy/options`, { ref: source })
    expect(options.status, JSON.stringify(options.json)).toBe(200)
    expect(options.json.contents).toEqual(expect.arrayContaining(['structure', 'data', 'structure_and_data']))

    const copy = {
      source,
      target: at(['schema', 'shop'], ['table', 'orders_copy']),
      content: 'structure_and_data',
    }
    const preview = await post(`${db}/objects/copy/preview`, copy)
    expect(preview.status, JSON.stringify(preview.json)).toBe(200)
    expect(preview.json.byDump).toBe(false)
    expect(await scalar("SELECT OBJECT_ID(N'shop.orders_copy')")).toBeNull()
    const made = await post(`${db}/objects/copy`, copy)
    expect(made.status, JSON.stringify(made.json)).toBe(200)
    expect(await scalar('SELECT COUNT(*) FROM shop.orders_copy')).toBe('3')

    const across = await post(`${db}/objects/copy`, {
      source,
      target: [
        { kind: 'database', name: OTHER },
        { kind: 'schema', name: 'dbo' },
        { kind: 'table', name: 'orders' },
      ],
      content: 'structure',
    })
    expect(across.status, JSON.stringify(across.json)).toBe(200)
    expect(across.json.byDump).toBe(false)
    expect(await scalar('SELECT COUNT(*) FROM dbo.orders', OTHER)).toBe('0')
    expect(
      await scalar(
        "SELECT COUNT(*) FROM sys.key_constraints WHERE parent_object_id = OBJECT_ID(N'dbo.orders')",
        OTHER,
      ),
    ).toBe('1')
  })
})

describe('a copy of a database, and emptying a table, on a SQL Server', () => {
  it('copies a whole database through its dump, after a preview that makes nothing', async () => {
    await dropDatabase(COPY)
    const copy = {
      source: [{ kind: 'database', name: DB }],
      target: [{ kind: 'database', name: COPY }],
      content: 'structure_and_data',
    }
    const preview = await post('/api/servers/1/objects/copy/preview', copy)
    expect(preview.status, JSON.stringify(preview.json)).toBe(200)
    expect(preview.json.byDump).toBe(true)
    expect(texts(preview.json)[0]).toMatch(/^CREATE DATABASE/)
    expect(await scalar(`SELECT DB_ID(N'${COPY}')`, 'master')).toBeNull()
    const made = await post('/api/servers/1/objects/copy', copy)
    expect(made.status, JSON.stringify(made.json)).toBe(200)
    expect(made.json.byDump).toBe(true)
    expect(await scalar('SELECT COUNT(*) FROM shop.orders', COPY)).toBe('3')
    expect(await scalar("SELECT OBJECT_ID(N'shop.add_note')", COPY)).not.toBeNull()
  })

  it('empties a table after a preview, and the server refuses one a key refers to', async () => {
    await admin(
      DB,
      'CREATE TABLE shop.scratch (id int IDENTITY(1, 1) NOT NULL PRIMARY KEY, v int NULL)',
      'INSERT INTO shop.scratch (v) VALUES (1), (2)',
    )
    const ref = at(['schema', 'shop'], ['table', 'scratch'])
    const preview = await post(`${db}/objects/empty/preview`, { ref })
    expect(preview.status, JSON.stringify(preview.json)).toBe(200)
    expect(texts(preview.json)).toEqual(['TRUNCATE TABLE [shop].[scratch]'])
    expect(await scalar('SELECT COUNT(*) FROM shop.scratch')).toBe('2')
    const ran = await post(`${db}/objects/empty`, { ref })
    expect(ran.status, JSON.stringify(ran.json)).toBe(200)
    expect(await scalar('SELECT COUNT(*) FROM shop.scratch')).toBe('0')

    await admin(
      DB,
      'CREATE TABLE shop.scratch_child (id int NOT NULL PRIMARY KEY, s int NULL REFERENCES shop.scratch (id))',
    )
    await admin(DB, 'INSERT INTO shop.scratch (v) VALUES (3)')
    const refused = await post(`${db}/objects/empty`, { ref })
    expect(refused.status).toBeGreaterThanOrEqual(400)
    expect(await scalar('SELECT COUNT(*) FROM shop.scratch')).toBe('1')

    const reading = await post(
      `${db}/objects/empty`,
      { ref: at(['schema', 'shop'], ['table', 'orders']) },
      reader,
    )
    expect(reading.status).toBeGreaterThanOrEqual(400)
    expect(await scalar('SELECT COUNT(*) FROM shop.orders')).toBe('3')
    await admin(DB, 'DROP TABLE shop.scratch_child', 'DROP TABLE shop.scratch')
  })
})

describe('normalization on a SQL Server', () => {
  const ref = at(['schema', 'shop'], ['table', 'flat'])
  it('finds what a part of the key decides and splits it off after a preview', async () => {
    const facts = await post(`${db}/objects/normalize/facts`, { ref })
    expect(facts.status, JSON.stringify(facts.json)).toBe(200)
    expect(facts.json.primaryKey).toEqual(['id', 'line'])
    const found = await post(`${db}/objects/normalize/dependencies`, { ref })
    expect(found.status, JSON.stringify(found.json)).toBe(200)
    expect(found.json.dependencies).toContainEqual({ determinant: ['id'], dependents: ['city'] })

    const step = { ref, step: { kind: 'split', key: ['id'], dependents: ['city'], target: 'flat_city' } }
    const preview = await post(`${db}/objects/normalize/preview`, step)
    expect(preview.status, JSON.stringify(preview.json)).toBe(200)
    expect(texts(preview.json).length).toBeGreaterThan(0)
    expect(await scalar("SELECT OBJECT_ID(N'shop.flat_city')")).toBeNull()
    const done = await post(`${db}/objects/normalize`, step)
    expect(done.status, JSON.stringify(done.json)).toBe(200)
    expect(await scalar('SELECT COUNT(*) FROM shop.flat_city')).toBe('2')
    expect(await scalar("SELECT COL_LENGTH(N'shop.flat', N'city')")).toBeNull()
  })
})

describe('find and replace, and the order of rows, on a SQL Server', () => {
  const table = `${db}/schemas/shop/tables/orders`
  it('previews and replaces a text, and takes a regular expression only where the server has them', async () => {
    const body = { field: ['note'], find: 'apple', replaceWith: 'plum' }
    const preview = await post(`${table}/replace/preview`, body)
    expect(preview.status, JSON.stringify(preview.json)).toBe(200)
    expect(preview.json.rows).toEqual(
      expect.arrayContaining([
        { original: 'red apple', replaced: 'red plum', count: 1 },
        { original: 'green apple', replaced: 'green plum', count: 1 },
      ]),
    )
    expect(await scalar("SELECT COUNT(*) FROM shop.orders WHERE note LIKE N'%plum'")).toBe('0')
    const done = await post(`${table}/replace`, body)
    expect(done.status, JSON.stringify(done.json)).toBe(200)
    expect(done.json.affected).toBe(2)
    expect(await scalar("SELECT COUNT(*) FROM shop.orders WHERE note LIKE N'%plum'")).toBe('2')

    const scope = await get('/api/servers/1')
    const regex = (scope.json.caps as string[]).includes('edit.findReplaceRegex')
    const major = Number(String(await scalar("SELECT SERVERPROPERTY('ProductMajorVersion')")))
    expect(regex).toBe(major >= 17)
    const r = await post(`${table}/replace/preview`, {
      field: ['note'],
      find: 'p(l|e)',
      replaceWith: 'X',
      regex: true,
    })
    if (regex) {
      expect(r.status, JSON.stringify(r.json)).toBe(200)
      expect((r.json.rows as unknown[]).length).toBeGreaterThan(0)
    } else {
      expect(r.status).toBeGreaterThanOrEqual(400)
    }
  })

  it('says that a table without a key is read in no steady order, until a sort is chosen', async () => {
    const heap = await post(`${db}/schemas/shop/tables/heap/browse`, {})
    expect(heap.status, JSON.stringify(heap.json)).toBe(200)
    expect(heap.json.unstableOrder).toBe(true)
    const keyed = await post(`${table}/browse`, {})
    expect(keyed.json.unstableOrder).toBeUndefined()
  })
})
