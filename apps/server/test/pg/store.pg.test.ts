import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalMetadataStore } from '@bettermyadmin/metadata'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  KITCHEN_SINK,
  createFromTemplate,
  dropCreatedDatabases,
} from '../../../../tests/pg/support/database.ts'
import { oathTotp } from '../../src/preferences/totp.ts'
import { type Json, type PgApp, admin, pgApp, pgConfig } from './support.ts'

/**
 * The configuration-storage features of a PostgreSQL server, kept in BetterMyAdmin's own store
 * (docs/architecture/22-configuration-store.md): bookmarks, preferences, query history,
 * two-factor authentication, the central list of columns, transformations and tracking. Per
 * person and per server, for a login that may create nothing, and kept over a restart.
 */
const LANG = 'sql:postgresql'

let dir: string
let db: string
let dbPath: string
let app: string
let t: PgApp
let plain: PgApp

const config = (o: Json = {}) => pgConfig({}, { DataDir: dir, ...o })
const run = (a: PgApp, text: string, more: Json = {}, path = `${dbPath}/execute`) =>
  a.post(path, { query: { language: LANG, text }, ...more })
const tabs = (scope: Json): string[] => (scope.tabs as Json[]).map((x) => x.key)

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bma-store-'))
  db = await createFromTemplate(KITCHEN_SINK)
  dbPath = `/api/servers/1/databases/${db}`
  app = `${dbPath}/schemas/app`
  t = pgApp(config())
  expect((await t.loginAs('super')).status).toBe(200)
  plain = pgApp(config())
  expect((await plain.loginAs('plain')).status).toBe(200)
  await admin(
    "CREATE TABLE app.tracked (id integer PRIMARY KEY, status text NOT NULL DEFAULT 'new')",
    undefined,
    db,
  )
  await admin('INSERT INTO app.tracked VALUES (1), (2)', undefined, db)
  // the schema's default privileges let bma_plain read new tables: not this one
  await admin('REVOKE ALL ON app.tracked FROM bma_plain', undefined, db)
})
afterAll(async () => {
  await t?.close()
  await plain?.close()
  await dropCreatedDatabases()
  rmSync(dir, { recursive: true, force: true })
})

describe('bookmarks', () => {
  it('a login without any right to create saves, lists, resolves and deletes its bookmarks', async () => {
    const made = await plain.post('/api/servers/1/bookmarks', {
      db,
      label: 'mine',
      query: 'SELECT * FROM app.customers WHERE id = [VARIABLE1]',
    })
    expect(made.status).toBe(200)
    expect(made.json.success).toBe(true)
    const list = await plain.get(`/api/servers/1/bookmarks?db=${db}`)
    expect(list.json.available).toBe(true)
    const mine = (list.json.bookmarks as Json[]).find((b) => b.label === 'mine') as Json
    expect(mine).toMatchObject({ label: 'mine', user: 'bma_plain' })
    const resolved = await plain.post(`/api/servers/1/bookmarks/${mine.id}/resolve`, {
      variables: { '1': '7' },
    })
    expect(resolved.json.query).toBe('SELECT * FROM app.customers WHERE id = 7')
    // the statement is run by the page, on the neutral route
    const ran = await run(plain, resolved.json.query as string)
    expect(ran.json.statements[0].error).toBeNull()

    // private: another person does not see it, and cannot read it by its number
    const others = await t.get(`/api/servers/1/bookmarks?db=${db}`)
    expect((others.json.bookmarks as Json[]).some((b) => b.label === 'mine')).toBe(false)
    expect((await t.get(`/api/servers/1/bookmarks/${mine.id}`)).status).toBe(404)

    const gone = await plain.post(`/api/servers/1/bookmarks/${mine.id}/delete`, {})
    expect(gone.json.success).toBe(true)
    const after = await plain.get(`/api/servers/1/bookmarks?db=${db}`)
    expect((after.json.bookmarks as Json[]).some((b) => b.label === 'mine')).toBe(false)
  })

  it('a shared bookmark is everyone’s, as in phpMyAdmin: to see and to delete', async () => {
    const made = await t.post('/api/servers/1/bookmarks', {
      db,
      label: 'for all',
      query: 'SELECT 1',
      shared: true,
    })
    expect(made.json.success).toBe(true)
    const seen = await plain.get(`/api/servers/1/bookmarks?db=${db}`)
    const shared = (seen.json.bookmarks as Json[]).find((b) => b.label === 'for all') as Json
    expect(shared).toBeDefined()
    // phpMyAdmin stores a shared bookmark without an owner (BookmarkRepository::get: user = '')
    expect(shared.user).toBe('')
    await plain.post(`/api/servers/1/bookmarks/${shared.id}/delete`, {})
    const after = await t.get(`/api/servers/1/bookmarks?db=${db}`)
    expect((after.json.bookmarks as Json[]).some((b) => b.label === 'for all')).toBe(false)
  })

  it('the MySQL run route is not a route of this server', async () => {
    const r = await t.post('/api/servers/1/bookmarks/1/run', {})
    expect(r.status).toBeGreaterThanOrEqual(400)
  })
})

describe('preferences', () => {
  it('are saved per person, and apply to that person’s next requests', async () => {
    const saved = await plain.post('/api/servers/1/prefs/option', { path: 'MaxRows', value: 50 })
    expect(saved.status).toBe(200)
    expect(saved.json.success).toBe(true)
    const mine = await plain.get('/api/servers/1/prefs')
    expect(mine.json.values.MaxRows).toMatchObject({ value: 50, source: 'user' })
    const theirs = await t.get('/api/servers/1/prefs')
    expect(theirs.json.values.MaxRows.source).not.toBe('user')
    // the settings pages
    const form = await plain.get('/api/servers/1/preferences/forms/features')
    expect(form.status).toBe(200)
    const reset = await plain.post('/api/servers/1/prefs/reset', {})
    expect(reset.status).toBe(200)
    expect((await plain.get('/api/servers/1/prefs')).json.values.MaxRows.source).not.toBe('user')
  })
})

describe('query history', () => {
  it('keeps what a person ran in the console, for that person only', async () => {
    const h = pgApp(config({ QueryHistoryDB: true }))
    expect((await h.loginAs('plain')).status).toBe(200)
    const mark = `SELECT 'history-${process.pid}'`
    expect((await run(h, mark, { history: true })).json.statements[0].error).toBeNull()
    // a page's own statement, and one that failed, are not history
    await run(h, 'SELECT 2')
    await run(h, 'SELECT * FROM app.no_such_table', { history: true })
    const mine = await h.get('/api/servers/1/sql/history')
    expect(mine.json.queryHistoryDB).toBe(true)
    const texts = (mine.json.history as Json[]).map((x) => x.sqlquery)
    expect(texts).toContain(mark)
    expect(texts).not.toContain('SELECT 2')
    expect(texts).not.toContain('SELECT * FROM app.no_such_table')
    expect((mine.json.history as Json[]).find((x) => x.sqlquery === mark)).toMatchObject({ db })
    await h.close()

    // another session of the same person has it; another person does not
    const again = pgApp(config({ QueryHistoryDB: true }))
    await again.loginAs('plain')
    const kept = await again.get('/api/servers/1/sql/history')
    expect((kept.json.history as Json[]).map((x) => x.sqlquery)).toContain(mark)
    await again.close()
    const other = pgApp(config({ QueryHistoryDB: true }))
    await other.loginAs('super')
    const theirs = await other.get('/api/servers/1/sql/history')
    expect(((theirs.json.history || []) as Json[]).map((x) => x.sqlquery)).not.toContain(mark)
    await other.close()
  })

  it('a password in a statement is not written to the history', async () => {
    const h = pgApp(config({ QueryHistoryDB: true }))
    await h.loginAs('super')
    const role = `bmah_hist_${process.pid}`
    try {
      const r = await run(h, `CREATE ROLE ${role} PASSWORD 'top-secret-value'`, { history: true })
      expect(r.json.statements[0].error).toBeNull()
      const mine = await h.get('/api/servers/1/sql/history')
      const all = JSON.stringify(mine.json.history)
      expect(all).toContain(role)
      expect(all).not.toContain('top-secret-value')
    } finally {
      await admin(`DROP ROLE IF EXISTS ${role}`)
      await h.close()
    }
  })
})

describe('two-factor authentication', () => {
  it('is configured by a person and asked at that person’s next login', async () => {
    const a = pgApp(config())
    expect((await a.loginAs('test')).status).toBe(200)
    const st = await a.get('/api/servers/1/preferences/two-factor')
    expect(st.status).toBe(200)
    expect(st.json.enabled).toBe(true)
    const step1 = await a.post('/api/servers/1/preferences/two-factor/configure', { backend: 'application' })
    expect(step1.json.status).toBe('setup')
    const secret = step1.json.form.secret as string
    const code = () => oathTotp(secret, Math.floor(Date.now() / 30000))
    const done = await a.post('/api/servers/1/preferences/two-factor/configure', {
      backend: 'application',
      fields: { '2fa_code': code() },
    })
    expect(done.json.status).toBe('done')
    await a.close()

    const b = pgApp(config())
    const login = await b.loginAs('test')
    expect(login.json.twoFactorRequired).toBe(true)
    const state = await b.get('/api/auth/state')
    expect(state.json.authenticated).toBe(false)
    expect(state.json.twoFactorPending).toBe(true)
    // nothing of the server is reachable before the second factor
    expect((await b.get(`${dbPath}/scope`)).status).toBe(401)
    expect((await b.get('/api/servers/1/bookmarks')).status).toBe(401)
    const bad = await b.post('/api/auth/two-factor', { fields: { '2fa_code': '000000' } })
    expect(bad.json.ok).toBe(false)
    expect((await b.get(`${dbPath}/scope`)).status).toBe(401)
    const good = await b.post('/api/auth/two-factor', { fields: { '2fa_code': code() } })
    expect(good.json.ok).toBe(true)
    expect((await b.get(`${dbPath}/scope`)).status).toBe(200)

    // another person of the same server is not asked
    const c = pgApp(config())
    expect((await c.loginAs('plain')).json.twoFactorRequired).not.toBe(true)
    await c.close()

    // removing it needs the current code
    const rm1 = await b.post('/api/servers/1/preferences/two-factor/remove', {})
    expect(rm1.json.status).toBe('confirm')
    const rm2 = await b.post('/api/servers/1/preferences/two-factor/remove', {
      fields: { '2fa_code': code() },
    })
    expect(rm2.json.status).toBe('done')
    await b.close()
    const d = pgApp(config())
    expect((await d.loginAs('test')).json.twoFactorRequired).not.toBe(true)
    await d.close()
  })

  it('cannot be configured without a store that outlives the session', async () => {
    const a = pgApp(pgConfig())
    await a.loginAs('test')
    const st = await a.get('/api/servers/1/preferences/two-factor')
    expect(st.json.enabled).toBe(false)
    await a.close()
  })
})

describe('central columns', () => {
  const list = (a: PgApp, more = '') => a.get(`${dbPath}/central-columns${more}`)

  it('the database and its tables have the tabs', async () => {
    expect(tabs((await t.get(`${dbPath}/scope`)).json)).toEqual(
      expect.arrayContaining(['central_columns', 'tracking']),
    )
    expect(tabs((await t.get(`${app}/tables/customers/scope`)).json)).toContain('tracking')
    expect(tabs((await t.get(`${app}/scope`)).json)).not.toContain('central_columns')
  })

  it('columns are added by hand and from a table, edited, filtered and deleted', async () => {
    const made = await plain.post(`${dbPath}/central-columns`, {
      column: { name: 'created_at', type: 'timestamp with time zone', default: 'now()' },
    })
    expect(made.status).toBe(200)
    expect(made.json).toMatchObject({ ok: true, changed: ['created_at'] })
    const twice = await plain.post(`${dbPath}/central-columns`, {
      column: { name: 'created_at', type: 'date' },
    })
    expect(twice.status).toBe(200)
    expect(twice.json.ok).toBe(false)
    expect(twice.json.message).toBe('Could not add created_at as they already exist in central list!')

    const from = await t.post(`${app}/tables/customers/central-columns`, {
      action: 'add',
      columns: ['id', 'email', 'no_such_column'],
    })
    expect(from.json.changed.sort()).toEqual(['email', 'id'])
    const all = await list(t)
    expect(all.json.available).toBe(true)
    expect(all.json.total).toBe(3)
    const email = (all.json.columns as Json[]).find((x) => x.name === 'email') as Json
    expect(email.type).not.toBe('')
    const id = (all.json.columns as Json[]).find((x) => x.name === 'id') as Json
    expect(id.nullable).toBe(false)

    expect((await list(t, '?filter=mail')).json.columns.map((x: Json) => x.name)).toEqual(['email'])
    expect((await list(t, '?limit=2&pos=2')).json.columns).toHaveLength(1)

    const renamed = await t.post(`${dbPath}/central-columns/update`, {
      original: 'email',
      column: { name: 'mail', type: 'text', nullable: true },
    })
    expect(renamed.json.ok).toBe(true)
    const taken = await t.post(`${dbPath}/central-columns/update`, {
      original: 'mail',
      column: { name: 'id', type: 'text' },
    })
    expect(taken.json).toMatchObject({ ok: false, skipped: ['id'] })
    expect(
      (
        await t.post(`${dbPath}/central-columns/update`, {
          original: 'nope',
          column: { name: 'x', type: 'text' },
        })
      ).status,
    ).toBe(404)

    const off = await t.post(`${app}/tables/customers/central-columns`, { action: 'remove', columns: ['id'] })
    expect(off.json).toMatchObject({ ok: true, changed: ['id'] })
    const del = await t.post(`${dbPath}/central-columns/delete`, { names: ['mail', 'created_at', 'ghost'] })
    expect(del.json.changed.sort()).toEqual(['created_at', 'mail'])
    expect(del.json.skipped).toEqual(['ghost'])
    expect((await list(t)).json.total).toBe(0)
  })

  it('the list is the database’s: not another database’s, and not for a login that cannot connect', async () => {
    await t.post(`${dbPath}/central-columns`, { column: { name: 'only_here', type: 'integer' } })
    const other = await t.get('/api/servers/1/databases/postgres/central-columns')
    expect((other.json.columns as Json[]).some((x) => x.name === 'only_here')).toBe(false)
    await admin(`REVOKE CONNECT ON DATABASE "${db}" FROM PUBLIC`)
    try {
      const locked = pgApp(config())
      await locked.loginAs('plain')
      const r = await locked.get(`${dbPath}/central-columns`)
      expect(r.status).toBeGreaterThanOrEqual(400)
      expect(JSON.stringify(r.json)).not.toContain('only_here')
      await locked.close()
    } finally {
      await admin(`GRANT CONNECT ON DATABASE "${db}" TO PUBLIC`)
      await t.post(`${dbPath}/central-columns/delete`, { names: ['only_here'] })
    }
  })
})

describe('transformations', () => {
  const path = () => `${app}/tables/customers/transformations`

  it('lists what can be chosen, without the plugins that need the server or MySQL', async () => {
    const r = await t.get(path())
    expect(r.status).toBe(200)
    expect(r.json.available).toBe(true)
    const display = (r.json.display as Json[]).map((p) => p.file)
    const input = (r.json.input as Json[]).map((p) => p.file)
    expect(display).toContain('Output/Text_Plain_Json')
    expect(display).toContain('Text_Plain_Link')
    expect(display).not.toContain('Output/Text_Plain_External')
    expect(input).toContain('Input/Text_Plain_RegexValidation')
    expect(input).not.toContain('Input/Image_JPEG_Upload')
    expect(input).not.toContain('Input/Text_Plain_Iptobinary')
    expect((r.json.fields as Json[]).map((f) => f.name)).toContain('email')
  })

  it('stores a column’s, refuses an unknown column and a plugin that is not offered', async () => {
    const saved = await t.post(path(), {
      column: 'email',
      mimetype: 'Text/Plain',
      transformation: 'Text_Plain_Link',
      transformationOptions: "'mailto:'",
    })
    expect(saved.status).toBe(200)
    const got = await plain.get(path())
    expect(got.json.columns.email).toMatchObject({
      mimetype: 'text_plain',
      transformation: 'Text_Plain_Link',
      options: ['mailto:'],
    })
    expect((await t.post(path(), { column: 'nope', transformation: 'Text_Plain_Link' })).status).toBe(404)
    // set by those who may alter the table; read by those who see it
    expect(got.json.editable).toBe(false)
    expect(
      (await plain.post(path(), { column: 'email', transformation: 'Output/Text_Plain_Json' })).status,
    ).toBe(403)
    expect((await t.get(path())).json.editable).toBe(true)
    expect(
      (await t.post(path(), { column: 'email', transformation: 'Output/Text_Plain_External' })).status,
    ).toBe(400)
    // everything empty takes it away
    await t.post(path(), { column: 'email' })
    expect((await t.get(path())).json.columns.email).toBeUndefined()
  })

  it('an input transformation is applied to what is saved, and refuses what does not validate', async () => {
    const table = `${app}/tables/unique_only`
    await t.post(`${table}/transformations`, {
      column: 'code',
      inputTransformation: 'Input/Text_Plain_RegexValidation',
      inputTransformationOptions: "'/^[A-Z]{3}$/'",
    })
    await t.post(`${table}/transformations`, {
      column: 'label',
      inputTransformation: 'Input/Text_Plain_Iptolong',
    })
    const bad = await t.post(`${table}/changes`, {
      changes: [{ op: 'insert', values: [{ field: ['code'], value: 'nope' }] }],
    })
    expect(bad.status).toBe(400)
    expect(JSON.stringify(bad.json)).toContain(
      'Row: 1, Column: code, Error: Validation failed for the input string nope.',
    )
    const good = await t.post(`${table}/changes`, {
      changes: [
        {
          op: 'insert',
          values: [
            { field: ['code'], value: 'ABC' },
            { field: ['label'], value: '127.0.0.1' },
          ],
        },
      ],
    })
    expect(good.status).toBe(200)
    expect(good.json.ok).toBe(true)
    expect(await admin("SELECT label FROM app.unique_only WHERE code = 'ABC'", undefined, db)).toEqual([
      ['2130706433'],
    ])
    await t.post(`${table}/transformations`, { column: 'code' })
    await t.post(`${table}/transformations`, { column: 'label' })
  })
})

describe('tracking', () => {
  const table = () => `${app}/tables/tracked`
  const report = (a: PgApp, version: number, more: Json = {}) =>
    a.post(`${table()}/tracking/report`, { version, ...more })

  it('nothing is tracked, and nothing recorded, before a version exists', async () => {
    const r = await t.get(`${table()}/tracking`)
    expect(r.json).toMatchObject({ available: true, tracked: false, versions: [], console: true })
    await run(t, 'UPDATE app.tracked SET status = status WHERE false')
    expect((await t.get(`${dbPath}/tracking`)).json.tables).toEqual([])
  })

  it('a version keeps the table as it was and records what the console, the grid and the forms run', async () => {
    const made = await t.post(`${table()}/tracking/versions`, {})
    expect(made.status).toBe(200)
    expect(made.json.message).toBe('Version 1 was created, tracking for app.tracked is active.')
    const page = await t.get(`${table()}/tracking`)
    expect(page.json.tracked).toBe(true)
    expect(page.json.versions[0]).toMatchObject({
      version: 1,
      createdBy: 'postgres',
      structure: true,
      data: true,
      active: true,
    })

    // the console: data, structure, an index of the table, a statement on another table
    const script = [
      'UPDATE app.tracked SET status = status WHERE false',
      'ALTER TABLE app.tracked ADD COLUMN tracked_extra integer',
      'CREATE INDEX tracked_extra_idx ON app.tracked (tracked_extra)',
      'DROP INDEX app.tracked_extra_idx',
      'UPDATE app.customers SET notes = notes WHERE false',
      'SELECT count(*) FROM app.tracked',
    ].join(';\n')
    const ran = await run(t, script)
    expect((ran.json.statements as Json[]).map((s) => s.error)).toEqual([null, null, null, null, null, null])
    // a statement that failed is not recorded
    await run(t, 'ALTER TABLE app.tracked ADD COLUMN tracked_extra integer')
    // the search path names it too
    await run(t, 'SET search_path = app; DELETE FROM tracked WHERE false')

    // the grid
    const rows = await t.post(`${table()}/browse`, { limit: 1 })
    const first = rows.json.records[0] as Json
    const edit = await t.post(`${table()}/changes`, {
      changes: [{ op: 'update', id: first.id, set: [{ field: ['tracked_extra'], value: '5' }] }],
    })
    expect(edit.json.ok).toBe(true)

    const r = await report(t, 1)
    expect(r.status).toBe(200)
    const entries = r.json.entries as Json[]
    expect(entries.map((e) => [e.kind, e.operation])).toEqual([
      ['data', 'UPDATE'],
      ['structure', 'ALTER TABLE'],
      ['structure', 'CREATE INDEX'],
      ['structure', 'DROP INDEX'],
      ['data', 'DELETE'],
      ['data', 'UPDATE'],
    ])
    expect(entries[0]).toMatchObject({
      username: 'postgres',
      statement: 'UPDATE app.tracked SET status = status WHERE false',
    })
    expect(entries[5]?.params).toContain('5')
    expect(r.json.snapshot.columns.map((x: Json) => x.name)).toContain('status')
    expect(r.json.snapshot.columns.map((x: Json) => x.name)).not.toContain('tracked_extra')
    expect(r.json.definition).toContain('CREATE TABLE')

    // filters
    expect((await report(t, 1, { kind: 'structure' })).json.entries).toHaveLength(3)
    expect((await report(t, 1, { users: 'nobody' })).json.entries).toHaveLength(0)
    expect((await report(t, 1, { users: 'postgres, x' })).json.entries).toHaveLength(6)
    expect((await report(t, 1, { from: '2999-01-01T00:00:00.000Z' })).json.entries).toHaveLength(0)

    // one line of the log goes
    const del = await t.post(`${table()}/tracking/entries/delete`, { version: 1, id: entries[4]?.id })
    expect(del.status).toBe(200)
    expect((await report(t, 1)).json.entries).toHaveLength(5)
  })

  it('a stopped version records nothing; a new version starts its own log', async () => {
    const off = await t.post(`${table()}/tracking/toggle`, { version: 1, active: false })
    expect(off.json.message).toBe('Tracking for app.tracked was deactivated at version 1.')
    await run(t, 'UPDATE app.tracked SET status = status WHERE false')
    expect((await report(t, 1)).json.entries).toHaveLength(5)
    const on = await t.post(`${table()}/tracking/toggle`, { version: 1, active: true })
    expect(on.json.message).toBe('Tracking for app.tracked was activated at version 1.')

    const v2 = await t.post(`${table()}/tracking/versions`, { structure: true, data: false })
    expect(v2.json.message).toContain('Version 2 was created')
    await run(t, 'UPDATE app.tracked SET status = status WHERE false')
    await run(t, 'ALTER TABLE app.tracked DROP COLUMN tracked_extra')
    const r2 = await report(t, 2)
    expect((r2.json.entries as Json[]).map((e) => e.operation)).toEqual(['ALTER TABLE'])
    expect(r2.json.snapshot.columns.map((x: Json) => x.name)).toContain('tracked_extra')
    expect((await report(t, 1)).json.entries).toHaveLength(5)

    const tracked = await t.get(`${dbPath}/tracking`)
    expect(tracked.json.tables).toHaveLength(1)
    expect(tracked.json.tables[0]).toMatchObject({ names: ['app', 'tracked'], version: 2, active: true })
  })

  it('the log is for those who may read the table', async () => {
    // bma_plain has USAGE on the schema and nothing on app.tracked
    const page = await plain.get(`${table()}/tracking`)
    expect(page.status).toBe(403)
    expect((await report(plain, 1)).status).toBe(403)
    expect((await plain.post(`${table()}/tracking/versions`, {})).status).toBe(403)
    expect((await plain.post(`${table()}/tracking/toggle`, { version: 2, active: false })).status).toBe(403)
    expect((await plain.post(`${table()}/tracking/versions/delete`, { version: 1 })).status).toBe(403)
    expect(tabs((await plain.get(`${table()}/scope`)).json)).not.toContain('tracking')
    // a table it may read
    expect((await plain.get(`${app}/tables/customers/tracking`)).status).toBe(200)
  })

  it('versions are deleted with their log', async () => {
    expect((await t.post(`${table()}/tracking/versions/delete`, { version: 7 })).status).toBe(404)
    const del = await t.post(`${table()}/tracking/versions/delete`, { version: 1 })
    expect(del.json.message).toBe('Version 1 of app.tracked was deleted.')
    expect((await report(t, 1)).status).toBe(404)
    await t.post(`${table()}/tracking/versions/delete`, { version: 2 })
    expect((await t.get(`${table()}/tracking`)).json).toMatchObject({ tracked: false, versions: [] })
  })

  it('a change of the object forms is recorded, and the log of a dropped table stays', async () => {
    await run(t, 'CREATE TABLE app.tracked_form (id integer PRIMARY KEY, v text)')
    const form = `${app}/tables/tracked_form`
    await t.post(`${form}/tracking/versions`, {})
    const ref = [
      { kind: 'database', name: db },
      { kind: 'schema', name: 'app' },
      { kind: 'table', name: 'tracked_form' },
    ]
    const props = await t.post(`${dbPath}/objects/properties`, { ref })
    expect(props.status, JSON.stringify(props.json)).toBe(200)
    const changed = await t.post(`${dbPath}/objects/changes`, {
      ref,
      before: props.json,
      after: { kind: props.json.kind, values: { ...props.json.values, comment: 'noted on the form' } },
    })
    expect(changed.status, JSON.stringify(changed.json)).toBe(200)
    const log = await t.post(`${form}/tracking/report`, { version: 1 })
    expect((log.json.entries as Json[]).map((e) => [e.kind, e.operation, e.statement])).toEqual([
      [
        'structure',
        'COMMENT',
        expect.stringMatching(/^COMMENT ON TABLE app\.tracked_form IS 'noted on the form';?$/),
      ],
    ])
    await run(t, 'DROP TABLE app.tracked_form')
    const r = await t.get(`${dbPath}/tracking`)
    // the table is gone; what was recorded about it is still listed for the database
    expect((r.json.tables as Json[]).map((x) => x.names.join('.'))).toContain('app.tracked_form')
  })
})

describe('the store', () => {
  it('is kept in the data directory, per server and per person, over a restart', async () => {
    await t.post(`${dbPath}/central-columns`, { column: { name: 'kept', type: 'integer' } })
    await plain.post('/api/servers/1/bookmarks', { db, label: 'kept', query: 'SELECT 1' })
    // what another process finds in the file
    const file = new LocalMetadataStore(join(dir, 'local-metadata.sqlite'))
    try {
      expect(
        file
          .shared(1)
          .centralColumns(db, { pos: 0, limit: 10, filter: '' })
          .columns.map((x) => x.name),
      ).toEqual(['kept'])
      // another server of the configuration has a list of its own
      expect(file.shared(2).centralColumns(db, { pos: 0, limit: 10, filter: '' }).total).toBe(0)
    } finally {
      file.close()
    }
    // nothing was created in the database server
    const made = await admin(
      "SELECT count(*)::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname ILIKE '%phpmyadmin%' OR c.relname ILIKE 'pma\\_\\_%'",
      undefined,
      db,
    )
    expect(made).toEqual([['0']])
    await t.post(`${dbPath}/central-columns/delete`, { names: ['kept'] })
  })

  it('without a data directory the pages say so and nothing fails', async () => {
    const a = pgApp(pgConfig())
    await a.loginAs('super')
    expect((await a.get(`${dbPath}/central-columns`)).json).toMatchObject({ available: false, columns: [] })
    expect((await a.get(`${app}/tables/orders/tracking`)).json).toMatchObject({ available: false })
    expect((await a.get(`${app}/tables/orders/transformations`)).json.available).toBe(false)
    expect((await a.get(`${dbPath}/tracking`)).json).toEqual({ available: false, tables: [] })
    expect(
      (await a.post(`${dbPath}/central-columns`, { column: { name: 'x', type: 'integer' } })).status,
    ).toBe(404)
    expect((await a.post(`${app}/tables/orders/tracking/versions`, {})).status).toBe(404)
    expect(tabs((await a.get(`${dbPath}/scope`)).json)).not.toContain('central_columns')
    // bookmarks then live in the session, as on a MySQL server without a configuration storage
    expect((await a.get('/api/servers/1/bookmarks')).status).toBe(200)
    // the console still runs
    expect((await run(a, 'SELECT 1', { history: true })).json.statements[0].error).toBeNull()
    await a.close()
  })
})
