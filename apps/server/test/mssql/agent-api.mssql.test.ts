import { resolveConfig } from '@bettermyadmin/config'
import type { ConfigInput, ServerInput } from '@bettermyadmin/config'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  CREDS,
  SERVER,
  admin,
  adminRows,
  dropDatabase,
  freshDatabase,
  named,
} from '../../../../packages/engine-mssql/test/db/support.ts'
import { type AgentClient, type Any, agentClient, basic, mcpHandshake } from '../support/agent.ts'
import { testApp } from '../support/app.ts'

/**
 * The agent API and its MCP endpoint on a SQL Server (docs/features/16-agent-api.md): every
 * request signs in as its own login, so that login's permissions decide.
 */
const DB = named('agent')
const LOGIN = named('agent_login')
const PASSWORD = 'Agent-Pass-2026!x'

let t: ReturnType<typeof testApp> | undefined
const a: AgentClient = agentClient(() => t!.app, basic(LOGIN, PASSWORD))
const sa: AgentClient = agentClient(() => t!.app, basic(CREDS.user, CREDS.password))

const start = (server: ServerInput = {}, o: ConfigInput = {}) => {
  t = testApp(
    resolveConfig(
      {
        blowfish_secret: 'test-secret-test-secret-test-secret!',
        DataDir: '',
        Servers: [
          {
            host: String(SERVER.host),
            port: Number(SERVER.port),
            engine: 'mssql',
            trust_server_certificate: true,
            ...server,
          },
        ],
      },
      { AgentApi: true, ...o },
    ),
  )
}
const count = async (table: string) => (await adminRows(DB, `SELECT COUNT(*) FROM ${table}`))[0]?.[0]

beforeAll(async () => {
  await freshDatabase(DB)
  await admin('master', `IF SUSER_ID(N'${LOGIN}') IS NOT NULL DROP LOGIN [${LOGIN}]`)
  await admin('master', `CREATE LOGIN [${LOGIN}] WITH PASSWORD = '${PASSWORD}', CHECK_POLICY = OFF`)
  await admin(
    DB,
    'CREATE SCHEMA shop',
    'CREATE SCHEMA audit',
    `CREATE TABLE shop.customers (
       id int IDENTITY(1,1) CONSTRAINT pk_customers PRIMARY KEY,
       email nvarchar(100) NOT NULL CONSTRAINT uq_email UNIQUE,
       name varchar(40) NULL CONSTRAINT df_name DEFAULT 'anon')`,
    `CREATE TABLE shop.orders (
       id bigint CONSTRAINT pk_orders PRIMARY KEY,
       customer_id int NOT NULL CONSTRAINT fk_orders_customer REFERENCES shop.customers (id) ON DELETE CASCADE,
       total decimal(30,10) NULL CONSTRAINT total_positive CHECK (total >= 0),
       payload varbinary(10) NULL)`,
    'CREATE INDEX orders_by_customer ON shop.orders (customer_id, total DESC)',
    'CREATE VIEW shop.big_orders AS SELECT id, total FROM shop.orders WHERE total > 100',
    'CREATE TABLE audit.orders (id int PRIMARY KEY, note nvarchar(50))',
    'CREATE TABLE audit.secret (x int)',
    "INSERT INTO shop.customers (email) VALUES (N'a@example.com'), (N'b@example.com')",
    `INSERT INTO shop.orders VALUES (9223372036854775807, 1, 12345678901234567890.0123456789, 0x00FF),
       (2, 1, NULL, NULL), (3, 2, 150, NULL)`,
    'INSERT INTO audit.secret VALUES (1)',
    `CREATE USER [${LOGIN}] FOR LOGIN [${LOGIN}]`,
    `GRANT SELECT ON SCHEMA::shop TO [${LOGIN}]`,
    `GRANT INSERT, UPDATE ON shop.customers TO [${LOGIN}]`,
    // a plan is shown to a login with SHOWPLAN in the database
    `GRANT SHOWPLAN TO [${LOGIN}]`,
  )
})
afterAll(async () => {
  await dropDatabase(DB)
  await admin('master', `IF SUSER_ID(N'${LOGIN}') IS NOT NULL DROP LOGIN [${LOGIN}]`)
})
afterEach(async () => {
  await t?.deps.engines.closeAll()
  await t?.close()
  t = undefined
})

describe('agent API on SQL Server: authentication', () => {
  it('HTTP Basic as the login itself; a wrong password is a 401 the limiter counts', async () => {
    start({}, { LoginRateLimit: { maxAttempts: 2 } })
    const none = await a.call('/databases', { auth: null })
    expect(none.status).toBe(401)
    expect(none.res.headers.get('WWW-Authenticate')).toMatch(/^Basic /)
    const who = await a.call('/query', {
      body: { sql: "SELECT SUSER_SNAME(), IS_SRVROLEMEMBER('sysadmin')", db: DB },
    })
    expect(who.status).toBe(200)
    expect(who.json.statements[0].rows).toEqual([[LOGIN, '0']])
    expect(who.res.headers.get('Set-Cookie')).toBeNull()
    const bad = await a.call('/databases', { auth: basic(LOGIN, 'wrong') })
    expect(bad.status).toBe(401)
    expect(bad.json.error.message).toContain('SQL Server')
    await a.call('/databases', { auth: basic(LOGIN, 'wrong') })
    expect((await a.call('/databases')).status).toBe(429)
  })

  it('AllowRoot = false refuses an administrator', async () => {
    start({ AllowRoot: false })
    expect((await sa.call('/databases')).status).toBe(403)
    expect((await a.call('/databases')).status).toBe(200)
  })

  it('says what this server has: schemas, explain, no read-only queries', async () => {
    start()
    const r = await a.call('')
    expect(r.json).toMatchObject({
      label: 'SQL Server',
      accounts: true,
      schemas: true,
      readOnly: false,
      explain: true,
      analyze: true,
    })
    const ro = await a.call('/query', { body: { sql: 'SELECT 1', db: DB, readOnly: true } })
    expect(ro.status).toBe(404)
    expect(ro.json.error.code).toBe('UNSUPPORTED')
  })
})

describe('agent API on SQL Server: explain', () => {
  it('the estimated plan, and with analyze the actual one, with nothing kept of a change', async () => {
    start()
    const plan = await a.call('/explain', { body: { sql: 'SELECT * FROM shop.orders WHERE id = 2', db: DB } })
    expect(plan.status).toBe(200)
    expect(plan.json.format).toBe('tree')
    expect(typeof plan.json.plan.type).toBe('string')
    expect(JSON.stringify(plan.json.plan)).toContain('orders')

    const ran = await a.call('/explain', {
      body: { sql: "UPDATE shop.customers SET name = 'gone'", db: DB, analyze: true },
    })
    expect(ran.status).toBe(200)
    expect(JSON.stringify(ran.json.plan)).toContain('customers')
    expect(await count("shop.customers WHERE name = 'gone'")).toBe('0')

    const bad = await a.call('/explain', { body: { sql: 'SELECT * FROM WHERE', db: DB } })
    expect(bad.status).toBe(400)
    expect(bad.json.error).toMatchObject({ code: 'ENGINE_ERROR', kind: 'syntax' })
    const denied = await a.call('/explain', { body: { sql: 'SELECT * FROM audit.secret', db: DB } })
    expect(denied.status).toBe(403)
  })
})

describe('agent API on SQL Server: the operations', () => {
  it('databases, schemas, tables', async () => {
    start()
    expect((await sa.call('/databases')).json.databases).toContain(DB)
    const schemas = await sa.call(`/databases/${DB}/schemas`)
    expect(schemas.json.schemas.map((s: Any) => s.name)).toEqual(
      expect.arrayContaining(['shop', 'audit', 'dbo']),
    )
    const all = await sa.call(`/databases/${DB}/tables`)
    expect(all.json.tables.map((x: Any) => `${x.schema}.${x.name}:${x.type}`)).toEqual(
      expect.arrayContaining([
        'shop.customers:table',
        'shop.orders:table',
        'shop.big_orders:view',
        'audit.orders:table',
      ]),
    )
    const one = await sa.call(`/databases/${DB}/schemas/shop/tables`)
    expect(one.json.tables.map((x: Any) => x.name).sort()).toEqual(['big_orders', 'customers', 'orders'])
    // the login sees what it has a permission on
    const mine = await a.call(`/databases/${DB}/tables`)
    expect(mine.json.tables.map((x: Any) => `${x.schema}.${x.name}`)).not.toContain('audit.secret')
    expect((await sa.call('/databases/no_such_database_zz/tables')).status).toBe(404)
  })

  it('describe: columns, keys, indexes, foreign keys both ways, checks', async () => {
    start()
    const d = await sa.call(`/databases/${DB}/schemas/shop/tables/orders`)
    expect(d.status).toBe(200)
    expect(d.json).toMatchObject({ database: DB, schema: 'shop', table: 'orders', type: 'table' })
    const col = (name: string) => d.json.columns.find((c: Any) => c.name === name)
    expect(col('id')).toMatchObject({ type: 'bigint', nullable: false })
    expect(col('total')).toMatchObject({ type: 'decimal(30,10)', nullable: true })
    expect(d.json.primaryKey).toEqual(['id'])
    expect(d.json.indexes.find((i: Any) => i.name === 'orders_by_customer')).toMatchObject({
      unique: false,
      columns: ['customer_id', 'total'],
    })
    expect(d.json.foreignKeys[0]).toMatchObject({
      name: 'fk_orders_customer',
      columns: ['customer_id'],
      schema: 'shop',
      table: 'customers',
      referencedColumns: ['id'],
    })
    expect(d.json.checks.map((c: Any) => c.name)).toContain('total_positive')
    const customers = await sa.call(`/databases/${DB}/tables/customers`)
    expect(customers.json).toMatchObject({ schema: 'shop', table: 'customers' })
    expect(customers.json.referencedBy[0]).toMatchObject({ schema: 'shop', table: 'orders' })
    const two = await sa.call(`/databases/${DB}/tables/orders`)
    expect(two.status).toBe(400)
    expect(two.json.error.message).toMatch(/audit/)
  })

  it("query: exact values, the row limit, the login's permissions, stop at the first error", async () => {
    start()
    const q = await a.call('/query', {
      body: { sql: 'SELECT id, total, payload FROM shop.orders ORDER BY id DESC', db: DB, maxRows: 2 },
    })
    expect(q.status).toBe(200)
    const st = q.json.statements[0]
    expect(st.columns.map((c: Any) => c.name)).toEqual(['id', 'total', 'payload'])
    expect(st.rows).toEqual([
      ['9223372036854775807', '12345678901234567890.0123456789', { base64: 'AP8=' }],
      ['3', '150.0000000000', null],
    ])
    expect(st.truncated).toBe(true)

    const del = await a.call('/query', { body: { sql: 'DELETE FROM shop.orders', db: DB } })
    expect(del.json.statements[0].error.kind).toBe('permission')
    const secret = await a.call('/query', { body: { sql: 'SELECT * FROM audit.secret', db: DB } })
    expect(secret.json.statements[0].error.kind).toBe('permission')
    expect(await count('shop.orders')).toBe('3')

    const ins = await a.call('/query', {
      body: { sql: "INSERT INTO shop.customers (email) VALUES (N'c@example.com')", db: DB },
    })
    expect(ins.json.statements[0].affectedRows).toBe(1)
    expect(await count('shop.customers')).toBe('3')
    const bad = await a.call('/query', { body: { sql: 'SELECT * FROM shop.nowhere', db: DB } })
    expect(bad.json.statements[0].error.kind).toBe('not-found')

    // a transaction the request leaves open is not kept, and no later request is inside it
    await a.call('/query', {
      body: { sql: "BEGIN TRANSACTION; UPDATE shop.customers SET name = 'open' WHERE id = 1", db: DB },
    })
    const later = await a.call('/query', {
      body: { sql: 'SELECT @@TRANCOUNT, name FROM shop.customers WHERE id = 1', db: DB },
    })
    expect(later.json.statements[0].rows).toEqual([['0', 'anon']])
  })
})

describe('MCP endpoint on SQL Server', () => {
  it('the protocol, and the tools this server has', async () => {
    start()
    const tools = await mcpHandshake(a, { label: 'SQL Server' })
    expect(tools.map((x) => x.name)).toEqual([
      'list_databases',
      'list_schemas',
      'list_tables',
      'describe_table',
      'query',
      'explain',
    ])
    const tool = (name: string) => tools.find((x) => x.name === name)
    expect(Object.keys(tool('query').inputSchema.properties)).toEqual([
      'sql',
      'database',
      'schema',
      'max_rows',
    ])
    expect(JSON.stringify(tools)).not.toMatch(/MySQL|MariaDB|PostgreSQL/)
    expect((await a.rpc('tools/list', undefined, { auth: basic(LOGIN, 'wrong') })).status).toBe(401)
  })

  it('every tool, as the login', async () => {
    start()
    expect((await a.tool('list_databases')).data.databases).toContain(DB)
    const schemas = await sa.tool('list_schemas', { database: DB })
    expect(schemas.data.schemas.map((s: Any) => s.name)).toContain('shop')
    const tables = await a.tool('list_tables', { database: DB, schema: 'shop' })
    expect(tables.data.tables.map((x: Any) => x.name)).toContain('orders')
    const d = await a.tool('describe_table', { database: DB, schema: 'shop', table: 'orders' })
    expect(d.data.primaryKey).toEqual(['id'])
    const q = await a.tool('query', {
      sql: 'SELECT id FROM shop.orders ORDER BY id',
      database: DB,
      max_rows: 1,
    })
    expect(q.data.statements[0]).toMatchObject({ rows: [['2']], truncated: true })
    const refused = await a.tool('query', { sql: 'DELETE FROM shop.orders', database: DB })
    expect(refused.isError).toBe(true)
    expect(refused.data.statements[0].error.kind).toBe('permission')
    // an argument and a tool this server does not have are refused, never ignored
    expect((await a.tool('query', { sql: 'SELECT 1', database: DB, read_only: true })).rpcError?.code).toBe(
      -32602,
    )
    const plan = await a.tool('explain', { sql: 'SELECT * FROM shop.orders', database: DB })
    expect(plan.isError).toBe(false)
    expect(plan.data.format).toBe('tree')
  })
})
