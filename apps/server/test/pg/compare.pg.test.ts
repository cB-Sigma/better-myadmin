import { connect as tcp } from 'node:net'
import { resolveConfig } from '@bettermyadmin/config'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropCreatedDatabases } from '../../../../tests/pg/support/database.ts'
import { type Json, PG, type PgApp, SECRET, admin, pgApp, unique } from './support.ts'

/**
 * POST /api/servers/:s/compare: the statements that make a database or schema of this server hold
 * what another holds, on this server or on another server of the engine the session is logged in
 * to. Server 2 is the same PostgreSQL under a second entry; server 3 another major when one runs.
 */
const OTHER_MAJOR = PG.major === 19 ? 15 : 19
const OTHER_PORT = 5400 + OTHER_MAJOR

let a: string
let b: string
let t: PgApp
let otherUp = false
let otherDb: string | null = null

const SOURCE = [
  'CREATE SCHEMA app',
  'CREATE TABLE app.items (id integer PRIMARY KEY, label text NOT NULL, price numeric(8,2))',
  'CREATE INDEX items_label ON app.items (label)',
  'CREATE VIEW app.cheap AS SELECT i.id, i.label FROM app.items i WHERE i.price < 10',
]
const TARGET = [
  'CREATE SCHEMA app',
  'CREATE TABLE app.items (id integer PRIMARY KEY, label text)',
  'CREATE TABLE app.old (n integer)',
]

const reachable = (port: number) =>
  new Promise<boolean>((done) => {
    const socket = tcp({ host: PG.host, port })
    socket.setTimeout(1500)
    socket.once('connect', () => {
      socket.destroy()
      done(true)
    })
    for (const ev of ['error', 'timeout'] as const)
      socket.once(ev, () => {
        socket.destroy()
        done(false)
      })
  })

/** A statement on server 3, run through the application's own console. */
async function onOther(sql: string, database?: string): Promise<void> {
  const path =
    database === undefined ? '/api/servers/3/execute' : `/api/servers/3/databases/${database}/execute`
  const r = await t.post(path, { query: { language: 'sql:postgresql', text: sql } })
  if (r.status !== 200 || r.json.statements?.some((st: Json) => st.error))
    throw new Error(`${sql}: ${JSON.stringify(r.json).slice(0, 300)}`)
}

const compare = (body: Json, server = 1) => t.post(`/api/servers/${server}/compare`, body)
const db = (name: string, schema?: string) => [
  { kind: 'database', name },
  ...(schema === undefined ? [] : [{ kind: 'schema', name: schema }]),
]

beforeAll(async () => {
  a = await createDatabase('cmp_src')
  b = await createDatabase('cmp_dst')
  for (const st of SOURCE) await admin(st, undefined, a)
  for (const st of TARGET) await admin(st, undefined, b)
  otherUp = await reachable(OTHER_PORT)
  const server = { host: PG.host, port: PG.port, engine: 'postgresql' as const }
  t = pgApp(
    resolveConfig(
      {
        blowfish_secret: SECRET,
        DataDir: '',
        Servers: [
          server,
          { ...server, verbose: 'again' },
          { ...server, port: OTHER_PORT, verbose: 'other major' },
        ],
      },
      {},
    ),
  )
  expect((await t.loginAs('super')).status).toBe(200)
  if (otherUp) {
    expect((await t.loginAs('super', 3)).status).toBe(200)
    otherDb = unique('cmp_other')
    await onOther(`CREATE DATABASE "${otherDb}"`)
    for (const st of SOURCE) await onOther(st, otherDb)
  }
})
afterAll(async () => {
  await t?.close()
  if (otherDb !== null) await onOther(`DROP DATABASE IF EXISTS "${otherDb}" WITH (FORCE)`).catch(() => {})
  await dropCreatedDatabases()
})

describe('comparing namespaces over HTTP', () => {
  it('describes the options', async () => {
    const r = await t.get('/api/servers/1/compare/options')
    expect(r.status).toBe(200)
    expect(r.json.options.map((o: Json) => o.name)).toContain('drop')
    expect((await t.get('/api/servers/1')).json.caps).toContain('structure.compare')
  })

  it('compares two databases of one server and runs nothing', async () => {
    const r = await compare({ source: { path: db(a) }, target: db(b) })
    expect(r.status).toBe(200)
    const changes = Object.fromEntries(r.json.differences.map((d: Json) => [d.object, d.change]))
    expect(changes).toMatchObject({
      'table app.old': 'drop',
      'table app.items': 'alter',
      'view app.cheap': 'create',
    })
    const drop = r.json.statements.find((s: Json) => /DROP TABLE app\.old/.test(s.query.text))
    expect(drop.safety).toContain('destructive')
    expect(r.json.refused).toEqual([])
    // the target is as it was
    const rows = await admin("SELECT count(*)::text FROM pg_class WHERE relname = 'old'", undefined, b)
    expect(rows[0]?.[0]).toBe('1')
  })

  it('compares two schemas, and its statements close the difference', async () => {
    const r = await compare({
      source: { path: db(a, 'app') },
      target: db(b, 'app'),
      options: { drop: 'false' },
    })
    expect(r.status).toBe(200)
    expect(r.json.statements.some((s: Json) => /DROP TABLE/.test(s.query.text))).toBe(false)
    for (const s of r.json.statements) await admin(s.query.text, undefined, b)
    const again = await compare({
      source: { path: db(a, 'app') },
      target: db(b, 'app'),
      options: { drop: 'false' },
    })
    expect(again.json.statements).toEqual([])
  })

  it('reads the source from another server the session is logged in to', async () => {
    const before = await compare({ source: { server: 2, path: db(a) }, target: db(b) })
    expect(before.status).toBe(401)
    expect((await t.loginAs('super', 2)).status).toBe(200)
    const r = await compare({ source: { server: 2, path: db(a) }, target: db(b) })
    expect(r.status).toBe(200)
    expect(r.json.differences).toEqual([{ object: 'table app.old', change: 'drop' }])
  })

  it('compares across majors, written for the target', async () => {
    if (!otherUp || otherDb === null) return
    const r = await compare({ source: { server: 3, path: db(otherDb, 'app') }, target: db(b, 'app') })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(r.json.warnings[0]).toMatch(
      new RegExp(`source is PostgreSQL ${OTHER_MAJOR} and the target ${PG.major}`),
    )
    expect(r.json.differences).toContainEqual({ object: 'table app.old', change: 'drop' })
    // each major prints a view's query its own way: a view may be reported as changed, never a table
    const others = r.json.differences.filter((d: Json) => d.object !== 'table app.old')
    expect(others.every((d: Json) => d.object.startsWith('view '))).toBe(true)
    expect(r.json.refused).toEqual([])
  })

  it('refuses what is not a comparison', async () => {
    expect((await compare({ source: { path: db(a, 'app') }, target: db(b) })).status).toBe(400)
    expect((await compare({ source: { path: [] }, target: db(b) })).status).toBe(400)
    expect((await compare({ source: { server: 99, path: db(a) }, target: db(b) })).status).toBe(404)
    expect(
      (await compare({ source: { path: db(a) }, target: db(b), options: { nope: 'true' } })).status,
    ).toBe(400)
    const plain = pgApp()
    try {
      await plain.get('/api/auth/state')
      expect(
        (await plain.post('/api/servers/1/compare', { source: { path: db(a) }, target: db(b) })).status,
      ).toBe(401)
    } finally {
      await plain.close()
    }
  })
})
