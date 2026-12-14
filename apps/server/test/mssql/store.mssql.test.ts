import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from '@bettermyadmin/config'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  CREDS,
  SERVER,
  admin,
  dropDatabase,
  freshDatabase,
  named,
} from '../../../../packages/engine-mssql/test/db/support.ts'
import { testApp } from '../support/app.ts'

/**
 * The store of a server without a configuration storage on a SQL Server: the same routes as on
 * PostgreSQL and SQLite (docs/architecture/22-configuration-store.md), kept per login in the
 * local store.
 */
// biome-ignore lint/suspicious/noExplicitAny: the tests assert on what they read
type Json = Record<string, any>

const DB = named('store')
let dir: string
let t: ReturnType<typeof testApp>
const post = async (path: string, body: unknown = {}) => {
  const r = await t.req('POST', path, body)
  return { ...r, json: r.json as Json }
}
const get = async (path: string) => {
  const r = await t.req('GET', path)
  return { ...r, json: r.json as Json }
}
const db = `/api/servers/1/databases/${encodeURIComponent(DB)}`
const table = `${db}/schemas/dbo/tables/items`

beforeAll(async () => {
  await freshDatabase(DB)
  await admin(
    DB,
    'CREATE TABLE dbo.items (id int CONSTRAINT pk_items PRIMARY KEY, name nvarchar(40) NOT NULL, ip nvarchar(40) NULL)',
    "INSERT INTO dbo.items VALUES (1, N'one', NULL)",
  )
  dir = mkdtempSync(join(tmpdir(), 'bma-store-mssql-'))
  t = testApp(
    resolveConfig({
      blowfish_secret: 'test-secret-test-secret-test-secret!',
      DataDir: join(dir, 'data'),
      QueryHistoryDB: true,
      Servers: [
        {
          host: String(SERVER.host),
          port: Number(SERVER.port),
          engine: 'mssql',
          trust_server_certificate: true,
          auth_type: 'config',
          user: CREDS.user,
          password: CREDS.password,
        },
      ],
    }),
  )
  await t.req('GET', '/api/auth/state')
}, 120_000)
afterAll(async () => {
  await t.deps.engines.closeAll()
  await t.close()
  await dropDatabase(DB)
  rmSync(dir, { recursive: true, force: true })
})

describe('the store on a SQL Server', () => {
  it('bookmarks, preferences and the query history are the login’s', async () => {
    const made = await post('/api/servers/1/bookmarks', {
      db: DB,
      label: 'all',
      query: 'SELECT * FROM dbo.items',
    })
    expect(made.status, JSON.stringify(made.json)).toBe(200)
    const list = await get(`/api/servers/1/bookmarks?db=${encodeURIComponent(DB)}`)
    expect(list.json.bookmarks).toMatchObject([{ label: 'all', user: CREDS.user }])
    const pref = await post('/api/servers/1/prefs/option', { path: 'MaxRows', value: 50 })
    expect(pref.json.success, JSON.stringify(pref.json)).toBe(true)
    const ran = await post(`${db}/execute`, {
      query: { language: 'sql:mssql', text: 'SELECT count(*) FROM dbo.items' },
      history: true,
    })
    expect(ran.json.statements?.[0]?.error ?? null, JSON.stringify(ran.json)).toBeNull()
    const history = await get('/api/servers/1/sql/history')
    expect((history.json.history as Json[]).map((x) => x.sqlquery)).toContain(
      'SELECT count(*) FROM dbo.items',
    )
  })

  it('central columns and transformations', async () => {
    const tabs = ((await get(`${db}/scope`)).json.tabs as Json[]).map((x) => x.key)
    expect(tabs).toEqual(expect.arrayContaining(['central_columns', 'tracking']))
    const from = await post(`${table}/central-columns`, { action: 'add', columns: ['name'] })
    expect(from.json, JSON.stringify(from.json)).toMatchObject({ ok: true, changed: ['name'] })
    expect((await get(`${db}/central-columns`)).json.columns).toMatchObject([
      { name: 'name', nullable: false },
    ])
    const set = await post(`${table}/transformations`, {
      column: 'ip',
      inputTransformation: 'Input/Text_Plain_Iptolong',
    })
    expect(set.status, JSON.stringify(set.json)).toBe(200)
    const saved = await post(`${table}/changes`, {
      changes: [
        {
          op: 'insert',
          values: [
            { field: ['id'], value: '2' },
            { field: ['name'], value: 'two' },
            { field: ['ip'], value: '127.0.0.1' },
          ],
        },
      ],
    })
    expect(saved.json.ok, JSON.stringify(saved.json)).toBe(true)
    const rows = await post(`${table}/browse`, { limit: 10 })
    expect(JSON.stringify(rows.json.records)).toContain('2130706433')
  })

  it('tracking records the changes of rows made in the grid', async () => {
    expect((await post(`${table}/tracking/versions`, {})).status).toBe(200)
    const page = await get(`${table}/tracking`)
    expect(page.json).toMatchObject({ available: true, tracked: true, console: true })
    const changed = await post(`${table}/changes`, {
      changes: [
        {
          op: 'insert',
          values: [
            { field: ['id'], value: '3' },
            { field: ['name'], value: 'three' },
          ],
        },
      ],
    })
    expect(changed.json.ok, JSON.stringify(changed.json)).toBe(true)
    const report = await post(`${table}/tracking/report`, { version: 1 })
    const entries = report.json.entries as Json[]
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ kind: 'data', username: CREDS.user })
    // what ran is recorded: on SQL Server the INSERT inside the batch that returns the stored row
    expect(entries[0]?.statement).toMatch(/INSERT INTO/)
    expect(report.json.snapshot.columns.map((x: Json) => x.name)).toEqual(['id', 'name', 'ip'])
    // a statement typed on the query page is recorded for the table it changes, and no other
    const typed = await post(`${db}/execute`, {
      query: {
        language: 'sql:mssql',
        text: "UPDATE dbo.items SET name = N'drei' WHERE id = 3; SELECT 1 AS one",
      },
    })
    expect(typed.status, JSON.stringify(typed.json)).toBe(200)
    const after = (await post(`${table}/tracking/report`, { version: 1 })).json.entries as Json[]
    expect(after).toHaveLength(2)
    expect(after[1]).toMatchObject({ kind: 'data' })
    expect(after[1]?.statement).toMatch(/UPDATE dbo\.items/)
  })
})
