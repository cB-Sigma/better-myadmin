import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropCreatedDatabases } from '../../../../tests/pg/support/database.ts'
import { type Json, type PgApp, admin, pgApp, unique } from './support.ts'

/**
 * Foreign data and the read-only kinds through the object routes, and the actions of the
 * replication page, over HTTP: what the forms send, what the previews show, and that a password
 * never comes back.
 */
let db: string
let t: PgApp
let P: string
const PUB = unique('pub')
const texts = (r: { json: Json }): string[] =>
  r.json.statements.map((s: Json) =>
    s.text
      .split('\n')
      .filter((l: string) => !l.startsWith('--'))
      .join('\n'),
  )
const at = (...path: [string, string][]) => [
  { kind: 'database', name: db },
  ...path.map(([kind, name]) => ({ kind, name })),
]

beforeAll(async () => {
  db = await createDatabase('gaps')
  P = `/api/servers/1/databases/${db}`
  for (const st of [
    'CREATE EXTENSION postgres_fdw',
    'CREATE SCHEMA app',
    'CREATE TABLE app.t (a integer PRIMARY KEY, b integer)',
    "CREATE COLLATION app.german (provider = icu, locale = 'de-DE')",
  ])
    await admin(st, undefined, db)
  t = pgApp()
  expect((await t.loginAs('super')).status).toBe(200)
})
afterAll(async () => {
  await t?.close()
  await admin(`DROP PUBLICATION IF EXISTS ${PUB}`, undefined, db).catch(() => {})
  await dropCreatedDatabases()
})

describe('foreign data and read-only kinds over HTTP', () => {
  it('lists the kinds with their forms', async () => {
    const kinds = (await t.get(`${P}/objects/kinds`)).json.kinds as Json[]
    const names = kinds.map((k) => k.kind)
    for (const k of [
      'foreign-data-wrapper',
      'foreign-server',
      'user-mapping',
      'foreign-table',
      'collation',
      'cast',
      'publication',
    ])
      expect(names).toContain(k)
    expect(kinds.find((k) => k.kind === 'collation')?.actions).toEqual(['drop'])
  })

  it('creates a server and a user mapping whose password does not come back', async () => {
    const server = at(['foreign-server', 'far'])
    const made = await t.post(`${P}/objects/changes`, {
      ref: server,
      before: null,
      after: {
        kind: 'foreign-server',
        values: { name: 'far', wrapper: 'postgres_fdw', options: 'host=db.example' },
      },
    })
    expect(made.status).toBe(200)
    const mapping = at(['user-mapping', 'PUBLIC@far'])
    const change = {
      ref: mapping,
      before: null,
      after: {
        kind: 'user-mapping',
        values: { server: 'far', options: 'user=reader\npassword=s3cret-Http' },
      },
    }
    const preview = await t.post(`${P}/objects/changes/preview`, change)
    expect(texts(preview)).toEqual([
      `CREATE USER MAPPING FOR PUBLIC SERVER far OPTIONS ("user" 'reader', password '********');`,
    ])
    const created = await t.post(`${P}/objects/changes`, change)
    expect(created.status).toBe(200)
    const props = await t.post(`${P}/objects/properties`, { ref: mapping })
    const definition = await t.post(`${P}/objects/definition`, { ref: mapping })
    for (const r of [preview, created, props, definition])
      expect(JSON.stringify(r.json)).not.toContain('s3cret')
    expect(props.json.values.options).toBe('user=reader\npassword=********')
    const stored = await admin(
      "SELECT umoptions::text FROM pg_user_mappings WHERE srvname = 'far'",
      undefined,
      db,
    )
    expect(stored[0]?.[0]).toBe('{user=reader,password=s3cret-Http}')
  })

  it('reads, scripts and drops a collation', async () => {
    const list = await t.post(`${P}/objects/list`, { parent: at(['schema', 'app']), kind: 'collation' })
    expect(list.json.objects.map((o: Json) => o.label)).toEqual(['german'])
    const ref = list.json.objects[0].ref.path
    const definition = await t.post(`${P}/objects/definition`, { ref })
    expect(texts(definition)[0]).toMatch(/^CREATE COLLATION app\.german/)
    const props = await t.post(`${P}/objects/properties`, { ref })
    const dropped = await t.post(`${P}/objects/changes`, { ref, before: props.json, after: null })
    expect(texts(dropped)).toEqual(['DROP COLLATION app.german;'])
  })
})

describe('replication actions over HTTP', () => {
  it('describes, previews and runs', async () => {
    const kinds = await t.get(`${P}/replication/actions`)
    expect(kinds.status).toBe(200)
    expect(kinds.json.kinds.map((k: Json) => k.kind)).toEqual(['publication', 'subscription', 'slot'])
    const create = { kind: 'publication', action: 'create', values: { name: PUB, tables: 'app.t' } }
    const preview = await t.post(`${P}/replication/actions/preview`, create)
    expect(preview.json.statements.map((s: Json) => s.text)).toEqual([
      `CREATE PUBLICATION ${PUB} FOR TABLE app.t;`,
    ])
    expect((await admin(`SELECT 1 FROM pg_publication WHERE pubname = '${PUB}'`, undefined, db)).length).toBe(
      0,
    )
    expect((await t.post(`${P}/replication/actions/apply`, create)).status).toBe(200)
    expect((await admin(`SELECT 1 FROM pg_publication WHERE pubname = '${PUB}'`, undefined, db)).length).toBe(
      1,
    )
    const sub = await t.post(`${P}/replication/actions/preview`, {
      kind: 'subscription',
      action: 'create',
      values: { name: 's', connection: 'host=h password=s3cret', publications: PUB },
    })
    expect(JSON.stringify(sub.json)).not.toContain('s3cret')
    const drop = await t.post(`${P}/replication/actions/apply`, {
      kind: 'publication',
      action: 'drop',
      name: PUB,
    })
    expect(drop.json.statements.map((s: Json) => s.text)).toEqual([`DROP PUBLICATION ${PUB};`])
  })

  it('needs the capability and a known action', async () => {
    expect(
      (
        await t.post(`${P}/replication/actions/preview`, {
          kind: 'publication',
          action: 'explode',
          name: 'x',
        })
      ).status,
    ).toBe(400)
    expect((await t.post(`${P}/replication/actions/preview`, { kind: '', action: 'drop' })).status).toBe(400)
    const plain = pgApp()
    try {
      expect((await plain.loginAs('plain')).status).toBe(200)
      const r = await plain.post('/api/servers/1/replication/actions/preview', {
        kind: 'publication',
        action: 'drop',
        name: 'x',
      })
      expect(r.status, JSON.stringify(r.json)).toBe(404)
      expect(r.json.error.code).toBe('UNSUPPORTED')
    } finally {
      await plain.close()
    }
  })
})
