import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import mysql from 'mysql2/promise'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { MYSQL, testApp, testConfig } from '../support/app.ts'

/**
 * The agent API and its MCP endpoint (docs/features/16-agent-api.md): every request authenticates
 * on its own (Basic / config / the SignonPage's agentCredentials), passes the login rules, and runs
 * with the MySQL user's privileges; no session, no CSRF token, but no cross-site requests either.
 */
// biome-ignore lint/suspicious/noExplicitAny: response JSON read loosely in assertions
type Any = any
const DB = 'agent_it'
const OTHER = 'agent_it_other'
const USER = 'agent_it_user'
const base = '/api/agent/v1/servers/1'
const basic = (u: string, p: string) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`

let root: mysql.Connection
let t: ReturnType<typeof testApp>
let dir: string

async function call(
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string>; auth?: string | null } = {},
): Promise<{ status: number; json: Any; res: Response }> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) }
  if (init.auth !== null) headers.Authorization = init.auth ?? basic(USER, USER)
  if (init.body !== undefined && headers['Content-Type'] === undefined)
    headers['Content-Type'] = 'application/json'
  const res = await t.app.request(`${base}${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers,
    ...(init.body !== undefined
      ? { body: typeof init.body === 'string' ? init.body : JSON.stringify(init.body) }
      : {}),
  })
  const text = await res.text()
  return { status: res.status, json: text === '' ? null : JSON.parse(text), res }
}
const mcp = (msg: unknown, headers: Record<string, string> = {}) => call('/mcp', { body: msg, headers })

beforeAll(async () => {
  root = await mysql.createConnection({ ...MYSQL, multipleStatements: true })
  await root.query(`DROP DATABASE IF EXISTS ${DB}; DROP DATABASE IF EXISTS ${OTHER};
    CREATE DATABASE ${DB}; CREATE DATABASE ${OTHER};
    CREATE TABLE ${DB}.items (id INT PRIMARY KEY AUTO_INCREMENT, name VARCHAR(20) NOT NULL COMMENT 'the name',
      price DECIMAL(20,4), data VARBINARY(4), big BIGINT UNSIGNED, KEY by_name (name, price)) COMMENT 'stock';
    INSERT INTO ${DB}.items (name, price, data, big) VALUES ('a', 1.5, 0x00ff, 18446744073709551615), ('b', NULL, NULL, 1), ('c', 3, NULL, 2);
    CREATE VIEW ${DB}.v AS SELECT id FROM ${DB}.items;
    CREATE TABLE ${DB}.parts (id INT PRIMARY KEY, item_id INT NOT NULL, qty INT, CONSTRAINT qty_positive CHECK (qty > 0),
      CONSTRAINT fk_parts_item FOREIGN KEY (item_id) REFERENCES ${DB}.items (id) ON DELETE CASCADE);
    CREATE TABLE ${DB}.log (note VARCHAR(40));
    CREATE TRIGGER ${DB}.parts_log AFTER INSERT ON ${DB}.parts FOR EACH ROW INSERT INTO ${DB}.log VALUES (CONCAT('part ', NEW.id));
    CREATE FUNCTION ${DB}.twice(n INT) RETURNS INT DETERMINISTIC COMMENT 'two of it' RETURN n * 2;
    CREATE PROCEDURE ${DB}.note_it(IN what VARCHAR(40)) BEGIN INSERT INTO ${DB}.log VALUES (what); END;
    CREATE EVENT ${DB}.sweep ON SCHEDULE EVERY 1 DAY DISABLE DO DELETE FROM ${DB}.log;
    CREATE TABLE ${OTHER}.secret (x INT);
    DROP USER IF EXISTS '${USER}'@'%'; CREATE USER '${USER}'@'%' IDENTIFIED BY '${USER}';
    GRANT SELECT, INSERT, UPDATE, DELETE, SHOW VIEW ON ${DB}.* TO '${USER}'@'%';
    GRANT EXECUTE ON FUNCTION ${DB}.twice TO '${USER}'@'%';`)
  // under the workspace: the test runner loads the SignonPage module (as auth-types.test.ts)
  mkdirSync(join(process.cwd(), '.data'), { recursive: true })
  dir = mkdtempSync(join(process.cwd(), '.data', 'agent-'))
})
afterAll(async () => {
  await root.query(
    `DROP DATABASE IF EXISTS ${DB}; DROP DATABASE IF EXISTS ${OTHER}; DROP USER IF EXISTS '${USER}'@'%'`,
  )
  await root.end()
  rmSync(dir, { recursive: true, force: true })
})
afterEach(async () => t?.close())

describe('agent API: enabling and authentication', () => {
  it('is off by default (AgentApi)', async () => {
    t = testApp(testConfig({}))
    const r = await call('/databases')
    expect(r.status).toBe(404)
    expect(r.json.error.message).toMatch(/AgentApi/)
  })

  it('cookie auth: HTTP Basic, a 401 that asks for it, wrong passwords counted by the login limiter', async () => {
    t = testApp(testConfig({ AgentApi: true, LoginRateLimit: { maxAttempts: 3 } }))
    const none = await call('/databases', { auth: null })
    expect(none.status).toBe(401)
    expect(none.res.headers.get('WWW-Authenticate')).toMatch(/^Basic /)
    const bad = await call('/databases', { auth: basic(USER, 'wrong') })
    expect(bad.status).toBe(401)
    expect(bad.json.error.code).toBe('AUTH_REQUIRED')
    await call('/databases', { auth: basic(USER, 'wrong') })
    await call('/databases', { auth: basic(USER, 'wrong') })
    // locked out now, even with the right password
    const locked = await call('/databases')
    expect(locked.status).toBe(429)
  })

  it('the login rules apply (AllowRoot), and no session cookie is set', async () => {
    t = testApp(testConfig({ AgentApi: true }, { AllowRoot: false }))
    const r = await call('/databases', { auth: basic('root', MYSQL.password) })
    expect(r.status).toBe(403)
    const ok = await call('/databases')
    expect(ok.status).toBe(200)
    expect(ok.res.headers.get('Set-Cookie')).toBeNull()
  })

  it('config auth: the configured user, no credentials in the request', async () => {
    t = testApp(testConfig({ AgentApi: true }, { auth_type: 'config', user: USER, password: USER }))
    const r = await call('/databases', { auth: null })
    expect(r.status).toBe(200)
    expect(r.json.databases).toContain(DB)
  })

  it("signon auth: the SignonPage module's agentCredentials export", async () => {
    const file = join(dir, 'signon.mjs')
    writeFileSync(
      file,
      `export default () => new Response('page')
export function agentCredentials(request) {
  const u = request.headers.get('x-test-user')
  return u === null ? null : { user: u, password: u }
}`,
    )
    t = testApp(
      testConfig(
        { AgentApi: true },
        { auth_type: 'signon', SignonSession: 'S', SignonURL: '/signon/', SignonPage: file },
      ),
    )
    expect((await call('/databases', { auth: null })).status).toBe(401)
    const r = await call('/databases', { auth: null, headers: { 'x-test-user': USER } })
    expect(r.status).toBe(200)
    expect(r.json.databases).toContain(DB)
  })

  it('refuses cross-site requests: another Origin, a POST that is not JSON', async () => {
    t = testApp(testConfig({ AgentApi: true }))
    const cross = await call('/databases', { headers: { Origin: 'https://evil.example' } })
    expect(cross.status).toBe(403)
    const form = await call('/query', {
      body: 'sql=SELECT+1',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    })
    expect(form.status).toBe(415)
    const same = await call('/databases', { headers: { Origin: 'http://localhost', Host: 'localhost' } })
    expect(same.status).toBe(200)
  })
})

describe("agent API: reading and querying with the user's privileges", () => {
  it('databases (only those the user may see), tables, describe', async () => {
    t = testApp(testConfig({ AgentApi: true }))
    const dbs = (await call('/databases')).json.databases as string[]
    expect(dbs).toContain(DB)
    expect(dbs).not.toContain(OTHER)
    const tables = (await call(`/databases/${DB}/tables`)).json.tables
    expect(tables).toEqual([
      expect.objectContaining({ name: 'items', type: 'table', engine: 'InnoDB', comment: 'stock' }),
      expect.objectContaining({ name: 'log', type: 'table' }),
      expect.objectContaining({ name: 'parts', type: 'table' }),
      expect.objectContaining({ name: 'v', type: 'view', rows: null }),
    ])
    const d = (await call(`/databases/${DB}/tables/items`)).json
    // MariaDB keeps the display widths MySQL 8 dropped (int(11), bigint(20) unsigned)
    expect(
      d.columns.map((c: Any) => [c.name, c.type.replace(/^(int|bigint)\(\d+\)/, '$1'), c.nullable]),
    ).toEqual([
      ['id', 'int', false],
      ['name', 'varchar(20)', false],
      ['price', 'decimal(20,4)', true],
      ['data', 'varbinary(4)', true],
      ['big', 'bigint unsigned', true],
    ])
    expect(d.columns[1].comment).toBe('the name')
    expect(d.indexes).toEqual([
      { name: 'PRIMARY', unique: true, type: 'BTREE', columns: ['id'] },
      { name: 'by_name', unique: false, type: 'BTREE', columns: ['name', 'price'] },
    ])
    expect(d.create).toMatch(/^CREATE TABLE `items`/)
    // another database: the server's own refusal
    const denied = await call(`/databases/${OTHER}/tables`)
    expect(denied.status).toBe(400)
    expect(denied.json.error.errno).toBe(1044)
  })

  it('query: exact values, binary as base64, the row limit, writes, stop at the first error', async () => {
    t = testApp(testConfig({ AgentApi: true }))
    const r = await call('/query', {
      body: { sql: 'SELECT id, name, price, data, big FROM items ORDER BY id', db: DB, maxRows: 2 },
    })
    expect(r.status).toBe(200)
    const [s] = r.json.statements
    expect(s.columns.map((c: Any) => c.name)).toEqual(['id', 'name', 'price', 'data', 'big'])
    expect(s.rows).toEqual([
      ['1', 'a', '1.5000', { base64: 'AP8=' }, '18446744073709551615'],
      ['2', 'b', null, null, '1'],
    ])
    expect(s.truncated).toBe(true)
    const all = (await call('/query', { body: { sql: `SELECT id FROM ${DB}.items`, maxRows: 3 } })).json
      .statements[0]
    expect(all.truncated).toBe(false)
    expect(all.rows).toHaveLength(3)

    const w = await call('/query', {
      body: {
        sql: "INSERT INTO items (name) VALUES ('d'); UPDATE items SET price = 9 WHERE name = 'd'; SELECT nope FROM items; SELECT 1",
        db: DB,
      },
    })
    const st = w.json.statements
    expect(st).toHaveLength(3)
    expect(st[0]).toMatchObject({ affectedRows: 1, insertId: '4' })
    expect(st[1]).toMatchObject({ affectedRows: 1 })
    expect(st[2].error).toMatchObject({ errno: 1054 })
    // a privilege the user lacks
    const drop = (await call('/query', { body: { sql: 'DROP TABLE items', db: DB } })).json.statements[0]
    expect(drop.error.errno).toBe(1142)
  })

  it('DROP DATABASE follows AllowUserDropDatabase, as in the SQL box', async () => {
    await root.query(`GRANT DROP ON ${DB}.* TO '${USER}'@'%'`)
    try {
      t = testApp(testConfig({ AgentApi: true }))
      const r = (await call('/query', { body: { sql: `DROP DATABASE ${DB}` } })).json.statements[0]
      expect(r.error.message).toMatch(/DROP DATABASE/)
      const [[exists]] = (await root.query(`SHOW DATABASES LIKE '${DB}'`)) as unknown as [unknown[]]
      expect(exists).toBeDefined()
    } finally {
      await root.query(`REVOKE DROP ON ${DB}.* FROM '${USER}'@'%'`)
    }
  })

  it('describe: foreign keys both ways, checks and triggers beside the columns and indexes', async () => {
    t = testApp(testConfig({ AgentApi: true }))
    const admin = { auth: basic(MYSQL.user, MYSQL.password) }
    const parts = (await call(`/databases/${DB}/tables/parts`, admin)).json
    expect(parts.foreignKeys).toEqual([
      {
        name: 'fk_parts_item',
        columns: ['item_id'],
        database: DB,
        table: 'items',
        referencedColumns: ['id'],
        onUpdate: expect.any(String),
        onDelete: 'CASCADE',
      },
    ])
    expect(parts.referencedBy).toEqual([])
    expect(parts.checks).toEqual([{ name: 'qty_positive', expression: expect.stringMatching(/qty.*> 0/) }])
    expect(parts.triggers).toEqual([
      {
        name: 'parts_log',
        timing: 'after',
        events: ['insert'],
        forEachRow: true,
        enabled: true,
        definition: expect.stringMatching(
          /^CREATE .*TRIGGER .*parts_log.* AFTER INSERT ON .*parts.* FOR EACH ROW/is,
        ),
      },
    ])
    const items = (await call(`/databases/${DB}/tables/items`, admin)).json
    expect(items.foreignKeys).toEqual([])
    expect(items.referencedBy).toEqual([
      expect.objectContaining({ name: 'fk_parts_item', database: DB, table: 'parts', columns: ['item_id'] }),
    ])
    expect(items.triggers).toEqual([])
    // a view has columns and nothing else of these
    const view = (await call(`/databases/${DB}/tables/v`, admin)).json
    expect(view).toMatchObject({ foreignKeys: [], referencedBy: [], triggers: [] })
    // MySQL lists a table's triggers to an account with the TRIGGER privilege on it only; MariaDB
    // names them and keeps the statement back
    const mine = (await call(`/databases/${DB}/tables/parts`)).json
    expect(mine.triggers.every((t: { definition: string | null }) => t.definition === null)).toBe(true)
    expect(mine.triggers.length).toBeLessThanOrEqual(1)
    expect(mine.foreignKeys).toHaveLength(1)
    expect((await call(`/databases/${DB}/tables/no_such_table`)).status).toBe(400)
  })

  it('objects: the routines and events of a database, as the user may see them', async () => {
    t = testApp(testConfig({ AgentApi: true }))
    const admin = { auth: basic(MYSQL.user, MYSQL.password) }
    const all = await call(`/databases/${DB}/objects`, admin)
    expect(all.status).toBe(200)
    expect(all.json.objects.map((o: Any) => `${o.kind}:${o.name}`)).toEqual([
      'function:twice',
      'procedure:note_it',
      'event:sweep',
    ])
    expect(all.json.objects[2].notes).toEqual(['disabled'])
    const functions = await call(`/databases/${DB}/objects?kind=function`, admin)
    expect(functions.json.objects).toEqual([{ name: 'twice', kind: 'function', comment: '' }])
    // the user was granted the function and nothing else
    const mine = await call(`/databases/${DB}/objects`)
    expect(mine.json.objects.map((o: Any) => o.name)).toEqual(['twice'])

    const table = await call(`/databases/${DB}/objects?kind=table`, admin)
    expect(table.status).toBe(400)
    expect(table.json.error.message).toMatch(/listed with the tables.*function, procedure, event/)
    expect((await call(`/databases/${DB}/objects?kind=sequence`, admin)).status).toBe(400)
    expect((await call(`/databases/${DB}/objects?schema=public`, admin)).status).toBe(404)
    expect((await call('/databases/no_such_database_zz/objects', admin)).status).toBe(404)
    // a database the user has nothing in: not there, as far as this user can tell
    expect((await call(`/databases/${OTHER}/objects`)).status).toBe(404)
  })

  it('definitions: the statements the server writes, and what the user may read of them', async () => {
    t = testApp(testConfig({ AgentApi: true }))
    const admin = { auth: basic(MYSQL.user, MYSQL.password) }
    const def = async (kind: string, name: string, init: { auth?: string } = admin) =>
      call(`/databases/${DB}/definitions/${kind}/${name}`, init)
    const table = await def('table', 'parts')
    expect(table.status).toBe(200)
    expect(table.json).toMatchObject({ database: DB, kind: 'table', name: 'parts' })
    expect(table.json.definition).toMatch(/^CREATE TABLE `parts` \(/)
    expect(table.json.definition).toContain('CONSTRAINT `fk_parts_item` FOREIGN KEY')
    expect((await def('view', 'v')).json.definition).toMatch(/^CREATE .*VIEW .*`v` AS select/is)
    const fn = await def('function', 'twice')
    expect(fn.json.definition).toMatch(/CREATE .*FUNCTION `twice`\(.*\) RETURNS int/is)
    expect(fn.json.definition).toMatch(/^DELIMITER \$\$\n/)
    expect(fn.json.warnings).toBeUndefined()
    expect((await def('procedure', 'note_it')).json.definition).toMatch(/CREATE .*PROCEDURE `note_it`/is)
    expect((await def('event', 'sweep')).json.definition).toMatch(
      /CREATE .*EVENT `sweep` ON SCHEDULE EVERY 1 DAY/is,
    )

    // the user may run the function: the server shows its header and keeps the body to itself
    const mine = await def('function', 'twice', {})
    expect(mine.status).toBe(200)
    expect(mine.json.definition).toBe('')
    expect(mine.json.warnings).toEqual([expect.stringMatching(/may not read the definition/)])
    expect((await def('procedure', 'note_it', {})).status).toBe(404)
    expect((await def('table', 'parts', {})).json.definition).toMatch(/^CREATE TABLE/)

    expect((await def('function', 'no_such_function')).status).toBe(404)
    // a procedure is not a function
    expect((await def('function', 'note_it')).status).toBe(404)
    const kind = await def('sequence', 'x')
    expect(kind.status).toBe(400)
    expect(kind.json.error.message).toMatch(/The kinds are: table, view, function, procedure, event\./)
    expect((await call(`/databases/${DB}/definitions/table/parts?schema=public`, admin)).status).toBe(404)
    expect((await call('/databases/no_such_database_zz/definitions/table/parts', admin)).status).toBe(404)
    // a name with what a path cannot hold as it is
    expect((await def('table', encodeURIComponent('no/such table'))).status).toBe(404)
  })

  it('explain', async () => {
    t = testApp(testConfig({ AgentApi: true }))
    const r = (await call('/explain', { body: { sql: "SELECT * FROM items WHERE name = 'a'", db: DB } })).json
    expect(r.sql).toBe("EXPLAIN SELECT * FROM items WHERE name = 'a'")
    expect(r.columns.map((c: Any) => c.name)).toContain('key')
    expect(r.rows[0]).toContain('by_name')
  })
})

describe('agent API: what a MySQL server does not have is refused, never ignored', () => {
  it('says what this server has', async () => {
    t = testApp(testConfig({ AgentApi: true }))
    const r = await call('')
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({
      label: 'MySQL',
      accounts: true,
      schemas: false,
      querySchema: false,
      readOnly: false,
      explain: true,
      analyze: false,
      kinds: ['table', 'view'],
      objectKinds: ['function', 'procedure', 'event'],
      definitions: true,
    })
  })

  it('readOnly, a schema and analyze answer UNSUPPORTED, and nothing runs', async () => {
    t = testApp(testConfig({ AgentApi: true }))
    const [[before]] = (await root.query(`SELECT COUNT(*) AS n FROM ${DB}.items`)) as Any
    const ro = await call('/query', { body: { sql: 'DELETE FROM items', db: DB, readOnly: true } })
    expect(ro.status).toBe(404)
    expect(ro.json.error.code).toBe('UNSUPPORTED')
    const [[after]] = (await root.query(`SELECT COUNT(*) AS n FROM ${DB}.items`)) as Any
    expect(after.n).toBe(before.n)
    // false asks for nothing
    expect((await call('/query', { body: { sql: 'SELECT 1', db: DB, readOnly: false } })).status).toBe(200)
    expect((await call('/query', { body: { sql: 'SELECT 1', db: DB, schema: 'public' } })).status).toBe(404)
    expect((await call('/explain', { body: { sql: 'SELECT 1', db: DB, analyze: true } })).status).toBe(404)
    expect((await call(`/databases/${DB}/schemas`)).status).toBe(404)
    expect((await call(`/databases/${DB}/tables?schema=public`)).status).toBe(404)
    // a member this API does not know
    expect((await call('/query', { body: { sql: 'SELECT 1', db: DB, read_only: true } })).status).toBe(400)
  })

  it('MCP: the tools of a MySQL server, and an argument one does not list is an error', async () => {
    t = testApp(testConfig({ AgentApi: true }))
    const list = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(list.json.result.tools.map((x: Any) => x.name)).toEqual([
      'list_databases',
      'list_tables',
      'describe_table',
      'list_objects',
      'get_definition',
      'query',
      'explain',
    ])
    const tool = (name: string) => list.json.result.tools.find((x: Any) => x.name === name)
    expect(Object.keys(tool('list_objects').inputSchema.properties)).toEqual(['database', 'kind'])
    expect(tool('list_objects').inputSchema.properties.kind.enum).toEqual(['function', 'procedure', 'event'])
    expect(Object.keys(tool('get_definition').inputSchema.properties)).toEqual(['database', 'kind', 'name'])
    expect(Object.keys(tool('explain').inputSchema.properties)).toEqual(['sql', 'database'])
    for (const [name, args] of [
      ['list_objects', { database: DB, schema: 'public' }],
      ['get_definition', { database: DB, schema: 'public', kind: 'table', name: 'items' }],
      ['explain', { sql: 'SELECT 1', analyze: true }],
    ] as const) {
      const refused = await mcp({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name, arguments: args },
      })
      expect(refused.json.error, name).toMatchObject({ code: -32602 })
    }
    const query = list.json.result.tools.find((x: Any) => x.name === 'query')
    expect(Object.keys(query.inputSchema.properties)).toEqual(['sql', 'database', 'max_rows'])
    const [[before]] = (await root.query(`SELECT COUNT(*) AS n FROM ${DB}.items`)) as Any
    const ro = await mcp({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'query', arguments: { sql: 'DELETE FROM items', database: DB, read_only: true } },
    })
    expect(ro.json.error.code).toBe(-32602)
    const [[after]] = (await root.query(`SELECT COUNT(*) AS n FROM ${DB}.items`)) as Any
    expect(after.n).toBe(before.n)
    const unknown = await mcp({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'list_schemas', arguments: { database: DB } },
    })
    expect(unknown.json.error.code).toBe(-32602)
  })
})

describe('MCP endpoint', () => {
  it('initialize, tools/list, notifications, a tool call, errors', async () => {
    t = testApp(testConfig({ AgentApi: true }))
    const init = await mcp({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    })
    expect(init.json.result).toMatchObject({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'bettermyadmin' },
    })
    expect((await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202)
    const list = await mcp(
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { 'MCP-Protocol-Version': '2025-06-18' },
    )
    expect(list.json.result.tools.map((x: Any) => x.name)).toContain('get_definition')
    const tool = async (name: string, args: Record<string, unknown>) =>
      (await mcp({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name, arguments: args } })).json
        .result
    const objects = await tool('list_objects', { database: DB })
    expect(objects.isError).toBe(false)
    expect(objects.structuredContent.objects.map((o: Any) => o.name)).toEqual(['twice'])
    const made = await tool('get_definition', { database: DB, kind: 'view', name: 'v' })
    expect(made.isError).toBe(false)
    expect(made.structuredContent.definition).toMatch(/VIEW .*`v` AS select/i)
    const gone = await tool('get_definition', { database: DB, kind: 'view', name: 'nope' })
    expect(gone.isError).toBe(true)
    expect(gone.content[0].text).toMatch(/Unknown view: nope/)
    // a kind the tool does not list is an error of the protocol
    const wrong = await mcp({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'list_objects', arguments: { database: DB, kind: 'table' } },
    })
    expect(wrong.json.error).toMatchObject({ code: -32602 })
    const described = await tool('describe_table', { database: DB, table: 'parts' })
    expect(described.structuredContent.foreignKeys[0]).toMatchObject({ table: 'items', columns: ['item_id'] })
    const plan = await tool('explain', { sql: 'SELECT * FROM items', database: DB })
    expect(plan.isError).toBe(false)

    const q = await mcp({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'query',
        arguments: { sql: 'SELECT name FROM items ORDER BY id LIMIT 1', database: DB },
      },
    })
    expect(q.json.result.isError).toBe(false)
    expect(q.json.result.structuredContent.statements[0].rows).toEqual([['a']])
    expect(JSON.parse(q.json.result.content[0].text)).toEqual(q.json.result.structuredContent)

    const failed = await mcp({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'query', arguments: { sql: 'SELECT nope' } },
    })
    expect(failed.json.result.isError).toBe(true)
    const denied = await mcp({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'list_tables', arguments: { database: OTHER } },
    })
    expect(denied.json.result.isError).toBe(true)
    expect(denied.json.result.content[0].text).toMatch(/denied/)
    const unknown = await mcp({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'nope', arguments: {} },
    })
    expect(unknown.json.error.code).toBe(-32602)
    const missing = await mcp({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'describe_table', arguments: { database: DB } },
    })
    expect(missing.json.error.code).toBe(-32602)
    expect((await mcp({ jsonrpc: '2.0', id: 8, method: 'nope' })).json.error.code).toBe(-32601)
    expect((await mcp('{bad', {})).json.error.code).toBe(-32700)
    expect(
      (await mcp({ jsonrpc: '2.0', id: 9, method: 'ping' }, { 'MCP-Protocol-Version': '1999-01-01' })).status,
    ).toBe(400)
    expect((await call('/mcp')).status).toBe(405)
  })

  it('without credentials: a 401 before any method runs', async () => {
    t = testApp(testConfig({ AgentApi: true }))
    const r = await call('/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' }, auth: null })
    expect(r.status).toBe(401)
    expect(r.res.headers.get('WWW-Authenticate')).toMatch(/^Basic /)
  })
})
