import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropCreatedDatabases } from '../../../../tests/pg/support/database.ts'
import { type PgApp, admin, pgApp, pgConfig } from './support.ts'

/**
 * Values from files: a bytea value sent as bytes (what the Insert page and the grid send for an
 * uploaded file) arrives byte for byte, and a change set larger than MaxUploadSize allows is refused.
 */
let db: string
let t: PgApp
let small: PgApp
let base: string

beforeAll(async () => {
  db = await createDatabase('values')
  await admin(
    'CREATE TABLE public.files (id integer PRIMARY KEY, body bytea, at timestamptz, span interval)',
    undefined,
    db,
  )
  base = `/api/servers/1/databases/${db}/schemas/public/tables/files`
  t = pgApp()
  expect((await t.loginAs('super')).status).toBe(200)
  small = pgApp(pgConfig({}, { MaxUploadSize: 4096 }))
  expect((await small.loginAs('super')).status).toBe(200)
})
afterAll(async () => {
  await t?.close()
  await small?.close()
  await dropCreatedDatabases()
})

const fileOf = (n: number) => Uint8Array.from({ length: n }, (_v, i) => (i * 7) % 256)
const insert = (id: number, bytes: Uint8Array) => ({
  changes: [
    {
      op: 'insert',
      values: [
        { field: ['id'], value: String(id) },
        { field: ['body'], value: { b64: Buffer.from(bytes).toString('base64'), bytes: bytes.length } },
        // as the date picker writes them
        { field: ['at'], value: '2026-03-04 13:45:10+02:00' },
        { field: ['span'], value: '1 year 2 mons 3 days 04:05:06' },
      ],
    },
  ],
})

describe('values from files', () => {
  it('stores bytes as they were read, with picked dates and a built interval', async () => {
    const bytes = fileOf(200_000)
    const r = await t.post(`${base}/changes`, insert(1, bytes))
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(r.json.ok).toBe(true)
    const [row] = await admin(
      "SELECT md5(body), length(body)::text, (at AT TIME ZONE 'UTC')::text, span::text FROM public.files WHERE id = 1",
      undefined,
      db,
    )
    const md5 = (await import('node:crypto')).createHash('md5').update(bytes).digest('hex')
    expect(row).toEqual([md5, '200000', '2026-03-04 11:45:10', '1 year 2 mons 3 days 04:05:06'])
  })

  it('refuses a change set larger than MaxUploadSize allows, and stores nothing', async () => {
    const r = await small.post(`${base}/changes`, insert(2, fileOf(40_000)))
    expect(r.status).toBe(400)
    expect(r.json.error.message).toContain('too large')
    expect(await admin('SELECT count(*)::text FROM public.files WHERE id = 2', undefined, db)).toEqual([
      ['0'],
    ])
    // within the limit it goes through
    const ok = await small.post(`${base}/changes`, insert(3, fileOf(1000)))
    expect(ok.status, JSON.stringify(ok.json)).toBe(200)
  })
})
