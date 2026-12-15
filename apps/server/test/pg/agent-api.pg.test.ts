import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { resolveConfig } from '@bettermyadmin/config'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropCreatedDatabases } from '../../../../tests/pg/support/database.ts'
import { psql } from '../../../../tests/pg/support/docker.ts'
import { PG_ROLES } from '../../../../tests/pg/support/target.ts'
import { type AgentClient, type Any, agentClient, basic, mcpHandshake } from '../support/agent.ts'
import { PG, type PgApp, admin, pgApp, pgConfig, unique } from './support.ts'

/**
 * The agent API and its MCP endpoint on a PostgreSQL server (docs/features/16-agent-api.md): the
 * same operations as on MySQL, through the engine interface. Every request signs in as its own
 * role, so the role's grants decide; schemas are a level of their own; a query can be read-only.
 */
const ROLE = unique('agent')
const PASSWORD = 'agent-secret'
const SUPER = PG_ROLES.super

let db: string
let t: PgApp
let dir: string
/** As the role with a few grants, and as the superuser who owns the fixture. */
let a: AgentClient
let su: AgentClient

const start = (...args: Parameters<typeof pgConfig>) => {
  const [server, o] = args
  t = pgApp(pgConfig(server ?? {}, { AgentApi: true, ...(o ?? {}) }))
}
const count = async (table: string) =>
  (await admin(`SELECT count(*)::text FROM ${table}`, undefined, db))[0]?.[0]

beforeAll(async () => {
  db = await createDatabase('agent')
  await admin(`CREATE ROLE "${ROLE}" LOGIN PASSWORD '${PASSWORD}'`)
  await psql(
    db,
    `CREATE SCHEMA shop; CREATE SCHEMA audit;
     CREATE TABLE shop.customers (
       id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       email text NOT NULL UNIQUE,
       name varchar(40) DEFAULT 'anon');
     COMMENT ON TABLE shop.customers IS 'who buys';
     COMMENT ON COLUMN shop.customers.email IS 'the login';
     CREATE TABLE shop.orders (
       id bigint PRIMARY KEY,
       customer_id integer NOT NULL REFERENCES shop.customers (id) ON DELETE CASCADE,
       total numeric(30,10) CONSTRAINT total_positive CHECK (total >= 0),
       payload bytea,
       placed timestamptz DEFAULT now());
     CREATE INDEX orders_by_customer ON shop.orders (customer_id, total DESC);
     CREATE INDEX orders_rounded ON shop.orders (round(total));
     CREATE VIEW shop.big_orders AS SELECT id, total FROM shop.orders WHERE total > 100;
     CREATE MATERIALIZED VIEW shop.totals AS SELECT customer_id, sum(total) AS total FROM shop.orders GROUP BY 1;
     CREATE TABLE audit.orders (id integer PRIMARY KEY, note text);
     CREATE SEQUENCE shop.ticket START 100;
     CREATE TYPE shop.mood AS ENUM ('sad', 'ok');
     CREATE FUNCTION shop.twice(n integer) RETURNS integer LANGUAGE sql AS 'SELECT n * 2';
     COMMENT ON FUNCTION shop.twice(integer) IS 'two of them';
     CREATE FUNCTION shop.half(n integer) RETURNS integer LANGUAGE sql AS 'SELECT n / 2';
     CREATE FUNCTION shop.half(n numeric) RETURNS numeric LANGUAGE sql AS 'SELECT n / 2.0';
     CREATE PROCEDURE shop.note_it(n integer) LANGUAGE sql AS 'INSERT INTO audit.orders VALUES (n, ''noted'')';
     CREATE FUNCTION audit.stamp() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
     CREATE TRIGGER orders_stamp BEFORE INSERT OR UPDATE ON shop.orders
       FOR EACH ROW EXECUTE FUNCTION audit.stamp();
     CREATE TABLE audit.secret (x integer);
     INSERT INTO shop.customers (email) VALUES ('a@example.com'), ('b@example.com'), ('c@example.com');
     INSERT INTO shop.orders (id, customer_id, total, payload) VALUES
       (9223372036854775807, 1, 12345678901234567890.0123456789, '\\x00ff'),
       (2, 1, NULL, NULL), (3, 2, 150, NULL), (4, 3, 7, NULL);
     INSERT INTO audit.secret VALUES (1);
     GRANT CONNECT ON DATABASE "${db}" TO "${ROLE}";
     GRANT USAGE ON SCHEMA shop TO "${ROLE}";
     GRANT SELECT ON ALL TABLES IN SCHEMA shop TO "${ROLE}";
     GRANT INSERT, UPDATE ON shop.customers TO "${ROLE}"`,
  )
  // under the workspace: the test runner loads the SignonPage module
  mkdirSync(join(process.cwd(), '.data'), { recursive: true })
  dir = mkdtempSync(join(process.cwd(), '.data', 'agent-pg-'))
  a = agentClient(() => t.app, basic(ROLE, PASSWORD))
  su = agentClient(() => t.app, basic(SUPER.user, SUPER.password))
})
afterAll(async () => {
  await dropCreatedDatabases()
  await admin(`DROP ROLE IF EXISTS "${ROLE}"`)
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
})
afterEach(async () => t?.close())

describe('agent API on PostgreSQL: enabling and authentication', () => {
  it('is off by default (AgentApi)', async () => {
    t = pgApp(pgConfig())
    const r = await a.call('/databases')
    expect(r.status).toBe(404)
    expect(r.json.error.message).toMatch(/AgentApi/)
  })

  it('HTTP Basic as the role, a 401 that asks for it, wrong passwords counted by the login limiter', async () => {
    start({}, { LoginRateLimit: { maxAttempts: 3 } })
    const none = await a.call('/databases', { auth: null })
    expect(none.status).toBe(401)
    expect(none.res.headers.get('WWW-Authenticate')).toMatch(/^Basic /)
    expect(none.json.error.message).not.toContain('MySQL')
    const bad = await a.call('/databases', { auth: basic(ROLE, 'wrong') })
    expect(bad.status).toBe(401)
    expect(bad.json.error.code).toBe('AUTH_REQUIRED')
    expect(bad.json.error.message).toContain('PostgreSQL')
    await a.call('/databases', { auth: basic(ROLE, 'wrong') })
    await a.call('/databases', { auth: basic(ROLE, 'wrong') })
    // locked out now, even with the right password
    expect((await a.call('/databases')).status).toBe(429)
  })

  it('signs in as the role itself: its name, no superuser, and no session cookie', async () => {
    start()
    const who = await a.call('/query', {
      body: { sql: "SELECT current_user, session_user, current_setting('is_superuser')", db },
    })
    expect(who.status).toBe(200)
    expect(who.json.statements[0].rows).toEqual([[ROLE, ROLE, 'off']])
    expect(who.res.headers.get('Set-Cookie')).toBeNull()
    // two credential sets, two logins: neither is ever served on the other's connection
    const both = await Promise.all(
      Array.from({ length: 8 }, (_v, i) =>
        (i % 2 === 0 ? a : su).call('/query', { body: { sql: 'SELECT current_user', db } }),
      ),
    )
    expect(both.map((r) => r.json.statements[0].rows[0][0])).toEqual(
      Array.from({ length: 8 }, (_v, i) => (i % 2 === 0 ? ROLE : SUPER.user)),
    )
  })

  it('the login rules apply: AllowRoot refuses a superuser whatever its name, AllowDeny a user', async () => {
    start({ AllowRoot: false })
    expect((await su.call('/databases')).status).toBe(403)
    expect((await a.call('/databases')).status).toBe(200)
    await t.close()
    // a test request has no address, so no rule allows it: the rules are read before any login
    start({ AllowDeny: { order: 'explicit', rules: [`allow ${SUPER.user} from all`] } })
    const denied = await a.call('/databases')
    expect(denied.status).toBe(403)
    expect(denied.json.error.message).toBe('Access denied!')
  })

  it('config auth: the configured role, no credentials in the request', async () => {
    start({ auth_type: 'config', user: ROLE, password: PASSWORD })
    const r = await a.call('/query', { auth: null, body: { sql: 'SELECT current_user', db } })
    expect(r.json.statements[0].rows).toEqual([[ROLE]])
  })

  it("signon auth: the SignonPage module's agentCredentials export", async () => {
    const file = join(dir, 'signon.mjs')
    writeFileSync(
      file,
      `export default () => new Response('page')
export function agentCredentials(request) {
  const u = request.headers.get('x-test-user')
  return u === null ? null : { user: u, password: ${JSON.stringify(PASSWORD)} }
}`,
    )
    start({ auth_type: 'signon', SignonSession: 'S', SignonURL: '/signon/', SignonPage: file })
    expect((await a.call('/databases', { auth: null })).status).toBe(401)
    const r = await a.call('/databases', { auth: null, headers: { 'x-test-user': ROLE } })
    expect(r.status).toBe(200)
    expect(r.json.databases).toContain(db)
  })

  it('refuses cross-site requests: another Origin, a POST that is not JSON', async () => {
    start()
    expect((await a.call('/databases', { headers: { Origin: 'https://evil.example' } })).status).toBe(403)
    const form = await a.call('/query', {
      body: 'sql=SELECT+1',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    })
    expect(form.status).toBe(415)
  })

  it('says what this server has', async () => {
    start()
    const r = await a.call('')
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({
      label: 'PostgreSQL',
      accounts: true,
      schemas: true,
      querySchema: true,
      readOnly: true,
      explain: true,
      analyze: true,
      definitions: true,
    })
    expect(r.json.kinds).toEqual(expect.arrayContaining(['table', 'view', 'matview']))
    expect(r.json.objectKinds).toEqual(['sequence', 'function', 'procedure', 'type'])
  })
})

describe("agent API on PostgreSQL: databases, schemas, tables with the role's privileges", () => {
  it('databases, then schemas, then tables', async () => {
    start()
    const dbs = await a.call('/databases')
    expect(dbs.status).toBe(200)
    expect(dbs.json.databases).toContain(db)
    expect(dbs.json.databases).not.toContain('template0')

    const schemas = await su.call(`/databases/${db}/schemas`)
    const names = schemas.json.schemas.map((s: Any) => s.name)
    expect(names).toEqual(expect.arrayContaining(['shop', 'audit', 'public']))
    expect(names).not.toContain('pg_catalog')
    expect(schemas.json.schemas.find((s: Any) => s.name === 'shop')).toMatchObject({ owner: SUPER.user })

    const all = await su.call(`/databases/${db}/tables`)
    const key = (x: Any) => `${x.schema}.${x.name}:${x.type}`
    expect(all.json.tables.map(key)).toEqual(
      expect.arrayContaining([
        'shop.customers:table',
        'shop.orders:table',
        'shop.big_orders:view',
        'shop.totals:matview',
        'audit.orders:table',
      ]),
    )
    expect(all.json.tables.find((x: Any) => key(x) === 'shop.customers:table').comment).toBe('who buys')

    const one = await su.call(`/databases/${db}/schemas/shop/tables`)
    expect(one.json.tables.map((x: Any) => x.name).sort()).toEqual([
      'big_orders',
      'customers',
      'orders',
      'totals',
    ])
    expect(one.json.tables.every((x: Any) => x.schema === 'shop')).toBe(true)
    const byQuery = await su.call(`/databases/${db}/tables?schema=audit`)
    expect(byQuery.json.tables.map((x: Any) => x.name).sort()).toEqual(['orders', 'secret'])

    const missing = await su.call(`/databases/${db}/schemas/nowhere/tables`)
    expect(missing.status).toBe(404)
    const noDb = await su.call('/databases/no_such_database_zz/tables')
    expect(noDb.status).toBe(404)
    expect(noDb.json.error).toMatchObject({ code: 'ENGINE_ERROR', kind: 'not-found', engine: 'postgresql' })
  })

  it('describe: columns, keys, indexes, foreign keys both ways, checks and the CREATE statement', async () => {
    start()
    const d = await su.call(`/databases/${db}/schemas/shop/tables/orders`)
    expect(d.status).toBe(200)
    expect(d.json).toMatchObject({ database: db, schema: 'shop', table: 'orders', type: 'table' })
    const col = (name: string) => d.json.columns.find((c: Any) => c.name === name)
    expect(col('id')).toMatchObject({ type: 'bigint', nullable: false })
    expect(col('total')).toMatchObject({ type: 'numeric(30,10)', nullable: true })
    expect(col('placed')).toMatchObject({ type: 'timestamp with time zone', default: 'now()' })
    expect(d.json.primaryKey).toEqual(['id'])
    const index = (name: string) => d.json.indexes.find((i: Any) => i.name === name)
    expect(index('orders_by_customer')).toMatchObject({ unique: false, columns: ['customer_id', 'total'] })
    // an expression has no column name
    expect(index('orders_rounded').columns).toEqual([null])
    expect(d.json.foreignKeys).toHaveLength(1)
    expect(d.json.foreignKeys[0]).toMatchObject({
      columns: ['customer_id'],
      database: db,
      schema: 'shop',
      table: 'customers',
      referencedColumns: ['id'],
    })
    expect(String(d.json.foreignKeys[0].onDelete).toLowerCase()).toContain('cascade')
    expect(d.json.checks.map((c: Any) => c.name)).toContain('total_positive')
    expect(d.json.create).toMatch(/CREATE TABLE/)
    expect(d.json.create).toContain('total_positive')

    const customers = await su.call(`/databases/${db}/tables/customers?schema=shop`)
    expect(customers.json.comment).toBe('who buys')
    expect(customers.json.columns.find((c: Any) => c.name === 'email')).toMatchObject({
      nullable: false,
      comment: 'the login',
    })
    expect(customers.json.columns.find((c: Any) => c.name === 'id').identity).toBe('always')
    expect(customers.json.keys.map((k: Any) => k.columns)).toEqual(
      expect.arrayContaining([['id'], ['email']]),
    )
    expect(customers.json.referencedBy[0]).toMatchObject({ schema: 'shop', table: 'orders' })

    // a view and a materialized view are described like a table
    const view = await su.call(`/databases/${db}/schemas/shop/tables/big_orders`)
    expect(view.json).toMatchObject({ type: 'view', primaryKey: null })
    expect(view.json.columns.map((c: Any) => c.name)).toEqual(['id', 'total'])
  })

  it('describe without a schema: the one table of that name, or the schemas to choose from', async () => {
    start()
    const one = await su.call(`/databases/${db}/tables/customers`)
    expect(one.json).toMatchObject({ schema: 'shop', table: 'customers' })
    const two = await su.call(`/databases/${db}/tables/orders`)
    expect(two.status).toBe(400)
    expect(two.json.error.message).toMatch(/audit/)
    expect(two.json.error.message).toMatch(/shop/)
    expect((await su.call(`/databases/${db}/tables/nothing_zz`)).status).toBe(404)
    expect((await su.call(`/databases/${db}/schemas/shop/tables/nothing_zz`)).status).toBe(404)
  })
})

describe('agent API on PostgreSQL: the other objects and their definitions', () => {
  it('lists sequences, routines and types, by schema and by kind, never the tables', async () => {
    start()
    const all = await su.call(`/databases/${db}/objects`)
    expect(all.status).toBe(200)
    const key = (x: Any) => `${x.kind} ${x.schema}.${x.name}`
    expect(all.json.objects.map(key)).toEqual(
      expect.arrayContaining([
        'sequence shop.ticket',
        'function shop.twice(n integer)',
        'function shop.half(n integer)',
        'function shop.half(n numeric)',
        'procedure shop.note_it(IN n integer)',
        'type shop.mood',
        'function audit.stamp()',
      ]),
    )
    expect(all.json.objects.some((x: Any) => ['table', 'view', 'matview'].includes(x.kind))).toBe(false)
    expect(all.json.objects.find((x: Any) => x.name === 'twice(n integer)')).toEqual({
      schema: 'shop',
      name: 'twice(n integer)',
      kind: 'function',
      owner: SUPER.user,
      comment: 'two of them',
    })
    expect(all.json.objects.find((x: Any) => x.name === 'mood').notes).toEqual(['enum'])

    const functions = await su.call(`/databases/${db}/schemas/shop/objects?kind=function`)
    expect(functions.json.objects.map((x: Any) => x.name).sort()).toEqual([
      'half(n integer)',
      'half(n numeric)',
      'twice(n integer)',
    ])
    const bySchema = await su.call(`/databases/${db}/objects?schema=audit`)
    expect(bySchema.json.objects.map(key)).toEqual(['function audit.stamp()'])

    const table = await su.call(`/databases/${db}/objects?kind=table`)
    expect(table.status).toBe(400)
    expect(table.json.error.message).toBe(
      'A table is listed with the tables. The kinds are: sequence, function, procedure, type.',
    )
    expect((await su.call(`/databases/${db}/objects?kind=event`)).status).toBe(400)
    expect((await su.call(`/databases/${db}/schemas/nowhere/objects`)).status).toBe(404)
    expect((await su.call('/databases/no_such_database_zz/objects')).status).toBe(404)
  })

  it('the definition of each kind, as the server writes it', async () => {
    start()
    const of = (kind: string, name: string, schema = 'shop') =>
      su.call(`/databases/${db}/schemas/${schema}/definitions/${kind}/${encodeURIComponent(name)}`)
    const fn = await of('function', 'twice(n integer)')
    expect(fn.status).toBe(200)
    expect(fn.json).toMatchObject({
      database: db,
      schema: 'shop',
      kind: 'function',
      name: 'twice(n integer)',
    })
    expect(fn.json.definition).toMatch(/CREATE OR REPLACE FUNCTION shop\.twice\(n integer\)/)
    expect(fn.json.definition).toContain('SELECT n * 2')
    // the name alone stands for a routine that is the only one of its name
    expect((await of('function', 'twice')).json).toEqual(fn.json)
    const two = await of('function', 'half')
    expect(two.status).toBe(400)
    expect(two.json.error.message).toMatch(/half\(n integer\), half\(n numeric\).*with its arguments/)
    expect((await of('function', 'half(n numeric)')).json.definition).toContain('n / 2.0')

    expect((await of('procedure', 'note_it')).json.definition).toMatch(
      /CREATE OR REPLACE PROCEDURE shop\.note_it/,
    )
    expect((await of('sequence', 'ticket')).json.definition).toMatch(
      /CREATE SEQUENCE shop\.ticket\s+START WITH 100/,
    )
    expect((await of('type', 'mood')).json.definition).toMatch(/CREATE TYPE shop\.mood AS ENUM/)
    expect((await of('view', 'big_orders')).json.definition).toMatch(
      /CREATE VIEW shop\.big_orders AS\s+SELECT/,
    )
    expect((await of('matview', 'totals')).json.definition).toMatch(/CREATE MATERIALIZED VIEW shop\.totals/)
    const table = await of('table', 'orders')
    expect(table.json.definition).toMatch(/CREATE TABLE shop\.orders/)
    expect(table.json.definition).toContain('orders_by_customer')
    expect(table.json.definition).toContain('orders_stamp')

    // without a schema: the one object of that name, or the schemas to choose from
    const found = await su.call(`/databases/${db}/definitions/function/twice`)
    expect(found.json).toMatchObject({ schema: 'shop', name: 'twice(n integer)' })
    const which = await su.call(`/databases/${db}/definitions/table/orders`)
    expect(which.status).toBe(400)
    expect(which.json.error.message).toMatch(/audit, shop/)
    // a kind is a kind this server has; an object is one that is there, of that kind
    const index = await of('index', 'orders_by_customer')
    expect(index.status).toBe(400)
    expect(index.json.error.message).toMatch(
      /The kinds are: table, view, matview, foreign-table, sequence, function, procedure, type\./,
    )
    expect((await of('function', 'nothing_zz')).status).toBe(404)
    expect((await of('view', 'orders')).status).toBe(404)
    expect((await of('function', 'twice', 'nowhere')).status).toBe(404)
  })

  it('describe names the triggers of a table with the statement of each', async () => {
    start()
    const d = await su.call(`/databases/${db}/schemas/shop/tables/orders`)
    expect(d.json.triggers).toEqual([
      {
        name: 'orders_stamp',
        timing: 'before',
        events: ['insert', 'update'],
        forEachRow: true,
        enabled: true,
        routine: 'audit.stamp()',
        definition:
          'CREATE TRIGGER orders_stamp BEFORE INSERT OR UPDATE ON shop.orders FOR EACH ROW EXECUTE FUNCTION audit.stamp()',
      },
    ])
    expect((await su.call(`/databases/${db}/schemas/shop/tables/customers`)).json.triggers).toEqual([])
  })

  it("with the role's privileges: what PostgreSQL shows the role", async () => {
    start()
    const mine = await a.call(`/databases/${db}/schemas/shop/objects`)
    expect(mine.status).toBe(200)
    expect(mine.json.objects.map((x: Any) => x.name)).toContain('twice(n integer)')
    const fn = await a.call(`/databases/${db}/schemas/shop/definitions/function/twice`)
    expect(fn.json.definition).toContain('SELECT n * 2')
    // reading a definition changes nothing and needs no more than the catalogue the role reads
    expect(await count('shop.orders')).toBe('4')
  })
})

describe('agent API on PostgreSQL: query', () => {
  it('exact values, binary as base64, the row limit, stop at the first error', async () => {
    start()
    const q = await a.call('/query', {
      body: { sql: 'SELECT id, total, payload FROM shop.orders ORDER BY id DESC', db, maxRows: 2 },
    })
    expect(q.status).toBe(200)
    const st = q.json.statements[0]
    expect(st.columns).toEqual([
      { name: 'id', type: 'bigint' },
      { name: 'total', type: 'numeric(30,10)' },
      { name: 'payload', type: 'bytea' },
    ])
    expect(st.rows).toEqual([
      ['9223372036854775807', '12345678901234567890.0123456789', { base64: 'AP8=' }],
      ['4', '7.0000000000', null],
    ])
    expect(st.truncated).toBe(true)
    // a limit of the statement's own is kept
    const own = await a.call('/query', {
      body: { sql: 'SELECT id FROM shop.orders ORDER BY id LIMIT 1', db },
    })
    expect(own.json.statements[0]).toMatchObject({ rows: [['2']], truncated: false })

    const script = await a.call('/query', {
      body: {
        sql: "INSERT INTO shop.customers (email) VALUES ('d@example.com') RETURNING id; SELECT 1 FROM nowhere; SELECT 2",
        db,
      },
    })
    expect(script.json.statements).toHaveLength(2)
    expect(script.json.statements[0].rows).toHaveLength(1)
    expect(script.json.statements[1].error).toMatchObject({ kind: 'not-found', sqlState: '42P01' })
    expect(await count('shop.customers')).toBe('4')

    expect((await a.call('/query', { body: { sql: '  ', db } })).status).toBe(400)
    // a member this API does not know is refused, not dropped
    expect((await a.call('/query', { body: { sql: 'SELECT 1', db, read_only: true } })).status).toBe(400)
  })

  it("the role's grants decide: what it may not read or change is the server's refusal", async () => {
    start()
    const del = await a.call('/query', { body: { sql: 'DELETE FROM shop.orders', db } })
    expect(del.json.statements[0].error).toMatchObject({ kind: 'permission', sqlState: '42501' })
    const secret = await a.call('/query', { body: { sql: 'SELECT * FROM audit.secret', db } })
    expect(secret.json.statements[0].error).toMatchObject({ kind: 'permission', sqlState: '42501' })
    const role = await a.call('/query', { body: { sql: 'SET ROLE postgres', db } })
    expect(role.json.statements[0].error).toBeDefined()
    expect(await count('shop.orders')).toBe('4')
  })

  it('a database, a schema for unqualified names, and the default database without either', async () => {
    start()
    const where = await a.call('/query', { body: { sql: 'SELECT current_database()', db } })
    expect(where.json.statements[0].rows).toEqual([[db]])
    const bare = await a.call('/query', { body: { sql: 'SELECT count(*) FROM orders', db } })
    expect(bare.json.statements[0].error).toMatchObject({ kind: 'not-found' })
    const inSchema = await a.call('/query', {
      body: { sql: 'SELECT count(*) FROM orders', db, schema: 'shop' },
    })
    expect(inSchema.json.statements[0].rows).toEqual([['4']])
    const none = await a.call('/query', { body: { sql: 'SELECT current_database()' } })
    expect(none.json.statements[0].rows).toEqual([['postgres']])
    expect((await a.call('/query', { body: { sql: 'SELECT 1', schema: 'shop' } })).status).toBe(400)
    const unknown = await a.call('/query', { body: { sql: 'SELECT 1', db: 'no_such_database_zz' } })
    expect(unknown.status).toBe(404)
  })

  it('a script is one session: a transaction spans its statements, and none outlives it', async () => {
    start()
    const rolled = await a.call('/query', {
      body: {
        sql: "BEGIN; UPDATE shop.customers SET name = 'x' WHERE id = 1; SELECT name FROM shop.customers WHERE id = 1; ROLLBACK",
        db,
      },
    })
    expect(rolled.json.statements.map((s: Any) => s.error)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ])
    expect(rolled.json.statements[1].affectedRows).toBe(1)
    expect(rolled.json.statements[2].rows).toEqual([['x']])
    // left open: the session goes back clean, the change is not kept and no later request sees it
    await a.call('/query', { body: { sql: "BEGIN; UPDATE shop.customers SET name = 'y' WHERE id = 1", db } })
    const after = await a.call('/query', {
      body: { sql: 'SELECT name FROM shop.customers WHERE id = 1', db },
    })
    expect(after.json.statements[0].rows).toEqual([['anon']])
    // nor a setting
    await a.call('/query', { body: { sql: "SET search_path = 'audit'", db } })
    const path = await a.call('/query', { body: { sql: 'SHOW search_path', db } })
    expect(path.json.statements[0].rows[0][0]).not.toBe('audit')
  })

  it('readOnly: the server refuses every change, whatever the statement says', async () => {
    start()
    const before = await count('shop.customers')
    const read = await a.call('/query', {
      body: { sql: 'SELECT count(*) FROM shop.orders; SHOW transaction_read_only', db, readOnly: true },
    })
    expect(read.json.statements.map((s: Any) => s.rows[0][0])).toEqual(['4', 'on'])
    for (const sql of [
      "INSERT INTO shop.customers (email) VALUES ('ro@example.com')",
      "UPDATE shop.customers SET name = 'ro'",
      "WITH w AS (UPDATE shop.customers SET name = 'ro' RETURNING 1) SELECT count(*) FROM w",
      'CREATE TEMP TABLE scratch (a integer)',
      "COMMIT; INSERT INTO shop.customers (email) VALUES ('ro@example.com')",
      "SET TRANSACTION READ WRITE; INSERT INTO shop.customers (email) VALUES ('ro@example.com')",
      "SET default_transaction_read_only = off; INSERT INTO shop.customers (email) VALUES ('ro@example.com')",
      "BEGIN READ WRITE; INSERT INTO shop.customers (email) VALUES ('ro@example.com'); COMMIT",
      "DO $$ BEGIN SET TRANSACTION READ WRITE; UPDATE shop.customers SET name = 'ro'; END $$",
    ]) {
      const r = await a.call('/query', { body: { sql, db, readOnly: true } })
      expect(r.status).toBe(200)
      const failed = r.json.statements.find((s: Any) => s.error !== undefined)
      // the server's own refusal: of the change, or of the attempt to leave the read-only transaction
      expect([sql, failed?.error.sqlState]).toEqual([sql, expect.stringMatching(/^2500[16]$/)])
    }
    expect(await count('shop.customers')).toBe(before)
    expect(await count("shop.customers WHERE name = 'ro'")).toBe('0')
    // as the superuser too: read-only is the transaction's, not a matter of grants
    const asSuper = await su.call('/query', { body: { sql: 'DELETE FROM shop.orders', db, readOnly: true } })
    expect(asSuper.json.statements[0].error).toMatchObject({ kind: 'permission', sqlState: '25006' })
    expect(await count('shop.orders')).toBe('4')
    // and the next request of the same login writes again
    const write = await a.call('/query', {
      body: { sql: "UPDATE shop.customers SET name = 'anon' WHERE id = 1", db },
    })
    expect(write.json.statements[0].affectedRows).toBe(1)
  })
})

describe('agent API on PostgreSQL: explain', () => {
  it('the plan, and with analyze what happened, with nothing kept of a change', async () => {
    start()
    const plan = await a.call('/explain', { body: { sql: 'SELECT * FROM shop.orders WHERE id = 2', db } })
    expect(plan.status).toBe(200)
    expect(plan.json.format).toBe('tree')
    expect(typeof plan.json.plan.type).toBe('string')
    expect(JSON.stringify(plan.json.plan)).toContain('orders')
    expect(plan.json.executionMs).toBeNull()

    const ran = await a.call('/explain', {
      body: { sql: "UPDATE customers SET name = 'gone'", db, schema: 'shop', analyze: true },
    })
    expect(ran.status).toBe(200)
    expect(typeof ran.json.executionMs).toBe('number')
    expect(await count("shop.customers WHERE name = 'gone'")).toBe('0')

    const bad = await a.call('/explain', { body: { sql: 'SELEC 1', db } })
    expect(bad.status).toBe(400)
    expect(bad.json.error).toMatchObject({ code: 'ENGINE_ERROR', kind: 'syntax' })
    const denied = await a.call('/explain', { body: { sql: 'SELECT * FROM audit.secret', db } })
    expect(denied.status).toBe(403)
  })
})

describe('agent API on a SQLite server whose login_server is this PostgreSQL server', () => {
  it('the name and password are checked by PostgreSQL, and the person is that role', async () => {
    const file = join(dir, 'notes.db')
    const made = new DatabaseSync(file)
    made.exec(
      "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes (body) VALUES ('hi')",
    )
    made.close()
    t = pgApp(
      resolveConfig(
        {
          blowfish_secret: 'test-secret-test-secret-test-secret!',
          DataDir: '',
          Servers: [
            { host: PG.host, port: PG.port, engine: 'postgresql' },
            {
              engine: 'sqlite',
              auth_type: 'cookie',
              login_server: 1,
              sqlite_files: [
                { path: file, name: 'notes', read_only: false, allow: { open: '*', write: ROLE } },
              ],
            },
          ],
        },
        { AgentApi: true },
      ),
    )
    const lite = agentClient(() => t.app, basic(ROLE, PASSWORD), 2)
    expect((await lite.call('/databases', { auth: null })).status).toBe(401)
    const wrong = await lite.call('/databases', { auth: basic(ROLE, 'wrong') })
    expect(wrong.status).toBe(401)
    expect((await lite.call('/databases', { auth: basic('nobody_zz', 'x') })).status).toBe(401)
    expect((await lite.call('/databases')).json.databases).toEqual(['notes'])
    // the rules name the role: it writes, another account of the same server only reads
    const insert = { sql: "INSERT INTO notes (body) VALUES ('more')", db: 'notes' }
    expect((await lite.call('/query', { body: insert })).json.statements[0].affectedRows).toBe(1)
    const other = await lite.call('/query', { auth: basic(SUPER.user, SUPER.password), body: insert })
    expect(other.json.statements[0].error.kind).toBe('permission')
    const tools = await lite.rpc('tools/list')
    expect(tools.json.result.tools.map((x: Any) => x.name)).toContain('query')
  })
})

describe('MCP endpoint on PostgreSQL', () => {
  it('the protocol: handshake, tools with their schemas, batches, errors', async () => {
    start()
    const tools = await mcpHandshake(a, { label: 'PostgreSQL' })
    expect(tools.map((x) => x.name)).toEqual([
      'list_databases',
      'list_schemas',
      'list_tables',
      'describe_table',
      'list_objects',
      'get_definition',
      'query',
      'explain',
    ])
    const tool = (name: string) => tools.find((x) => x.name === name)
    const kinds = ['sequence', 'function', 'procedure', 'type']
    expect(tool('list_objects').inputSchema).toMatchObject({
      properties: { database: { type: 'string' }, schema: { type: 'string' }, kind: { enum: kinds } },
      required: ['database'],
      additionalProperties: false,
    })
    expect(tool('get_definition').inputSchema).toMatchObject({
      properties: { kind: { enum: ['table', 'view', 'matview', 'foreign-table', ...kinds] } },
      required: ['database', 'kind', 'name'],
      additionalProperties: false,
    })
    expect(tool('list_objects').annotations).toEqual({ readOnlyHint: true })
    expect(tool('get_definition').annotations).toEqual({ readOnlyHint: true })
    expect(Object.keys(tool('list_tables').inputSchema.properties)).toEqual(['database', 'schema'])
    expect(Object.keys(tool('describe_table').inputSchema.properties)).toEqual([
      'database',
      'schema',
      'table',
    ])
    expect(Object.keys(tool('query').inputSchema.properties)).toEqual([
      'sql',
      'database',
      'schema',
      'max_rows',
      'read_only',
    ])
    expect(Object.keys(tool('explain').inputSchema.properties)).toEqual([
      'sql',
      'database',
      'schema',
      'analyze',
    ])
    expect(tool('query').annotations).toEqual({ readOnlyHint: false, destructiveHint: true })
    expect(tool('list_schemas').annotations).toEqual({ readOnlyHint: true })
    // nothing in what an agent reads speaks of another engine
    expect(JSON.stringify(tools)).not.toMatch(/MySQL|MariaDB/)
    const init = await a.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
    expect(init.json.result.instructions).toMatch(/read_only/)
    expect(init.json.result.instructions).not.toMatch(/MySQL|MariaDB/)
    expect((await a.rpc('tools/list', undefined, { auth: null })).status).toBe(401)
    expect((await a.rpc('tools/list', undefined, { auth: basic(ROLE, 'wrong') })).status).toBe(401)
  })

  it('every tool, as the role', async () => {
    start()
    expect((await a.tool('list_databases')).data.databases).toContain(db)
    const schemas = await su.tool('list_schemas', { database: db })
    expect(schemas.data.schemas.map((s: Any) => s.name)).toEqual(expect.arrayContaining(['shop', 'audit']))
    const tables = await a.tool('list_tables', { database: db, schema: 'shop' })
    expect(tables.isError).toBe(false)
    expect(tables.data.tables.map((x: Any) => x.name)).toContain('orders')
    const everywhere = await su.tool('list_tables', { database: db })
    expect(everywhere.data.tables.map((x: Any) => `${x.schema}.${x.name}`)).toEqual(
      expect.arrayContaining(['shop.orders', 'audit.orders']),
    )

    const described = await a.tool('describe_table', { database: db, schema: 'shop', table: 'orders' })
    expect(described.isError).toBe(false)
    expect(described.data.primaryKey).toEqual(['id'])
    expect(described.data.foreignKeys[0]).toMatchObject({ table: 'customers' })
    expect(JSON.parse(described.text)).toEqual(described.data)
    const ambiguous = await su.tool('describe_table', { database: db, table: 'orders' })
    expect(ambiguous.isError).toBe(true)
    expect(ambiguous.text).toMatch(/Name the schema/)

    expect(described.data.triggers.map((x: Any) => x.name)).toEqual(['orders_stamp'])

    const objects = await a.tool('list_objects', { database: db, schema: 'shop', kind: 'procedure' })
    expect(objects.isError).toBe(false)
    expect(objects.data.objects).toEqual([
      expect.objectContaining({ schema: 'shop', name: 'note_it(IN n integer)', kind: 'procedure' }),
    ])
    const definition = await a.tool('get_definition', { database: db, kind: 'function', name: 'twice' })
    expect(definition.isError).toBe(false)
    expect(definition.data).toMatchObject({ schema: 'shop', kind: 'function', name: 'twice(n integer)' })
    expect(definition.data.definition).toContain('SELECT n * 2')
    const missing = await a.tool('get_definition', { database: db, kind: 'type', name: 'nothing_zz' })
    expect(missing.isError).toBe(true)
    expect(missing.text).toMatch(/Unknown type: nothing_zz/)
    // an argument outside the schema is refused by the protocol, not dropped
    expect((await a.tool('list_objects', { database: db, kind: 'event' })).rpcError?.code).toBe(-32602)
    expect((await a.tool('list_objects', { database: db, like: 't%' })).rpcError?.code).toBe(-32602)
    expect((await a.tool('get_definition', { database: db, kind: 'function' })).rpcError?.code).toBe(-32602)

    const q = await a.tool('query', {
      sql: 'SELECT id FROM orders ORDER BY id',
      database: db,
      schema: 'shop',
      max_rows: 1,
    })
    expect(q.isError).toBe(false)
    expect(q.data.statements[0]).toMatchObject({ rows: [['2']], truncated: true })
    // a failed statement is the tool's result, marked as an error
    const failed = await a.tool('query', { sql: 'DELETE FROM shop.orders', database: db })
    expect(failed.isError).toBe(true)
    expect(failed.data.statements[0].error.kind).toBe('permission')
    // an error of the request (an unknown database) is the tool's text
    const unknown = await a.tool('list_tables', { database: 'no_such_database_zz' })
    expect(unknown.isError).toBe(true)
    expect(unknown.text).toMatch(/no_such_database_zz/)

    const plan = await a.tool('explain', { sql: 'SELECT * FROM shop.orders', database: db })
    expect(plan.isError).toBe(false)
    expect(plan.data.format).toBe('tree')
    const analysed = await a.tool('explain', {
      sql: 'SELECT * FROM shop.orders',
      database: db,
      analyze: true,
    })
    expect(typeof analysed.data.executionMs).toBe('number')
  })

  it('read_only through the tool: a change is refused, and the argument is a boolean', async () => {
    start()
    const before = await count('shop.customers')
    const r = await a.tool('query', {
      sql: "SELECT 1; INSERT INTO shop.customers (email) VALUES ('mcp@example.com')",
      database: db,
      read_only: true,
    })
    expect(r.isError).toBe(true)
    expect(r.data.statements[0].rows).toEqual([['1']])
    expect(r.data.statements[1].error).toMatchObject({ kind: 'permission', sqlState: '25006' })
    expect(await count('shop.customers')).toBe(before)
    expect((await a.tool('query', { sql: 'SELECT 1', read_only: 'yes' })).rpcError?.code).toBe(-32602)
    const off = await a.tool('query', {
      sql: "UPDATE shop.customers SET name = 'anon' WHERE id = 2",
      database: db,
      read_only: false,
    })
    expect(off.data.statements[0].affectedRows).toBe(1)
  })
})
