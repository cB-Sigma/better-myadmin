import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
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
 * Export and import of the engine-neutral API on a SQL Server, over HTTP: the T-SQL dump and its
 * way back into another database, a script with GO lines, and CSV in both directions.
 */
// biome-ignore lint/suspicious/noExplicitAny: the tests assert on what they read
type Json = Record<string, any>

const DB = named('transfer')
const COPY = named('transfer_copy')
let dir: string
let t: ReturnType<typeof testApp>
const dbPath = (db: string) => `/api/servers/1/databases/${encodeURIComponent(db)}`
const tableRef = (name: string) => [
  { kind: 'database', name: DB },
  { kind: 'schema', name: 'dbo' },
  { kind: 'table', name },
]
const q = (params: Record<string, unknown>) =>
  `?${Object.entries(params)
    .map(([k, v]) => `${k}=${encodeURIComponent(typeof v === 'string' ? v : JSON.stringify(v))}`)
    .join('&')}`
const text = (s: string) => new TextEncoder().encode(s)
const events = (r: { text: string }): Json[] =>
  r.text
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Json)

async function download(path: string, request: Json) {
  const ticket = await t.req('POST', `${path}/export`, request)
  expect(ticket.status, JSON.stringify(ticket.json)).toBe(200)
  const file = await t.req('GET', `/api/servers/1/transfer/download/${(ticket.json as Json).id}`)
  return { ticket: ticket.json as Json, file }
}

beforeAll(async () => {
  await freshDatabase(DB)
  await freshDatabase(COPY)
  await admin(
    DB,
    'CREATE TABLE dbo.items (id int IDENTITY(1, 1) CONSTRAINT pk_items PRIMARY KEY, name nvarchar(40) NOT NULL, price decimal(9, 2) NULL, bin varbinary(8) NULL)',
    "INSERT INTO dbo.items (name, price, bin) VALUES (N'one', 1.50, 0x01), (N'two, \"2\"', NULL, NULL), (N'ünï', 3.00, 0x)",
    'CREATE VIEW dbo.cheap AS SELECT id, name FROM dbo.items WHERE price < 2',
  )
  dir = mkdtempSync(join(tmpdir(), 'bma-transfer-mssql-'))
  t = testApp(
    resolveConfig({
      blowfish_secret: 'test-secret-test-secret-test-secret!',
      DataDir: join(dir, 'data'),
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
  await dropDatabase(COPY)
  rmSync(dir, { recursive: true, force: true })
})

describe('export and import on a SQL Server', () => {
  it('describes the dump, the import and the bulk formats', async () => {
    const r = await t.req('GET', `${dbPath(DB)}/transfer/options`)
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    const json = r.json as Json
    expect((json.dump as Json[]).map((o) => o.name)).toEqual(
      expect.arrayContaining(['content', 'drop', 'identityInsert', 'rowsPerInsert', 'rowsPerBatch']),
    )
    expect((json.import as Json[]).map((o) => o.name)).toEqual(['singleTransaction', 'ignoreUse'])
    expect((json.bulk as Json[]).filter((f) => f.exportOnly !== true).map((f) => f.id)).toEqual(
      expect.arrayContaining(['csv', 'text']),
    )
  })

  it('exports a database as a gzipped script that loads into another database', async () => {
    const { ticket, file } = await download(dbPath(DB), { kind: 'dump', compression: 'gzip' })
    expect(ticket.filename).toBe(`${DB}.sql.gz`)
    expect(file.status).toBe(200)
    const script = gunzipSync(file.bytes).toString('utf8')
    expect(script).toContain('CREATE TABLE [dbo].[items]')
    expect(script).toContain('SET IDENTITY_INSERT [dbo].[items] ON;')
    expect(script).toMatch(/\nGO\n/)

    const r = await t.req('POST', `${dbPath(COPY)}/import`, file.bytes)
    expect(r.status, r.text).toBe(200)
    const ev = events(r)
    expect(ev.filter((e) => e.type === 'issue')).toEqual([])
    expect(ev.at(-1)).toMatchObject({ type: 'done', ok: true, errors: 0 })
    const all =
      'SELECT CONVERT(nvarchar(10), id), name, CONVERT(nvarchar(20), price), CONVERT(nvarchar(20), bin, 1) FROM dbo.items ORDER BY id'
    expect(await adminRows(COPY, all)).toEqual(await adminRows(DB, all))
    expect(await adminRows(COPY, 'SELECT name FROM dbo.cheap')).toEqual([['one']])
  })

  it('runs a script batch by batch and stops at the first error', async () => {
    const script =
      'CREATE TABLE dbo.g (n int PRIMARY KEY)\nGO\nINSERT dbo.g VALUES (1)\nGO 2\nINSERT dbo.g VALUES (5)\nGO\n'
    const r = await t.req('POST', `${dbPath(COPY)}/import`, text(script))
    expect(r.status).toBe(200)
    const ev = events(r)
    const issues = ev.filter((e) => e.type === 'issue')
    expect(issues).toHaveLength(1)
    expect(JSON.stringify(issues[0])).toContain('PRIMARY KEY')
    expect(await adminRows(COPY, 'SELECT CONVERT(nvarchar(10), n) FROM dbo.g')).toEqual([['1']])
  })

  it('writes a table as CSV and reads the file back into a table', async () => {
    const { ticket, file } = await download(dbPath(DB), {
      kind: 'bulk',
      source: { container: tableRef('items') },
      format: 'csv',
    })
    expect(ticket).toMatchObject({ filename: 'items.csv', mimeType: 'text/csv' })
    expect(file.text).toBe('id,name,price,bin\n1,one,1.50,0x01\n2,"two, ""2""",,\n3,ünï,3.00,0x\n')
    await admin(
      DB,
      'CREATE TABLE dbo.items_in (id int PRIMARY KEY, name nvarchar(40) NOT NULL, price decimal(9, 2) NULL, bin varbinary(8) NULL)',
    )
    const r = await t.req(
      'POST',
      `${dbPath(DB)}/schemas/dbo/tables/items_in/import${q({ format: 'csv' })}`,
      file.bytes,
    )
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect((r.json as Json).records).toBe(3)
    const all = (table: string) =>
      `SELECT CONVERT(nvarchar(10), id), name, CONVERT(nvarchar(20), price), CONVERT(nvarchar(20), bin, 1) FROM dbo.${table} ORDER BY id`
    expect(await adminRows(DB, all('items_in'))).toEqual(await adminRows(DB, all('items')))
  })

  it('offers the export and import tabs of a database and a table', async () => {
    const tabs = async (path: string) => {
      const r = await t.req('GET', `${path}/scope`)
      expect(r.status, JSON.stringify(r.json)).toBe(200)
      return ((r.json as Json).tabs as Json[]).map((x) => x.key)
    }
    expect(await tabs(dbPath(DB))).toEqual(expect.arrayContaining(['export', 'import']))
    expect(await tabs(`${dbPath(DB)}/schemas/dbo/tables/items`)).toEqual(
      expect.arrayContaining(['export', 'import']),
    )
  })
})
