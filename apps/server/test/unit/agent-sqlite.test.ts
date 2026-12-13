import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type ConfigInput, type ServerInput, resolveConfig } from '@bettermyadmin/config'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { type AgentClient, type Any, agentClient, mcpHandshake } from '../support/agent.ts'
import { testApp } from '../support/app.ts'

/**
 * The agent API and its MCP endpoint on a SQLite server (docs/features/16-agent-api.md). SQLite
 * has no accounts: who the request is decides which files it sees and which it may change, by the
 * access rules of the configuration, exactly as in the browser.
 */
let root: string
let dir: string
let t: ReturnType<typeof testApp> | undefined
const a: AgentClient = agentClient(() => t!.app, null)

const start = (server: ServerInput, o: ConfigInput = {}) => {
  t = testApp(
    resolveConfig(
      {
        blowfish_secret: 'test-secret-test-secret-test-secret!',
        DataDir: '',
        Servers: [{ engine: 'sqlite', ...server }],
      },
      { AgentApi: true, ...o },
    ),
  )
}
const rows = (file: string, sql: string) => {
  const db = new DatabaseSync(join(root, file))
  try {
    return db.prepare(sql).all() as Array<Record<string, unknown>>
  } finally {
    db.close()
  }
}
/** One person, by configuration, who may change the shop. */
const single = (write = true): ServerInput => ({
  auth_type: 'config',
  user: 'ada',
  single_user: true,
  sqlite_files: [
    {
      path: join(root, 'shop.db'),
      name: 'shop',
      read_only: false,
      ...(write ? { allow: { write: 'ada' } } : {}),
    },
  ],
})

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'bma-agent-sqlite-'))
  const db = new DatabaseSync(join(root, 'shop.db'))
  db.exec(
    `CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT DEFAULT 'anon');
     CREATE TABLE orders (
       id INTEGER PRIMARY KEY,
       customer_id INTEGER NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
       total NUMERIC CHECK (total >= 0),
       payload BLOB);
     CREATE INDEX orders_by_customer ON orders (customer_id, total);
     CREATE VIEW big_orders AS SELECT id, total FROM orders WHERE total > 100;
     INSERT INTO customers (email) VALUES ('a@example.com'), ('b@example.com');
     INSERT INTO orders VALUES (9007199254740993, 1, 150, x'00ff'), (2, 1, NULL, NULL), (3, 2, 7, NULL);`,
  )
  db.close()
  const vault = new DatabaseSync(join(root, 'vault.db'))
  vault.exec('CREATE TABLE secrets (x); INSERT INTO secrets VALUES (1)')
  vault.close()
  // under the workspace: the test runner loads the SignonPage module
  mkdirSync(join(process.cwd(), '.data'), { recursive: true })
  dir = mkdtempSync(join(process.cwd(), '.data', 'agent-sqlite-'))
})
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(dir, { recursive: true, force: true })
})
afterEach(async () => {
  await t?.deps.engines.closeAll()
  await t?.close()
  t = undefined
})

describe('agent API on SQLite', () => {
  it('says what this server has: no accounts, read-only queries, no explain', async () => {
    start(single())
    const r = await a.call('')
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({
      label: 'SQLite',
      accounts: false,
      schemas: true,
      readOnly: true,
      explain: false,
      analyze: false,
    })
    const explain = await a.call('/explain', { body: { sql: 'SELECT 1', db: 'shop' } })
    expect(explain.status).toBe(404)
    expect(explain.json.error.code).toBe('UNSUPPORTED')
    // a file's own tables are its schema `main`
    const schemas = await a.call('/databases/shop/schemas')
    expect(schemas.json.schemas.map((x: Any) => x.name)).toEqual(['main'])
  })

  it('databases are the configured files; tables and their description', async () => {
    start(single())
    expect((await a.call('/databases')).json.databases).toEqual(['shop'])
    const tables = await a.call('/databases/shop/tables')
    expect(tables.json.tables.map((x: Any) => `${x.name}:${x.type}`).sort()).toEqual([
      'big_orders:view',
      'customers:table',
      'orders:table',
    ])
    expect(tables.json.tables.every((x: Any) => x.schema === 'main')).toBe(true)
    const d = await a.call('/databases/shop/tables/orders')
    expect(d.status).toBe(200)
    expect(d.json).toMatchObject({
      database: 'shop',
      schema: 'main',
      table: 'orders',
      type: 'table',
      primaryKey: ['id'],
    })
    expect(d.json.columns.map((c: Any) => [c.name, c.type, c.nullable])).toEqual([
      ['id', 'INTEGER', false],
      ['customer_id', 'INTEGER', false],
      ['total', 'NUMERIC', true],
      ['payload', 'BLOB', true],
    ])
    expect(d.json.indexes.find((i: Any) => i.name === 'orders_by_customer')).toMatchObject({
      unique: false,
      columns: ['customer_id', 'total'],
    })
    expect(d.json.foreignKeys[0]).toMatchObject({
      columns: ['customer_id'],
      database: 'shop',
      table: 'customers',
      referencedColumns: ['id'],
    })
    expect(d.json.create).toMatch(/CREATE TABLE/)
    const customers = await a.call('/databases/shop/tables/customers')
    expect(customers.json.referencedBy[0]).toMatchObject({ table: 'orders' })
    expect((await a.call('/databases/shop/tables/nothing')).status).toBe(404)
    expect((await a.call('/databases/nothing/tables')).status).toBe(404)
    const main = await a.call('/databases/shop/tables?schema=main')
    expect(main.json.tables).toHaveLength(3)
    expect((await a.call('/databases/shop/tables?schema=nothing')).status).toBe(404)
  })

  it('query: exact values, the row limit, stop at the first error, a database is required', async () => {
    start(single())
    const q = await a.call('/query', {
      body: { sql: 'SELECT id, total, payload FROM orders ORDER BY id DESC', db: 'shop', maxRows: 2 },
    })
    expect(q.status).toBe(200)
    const st = q.json.statements[0]
    expect(st.columns.map((c: Any) => c.name)).toEqual(['id', 'total', 'payload'])
    expect(st.rows).toEqual([
      ['9007199254740993', '150', { base64: 'AP8=' }],
      ['3', '7', null],
    ])
    expect(st.truncated).toBe(true)
    const script = await a.call('/query', {
      body: {
        sql: "INSERT INTO customers (email) VALUES ('c@example.com'); SELECT * FROM nowhere; SELECT 2",
        db: 'shop',
      },
    })
    expect(script.json.statements).toHaveLength(2)
    expect(script.json.statements[0].affectedRows).toBe(1)
    expect(script.json.statements[1].error.kind).toBe('not-found')
    expect(rows('shop.db', 'SELECT count(*) AS n FROM customers')[0]?.n).toBe(3)
    // a transaction the request leaves open is not kept
    await a.call('/query', {
      body: { sql: "BEGIN; UPDATE customers SET name = 'open' WHERE id = 1", db: 'shop' },
    })
    const later = await a.call('/query', {
      body: { sql: 'SELECT name FROM customers WHERE id = 1', db: 'shop' },
    })
    expect(later.json.statements[0].rows).toEqual([['anon']])
    expect(rows('shop.db', 'SELECT name FROM customers WHERE id = 1')[0]?.name).toBe('anon')
    // without a database: a connection that has no file
    const none = await a.call('/query', { body: { sql: 'SELECT count(*) FROM customers' } })
    expect(none.json.statements[0].error.kind).toBe('not-found')
  })

  it('readOnly: nothing changes, not the data and not the file', async () => {
    start(single())
    const before = rows('shop.db', 'SELECT count(*) AS n FROM customers')[0]?.n
    for (const sql of [
      "INSERT INTO customers (email) VALUES ('ro@example.com')",
      'DROP TABLE orders',
      'PRAGMA query_only = OFF',
      "PRAGMA query_only = OFF; INSERT INTO customers (email) VALUES ('ro@example.com')",
      `ATTACH DATABASE '${join(root, 'made.db')}' AS made`,
      `VACUUM INTO '${join(root, 'copy.db')}'`,
    ]) {
      const r = await a.call('/query', { body: { sql, db: 'shop', readOnly: true } })
      expect([sql, r.status, r.json.statements?.some((s: Any) => s.error !== undefined)]).toEqual([
        sql,
        200,
        true,
      ])
    }
    expect(rows('shop.db', 'SELECT count(*) AS n FROM customers')[0]?.n).toBe(before)
    expect(rows('shop.db', "SELECT count(*) AS n FROM sqlite_master WHERE name = 'orders'")[0]?.n).toBe(1)
    const read = await a.call('/query', {
      body: { sql: 'SELECT count(*) FROM orders', db: 'shop', readOnly: true },
    })
    expect(read.json.statements[0].rows).toEqual([['3']])
    // and the next request writes again
    const write = await a.call('/query', {
      body: { sql: "UPDATE customers SET name = 'anon' WHERE id = 1", db: 'shop' },
    })
    expect(write.json.statements[0].affectedRows).toBe(1)
  })

  it('the access rules decide: without the right to write the file is opened read-only', async () => {
    start(single(false))
    const before = rows('shop.db', 'SELECT count(*) AS n FROM customers')[0]?.n
    const r = await a.call('/query', {
      body: { sql: "INSERT INTO customers (email) VALUES ('no@example.com')", db: 'shop' },
    })
    expect(r.json.statements[0].error.kind).toBe('permission')
    expect(rows('shop.db', 'SELECT count(*) AS n FROM customers')[0]?.n).toBe(before)
    expect(
      (await a.call('/query', { body: { sql: 'SELECT 1', db: 'shop' } })).json.statements[0].rows,
    ).toEqual([['1']])
  })

  it('signon: the person of agentCredentials sees and changes what the rules give that person', async () => {
    const file = join(dir, 'signon.mjs')
    writeFileSync(
      file,
      `export default () => new Response('page')
export function agentCredentials(request) {
  const email = request.headers.get('x-test-person')
  if (email === null) return null
  const groups = (request.headers.get('x-test-groups') ?? '').split(',').filter((g) => g !== '')
  return { user: email, password: '', person: { email, groups } }
}`,
    )
    start({
      auth_type: 'signon',
      SignonSession: 'S',
      SignonURL: '/signon/',
      SignonPage: file,
      sqlite_files: [
        { path: join(root, 'shop.db'), name: 'shop', read_only: false, allow: { write: 'group:writers' } },
        { path: join(root, 'vault.db'), name: 'vault', allow: { open: 'boss@example.com' } },
      ],
    })
    const as = (email: string, groups = '') => ({
      auth: null,
      headers: { 'x-test-person': email, 'x-test-groups': groups },
    })
    const anonymous = await a.call('/databases', { auth: null })
    expect(anonymous.status).toBe(401)
    expect(anonymous.res.headers.get('WWW-Authenticate')).toBeNull()

    expect((await a.call('/databases', as('eve@example.com'))).json.databases).toEqual(['shop'])
    expect((await a.call('/databases', as('boss@example.com'))).json.databases).toEqual(['shop', 'vault'])
    // a file the person may not open does not exist for that person
    const hidden = await a.call('/query', {
      ...as('eve@example.com'),
      body: { sql: 'SELECT * FROM secrets', db: 'vault' },
    })
    expect(hidden.status).toBe(404)
    const seen = await a.call('/query', {
      ...as('boss@example.com'),
      body: { sql: 'SELECT * FROM secrets', db: 'vault' },
    })
    expect(seen.json.statements[0].rows).toEqual([['1']])

    const insert = { sql: "INSERT INTO customers (email) VALUES ('w@example.com')", db: 'shop' }
    const reader = await a.call('/query', { ...as('eve@example.com'), body: insert })
    expect(reader.json.statements[0].error.kind).toBe('permission')
    const writer = await a.call('/query', { ...as('wendy@example.com', 'writers'), body: insert })
    expect(writer.json.statements[0].affectedRows).toBe(1)
    // the same name without the group is a reader again: nothing of the writer's connection is shared
    const again = await a.call('/query', {
      ...as('wendy@example.com'),
      body: { sql: "DELETE FROM customers WHERE email = 'w@example.com'", db: 'shop' },
    })
    expect(again.json.statements[0].error.kind).toBe('permission')
    expect(rows('shop.db', "SELECT count(*) AS n FROM customers WHERE email = 'w@example.com'")[0]?.n).toBe(1)
  })
})

describe('MCP endpoint on SQLite', () => {
  it('the protocol, and the tools this server has', async () => {
    start(single())
    const tools = await mcpHandshake(a, { label: 'SQLite' })
    expect(tools.map((x) => x.name)).toEqual([
      'list_databases',
      'list_schemas',
      'list_tables',
      'describe_table',
      'query',
    ])
    const tool = (name: string) => tools.find((x) => x.name === name)
    expect(Object.keys(tool('list_tables').inputSchema.properties)).toEqual(['database', 'schema'])
    expect(Object.keys(tool('query').inputSchema.properties)).toEqual([
      'sql',
      'database',
      'schema',
      'max_rows',
      'read_only',
    ])
    expect(JSON.stringify(tools)).not.toMatch(/MySQL|MariaDB|PostgreSQL/)
  })

  it('every tool', async () => {
    start(single())
    expect((await a.tool('list_databases')).data.databases).toEqual(['shop'])
    const tables = await a.tool('list_tables', { database: 'shop' })
    expect(tables.data.tables.map((x: Any) => x.name)).toContain('orders')
    const d = await a.tool('describe_table', { database: 'shop', table: 'orders' })
    expect(d.data.primaryKey).toEqual(['id'])
    const q = await a.tool('query', {
      sql: 'SELECT id FROM orders ORDER BY id',
      database: 'shop',
      max_rows: 1,
    })
    expect(q.data.statements[0]).toMatchObject({ rows: [['2']], truncated: true })
    const ro = await a.tool('query', { sql: 'DELETE FROM orders', database: 'shop', read_only: true })
    expect(ro.isError).toBe(true)
    expect(rows('shop.db', 'SELECT count(*) AS n FROM orders')[0]?.n).toBe(3)
    // a tool and an argument this server does not have
    expect((await a.tool('explain', { sql: 'SELECT 1', database: 'shop' })).rpcError?.code).toBe(-32602)
    expect((await a.tool('query', { sql: 'SELECT 1', database: 'shop', analyze: true })).rpcError?.code).toBe(
      -32602,
    )
  })
})
