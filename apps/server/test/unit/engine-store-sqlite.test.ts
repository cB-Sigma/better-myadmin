import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { resolveConfig } from '@bettermyadmin/config'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { testApp } from '../support/app.ts'

/**
 * The store of a server without a configuration storage is no engine's: the same routes on a
 * SQLite server (docs/architecture/22-configuration-store.md). The person is the one the access
 * rules of the files know.
 */
// biome-ignore lint/suspicious/noExplicitAny: the tests assert on what they read
type Json = Record<string, any>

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
const db = '/api/servers/1/databases/shop'
const table = `${db}/schemas/main/tables/items`

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bma-store-sqlite-'))
  const file = join(dir, 'shop.db')
  const made = new DatabaseSync(file)
  made.exec(
    "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, ip TEXT); INSERT INTO items VALUES (1, 'one', NULL)",
  )
  made.close()
  t = testApp(
    resolveConfig({
      blowfish_secret: 'test-secret-test-secret-test-secret!',
      DataDir: join(dir, 'data'),
      QueryHistoryDB: true,
      Servers: [
        {
          engine: 'sqlite',
          auth_type: 'config',
          user: 'ada',
          single_user: true,
          sqlite_files: [{ path: file, name: 'shop', read_only: false, allow: { write: 'ada' } }],
        },
      ],
    }),
  )
  await t.req('GET', '/api/auth/state')
})
afterAll(async () => {
  await t.deps.engines.closeAll()
  await t.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('the store on a SQLite server', () => {
  it('bookmarks, preferences and the query history are the person’s', async () => {
    const made = await post('/api/servers/1/bookmarks', {
      db: 'shop',
      label: 'all',
      query: 'SELECT * FROM items',
    })
    expect(made.status, JSON.stringify(made.json)).toBe(200)
    const list = await get('/api/servers/1/bookmarks?db=shop')
    expect(list.json.bookmarks).toMatchObject([{ label: 'all', user: 'ada' }])
    expect((await post('/api/servers/1/prefs/option', { path: 'MaxRows', value: 50 })).json.success).toBe(
      true,
    )
    const ran = await post(`${db}/execute`, {
      query: { language: 'sql:sqlite', text: 'SELECT count(*) FROM items' },
      history: true,
    })
    expect(ran.json.statements[0].error).toBeNull()
    const history = await get('/api/servers/1/sql/history')
    expect((history.json.history as Json[]).map((x) => x.sqlquery)).toContain('SELECT count(*) FROM items')
  })

  it('central columns and transformations', async () => {
    const tabs = ((await get(`${db}/scope`)).json.tabs as Json[]).map((x) => x.key)
    expect(tabs).toEqual(expect.arrayContaining(['central_columns', 'tracking']))
    const from = await post(`${table}/central-columns`, { action: 'add', columns: ['name'] })
    expect(from.json).toMatchObject({ ok: true, changed: ['name'] })
    expect((await get(`${db}/central-columns`)).json.columns).toMatchObject([
      { name: 'name', type: 'TEXT', nullable: false },
    ])
    await post(`${table}/transformations`, { column: 'ip', inputTransformation: 'Input/Text_Plain_Iptolong' })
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

  it('tracking records the changes of rows and the statements of the query page', async () => {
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
    expect(changed.json.ok).toBe(true)
    await post(`${db}/execute`, {
      query: { language: 'sql:sqlite', text: "UPDATE items SET name = 'x' WHERE id = 3" },
    })
    const report = await post(`${table}/tracking/report`, { version: 1 })
    const entries = report.json.entries as Json[]
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({ kind: 'data', username: 'ada' })
    expect(entries[0]?.statement).toMatch(/^INSERT INTO/)
    expect(entries[1]).toMatchObject({ kind: 'data', username: 'ada' })
    expect(entries[1]?.statement).toBe("UPDATE items SET name = 'x' WHERE id = 3")
    expect(report.json.snapshot.columns.map((x: Json) => x.name)).toEqual(['id', 'name', 'ip'])
    expect((await get(`${db}/tracking`)).json.tables).toMatchObject([
      { names: ['main', 'items'], version: 1 },
    ])
  })
})
