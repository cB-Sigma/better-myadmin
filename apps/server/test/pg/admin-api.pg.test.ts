import { FEATURE_KEYS } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  KITCHEN_SINK,
  createDatabase,
  createFromTemplate,
  dropCreatedDatabases,
  dropDatabase,
} from '../../../../tests/pg/support/database.ts'
import { type Json, type PgApp, admin, pgApp, q, unique, until } from './support.ts'

/**
 * The administration routes of the engine-neutral API on a PostgreSQL server, over HTTP: roles and
 * privileges, activity, settings, status, maintenance, query plans, replication, and the object
 * kinds with a form (databases, schemas, extensions, sequences). Each as a superuser and as a role
 * without attributes: what the role may not do is a refusal, never a broken page.
 */
const LANG = 'sql:postgresql'
const S = '/api/servers/1'

let db: string
let t: PgApp
let plain: PgApp
let dbPath: string
const roles: string[] = []
const databases: string[] = []

const dbRef = (name = db) => [{ kind: 'database', name }]
const inDb = (...more: [string, string][]) => [...dbRef(), ...more.map(([kind, name]) => ({ kind, name }))]
const errorOf = (r: { json: Json }) => r.json.error as Json
const texts = (r: { json: Json }) => (r.json.statements as Json[]).map((s) => s.text as string)
const role = (label: string) => {
  const name = unique(label)
  roles.push(name)
  return name
}
const sql = (text: string, values?: Array<string | null>, database = db) => admin(text, values, database)
const run = (app: PgApp, text: string, more: Json = {}, path = `${dbPath}/execute`) =>
  app.post(path, { query: { language: LANG, text }, ...more })
/** A login of the application as any role. */
async function loginWith(user: string, password: string): Promise<{ app: PgApp; status: number }> {
  const app = pgApp()
  await app.get('/api/auth/state')
  const r = await app.post('/api/auth/login', { server: 1, username: user, password })
  return { app, status: r.status }
}

beforeAll(async () => {
  db = await createFromTemplate(KITCHEN_SINK)
  dbPath = `${S}/databases/${db}`
  t = pgApp()
  expect((await t.loginAs('super')).status).toBe(200)
  plain = pgApp()
  expect((await plain.loginAs('plain')).status).toBe(200)
})
afterAll(async () => {
  await t?.close()
  await plain?.close()
  for (const name of databases) await dropDatabase(name).catch(() => {})
  await dropCreatedDatabases()
  for (const name of roles) {
    await admin(`DROP ROLE IF EXISTS "${name.replace(/"/g, '""')}"`).catch(() => {})
  }
})

describe('capabilities, ports and routes', () => {
  // one route per capability: there with it, UNSUPPORTED without
  const probes: Array<[capability: string, method: string, path: () => string, body?: Json]> = [
    ['accounts', 'GET', () => `${S}/accounts`],
    ['activity', 'GET', () => `${S}/activity`],
    ['settings', 'GET', () => `${S}/settings`],
    ['settings.write', 'POST', () => `${S}/settings/reload`, {}],
    ['status', 'GET', () => `${S}/status`],
    ['status.statements', 'GET', () => `${S}/status/statements`],
    ['maintenance', 'GET', () => `${dbPath}/maintenance`],
    ['query.explain', 'GET', () => `${dbPath}/explain/options`],
    ['replication', 'GET', () => `${S}/replication`],
    ['export.nativeDump', 'POST', () => `${dbPath}/export`, { kind: 'dump' }],
  ]

  it('every port of the engine is declared, and a capability opens exactly its routes', async () => {
    for (const app of [t, plain]) {
      // the capabilities of the database, where every probe can be answered
      const scope = await app.get(S)
      expect(scope.status).toBe(200)
      const ports = scope.json.neutral.ports as string[]
      expect(ports).toEqual(FEATURE_KEYS.filter((k) => ports.includes(k)))
      expect(ports).toEqual(
        expect.arrayContaining(['ddl', 'definitions', 'accounts', 'activity', 'settings', 'nativeDump']),
      )
      const caps = new Set(scope.json.caps as string[])
      for (const [capability, method, path, body] of probes) {
        const r = await app.req(method, path(), body)
        if (caps.has(capability)) {
          expect(r.status, `${capability} ${path()}`).toBe(200)
        } else {
          expect(r.status, `${capability} ${path()}`).toBe(404)
          expect(errorOf(r)).toMatchObject({ code: 'UNSUPPORTED', capability })
        }
      }
    }
    const superCaps = new Set((await t.get(S)).json.caps as string[])
    const plainCaps = new Set((await plain.get(S)).json.caps as string[])
    for (const key of ['settings.write', 'replication']) {
      expect(superCaps.has(key)).toBe(true)
      expect(plainCaps.has(key)).toBe(false)
    }
    expect(plainCaps.has('structure.definitions')).toBe(true)
  })
})

describe('roles and privileges', () => {
  it('lists the roles and reads one', async () => {
    const list = await t.get(`${S}/accounts`)
    expect(list.status).toBe(200)
    expect(list.json.current).toBe('postgres')
    expect(list.json.changeKinds).toEqual(expect.arrayContaining(['create-role', 'alter-role', 'privilege']))
    const names = (list.json.accounts as Json[]).map((a) => a.name)
    expect(names).toEqual(expect.arrayContaining(['postgres', 'bma_plain', 'pg_monitor']))
    const one = await t.get(`${S}/accounts/one${q({ name: 'bma_plain' })}`)
    expect(one.json.account).toMatchObject({ name: 'bma_plain', canLogin: true })
    expect((await t.get(`${S}/accounts/one${q({ name: 'bma_no_such_role' })}`)).json.account).toBeNull()
    expect((await plain.get(`${S}/accounts`)).json.current).toBe('bma_plain')
  })

  it('runs the life of a role as a superuser: preview, create, alter, grant, drop', async () => {
    const name = role('life')
    // not ASCII, and SASLprep changes it: the soft hyphen goes
    const password = 'pä­ss wörd'
    const create = { kind: 'create-role', role: { name, login: true, password, comment: 'made by a test' } }
    const preview = await t.post(`${S}/accounts/changes/preview`, { change: create })
    expect(preview.status).toBe(200)
    expect(texts(preview)[0]).toMatch(new RegExp(`^CREATE ROLE "${name}" WITH LOGIN PASSWORD '`))
    expect(JSON.stringify(preview.json)).not.toContain(password)
    expect(JSON.stringify(preview.json)).not.toContain('SCRAM-SHA-256$')
    expect(await sql('SELECT 1 FROM pg_roles WHERE rolname = $1', [name])).toEqual([])

    const applied = await t.post(`${S}/accounts/changes`, { change: create })
    expect(applied.status, JSON.stringify(applied.json)).toBe(200)
    expect(texts(applied)).toEqual(texts(preview))
    // neither the password nor its verifier is in what the request reports as executed
    expect(JSON.stringify(applied.json)).not.toContain(password)
    expect(JSON.stringify(applied.json)).not.toContain('SCRAM-SHA-256$')
    expect((await sql('SELECT rolpassword FROM pg_authid WHERE rolname = $1', [name]))[0]?.[0]).toMatch(
      /^SCRAM-SHA-256\$4096:/,
    )
    // the role signs in with the password as typed, and with what SASLprep makes of it
    for (const typed of [password, 'päss wörd']) {
      const login = await loginWith(name, typed)
      expect(login.status).toBe(200)
      await login.app.close()
    }
    const wrong = await loginWith(name, 'pass word')
    expect(wrong.status).not.toBe(200)
    await wrong.app.close()

    const altered = await t.post(`${S}/accounts/changes`, {
      change: { kind: 'alter-role', name, change: { createDb: true, connectionLimit: 2 } },
    })
    expect(texts(altered)).toEqual([`ALTER ROLE "${name}" WITH CREATEDB CONNECTION LIMIT 2`])
    const granted = await t.post(`${S}/accounts/changes`, {
      change: {
        kind: 'privilege',
        action: 'grant',
        target: { kind: 'database', name: db },
        privileges: ['CONNECT', 'TEMPORARY'],
        grantees: [name],
      },
    })
    expect(granted.status, JSON.stringify(granted.json)).toBe(200)
    const report = await t.post(`${S}/privileges`, { target: { kind: 'database', name: db } })
    expect(report.status).toBe(200)
    expect(report.json.available).toEqual(expect.arrayContaining(['CONNECT', 'CREATE', 'TEMPORARY']))
    expect(JSON.stringify(report.json.entries)).toContain(name)
    const grants = await t.get(`${dbPath}/accounts/grants${q({ account: name })}`)
    expect(grants.status).toBe(200)
    expect(JSON.stringify(grants.json.rows)).toContain(db)

    const dropped = await t.post(`${S}/accounts/changes`, { change: { kind: 'drop-roles', names: [name] } })
    expect(dropped.status).toBe(409)
    await t.post(`${S}/accounts/changes`, {
      change: {
        kind: 'privilege',
        action: 'revoke',
        target: { kind: 'database', name: db },
        privileges: 'ALL',
        grantees: [name],
      },
    })
    expect(
      (await t.post(`${S}/accounts/changes`, { change: { kind: 'drop-roles', names: [name] } })).status,
    ).toBe(200)
    expect(await sql('SELECT 1 FROM pg_roles WHERE rolname = $1', [name])).toEqual([])
  })

  it('refuses a plain role what it may not do, and a change it cannot read', async () => {
    const name = role('denied')
    const create = { kind: 'create-role', role: { name, login: false } }
    // a preview runs nothing, so it is given
    expect((await plain.post(`${S}/accounts/changes/preview`, { change: create })).status).toBe(200)
    const denied = await plain.post(`${S}/accounts/changes`, { change: create })
    expect(denied.status).toBe(403)
    expect(errorOf(denied)).toMatchObject({ code: 'ENGINE_ERROR', kind: 'permission', sqlstate: '42501' })
    expect(await sql('SELECT 1 FROM pg_roles WHERE rolname = $1', [name])).toEqual([])

    for (const change of [
      { kind: 'make-coffee' },
      { kind: 'drop-roles', names: 'postgres' },
      { kind: 'create-role', role: { name, superuser: 'yes' } },
      { kind: 'create-role', role: { name }, extra: 1 },
    ]) {
      const r = await t.post(`${S}/accounts/changes`, { change })
      expect(r.status, JSON.stringify(change)).toBe(400)
      expect(errorOf(r).message).toMatch(/not valid/)
    }
    expect((await t.post(`${S}/accounts/changes`, { change: { name: 'x' } })).status).toBe(400)
    expect((await t.post(`${S}/privileges`, { target: { kind: 'galaxy', name: 'x' } })).status).toBe(400)
  })

  it('lets a role change its own password, and only sends a verifier', async () => {
    const name = role('own')
    await t.post(`${S}/accounts/changes`, {
      change: { kind: 'create-role', role: { name, login: true, password: 'first-one' } },
    })
    const me = await loginWith(name, 'first-one')
    expect(me.status).toBe(200)
    const next = 'zweite ｐass'
    const changed = await me.app.post(`${S}/accounts/own-password`, { password: next })
    expect(changed.status, JSON.stringify(changed.json)).toBe(200)
    await me.app.close()
    const again = await loginWith(name, next)
    expect(again.status).toBe(200)
    await again.app.close()
    const old = await loginWith(name, 'first-one')
    expect(old.status).not.toBe(200)
    await old.app.close()
    expect((await t.post(`${S}/accounts/own-password`, { password: '' })).status).toBe(400)
  })

  it('reads default privileges', async () => {
    const r = await t.get(`${dbPath}/accounts/default-privileges`)
    expect(r.status).toBe(200)
    expect(Array.isArray(r.json.entries)).toBe(true)
  })
})

describe('activity', () => {
  const backends = (app: PgApp) =>
    app.get(`${S}/activity`).then((r) => {
      const cols = (r.json.columns as Json[]).map((c) => c.name as string)
      return (r.json.rows as string[][]).map((row) => Object.fromEntries(cols.map((c, i) => [c, row[i]])))
    })

  it('lists the backends and the locks', async () => {
    const r = await t.get(`${S}/activity`)
    expect(r.status).toBe(200)
    expect(r.json.can).toEqual({ cancel: true, terminate: true, locks: true })
    expect((r.json.columns as Json[])[r.json.idColumn as number]?.name).toBe('pid')
    expect((await t.get(`${S}/activity/locks`)).status).toBe(200)
    expect((await plain.get(`${S}/activity`)).status).toBe(200)
  })

  it('cancels a statement of the role itself, and terminates its backend', async () => {
    const tab = 'activity_tab'
    const marker = unique('sleep')
    const running = run(plain, `SELECT pg_sleep(30), '${marker}'`, { tab })
    let pid = ''
    expect(
      await until(async () => {
        const mine = (await backends(plain)).find(
          (b) => String(b.query ?? '').includes(marker) && b.state === 'active',
        )
        pid = mine?.pid ?? ''
        return pid !== ''
      }),
    ).toBe(true)
    expect((await plain.post(`${S}/activity/cancel`, { id: pid })).status).toBe(200)
    const done = await running
    expect(done.json.statements[0].error).toMatchObject({ kind: 'cancelled', sqlState: '57014' })
    // the tab's backend is still there, and it is the role's own: it may end it
    expect((await plain.post(`${S}/activity/terminate`, { id: pid })).status).toBe(200)
    expect(
      await until(
        async () => (await sql('SELECT 1 FROM pg_stat_activity WHERE pid = $1::int', [pid])).length === 0,
      ),
    ).toBe(true)
  })

  it('refuses a plain role the backend of another, and an id that is none', async () => {
    const tab = 'activity_super'
    const marker = unique('other')
    const running = run(t, `SELECT pg_sleep(30), '${marker}'`, { tab })
    let pid = ''
    await until(async () => {
      const rows = await sql(
        `SELECT pid::text FROM pg_stat_activity WHERE query LIKE $1 AND state = 'active'`,
        [`%${marker}%`],
      )
      pid = rows[0]?.[0] ?? ''
      return pid !== ''
    })
    for (const action of ['cancel', 'terminate']) {
      const r = await plain.post(`${S}/activity/${action}`, { id: pid })
      expect(r.status, action).toBe(403)
      expect(errorOf(r)).toMatchObject({ kind: 'permission' })
    }
    expect((await sql('SELECT 1 FROM pg_stat_activity WHERE pid = $1::int', [pid])).length).toBe(1)
    expect((await t.post(`${S}/activity/cancel`, { id: pid })).status).toBe(200)
    await running
    await t.post(`${S}/execute/close`, { tab })
    expect((await t.post(`${S}/activity/cancel`, { id: '2147483600' })).status).toBe(404)
    expect((await t.post(`${S}/activity/cancel`, { id: '1; DROP TABLE x' })).status).toBe(400)
  })
})

describe('settings', () => {
  // a parameter that only matters with log_statement_sample_rate, which the test servers leave alone
  const NAME = 'log_min_duration_sample'
  const current = () => sql('SELECT setting FROM pg_settings WHERE name = $1', [NAME]).then((r) => r[0]?.[0])
  const waitFor = (value: string) => until(async () => (await current()) === value)

  it('lists the settings with what can be written', async () => {
    const r = await t.get(`${S}/settings`)
    expect(r.status).toBe(200)
    expect(r.json.scopes).toEqual(['system', 'stored'])
    expect(r.json.canReload).toBe(true)
    const row = (r.json.settings as Json[]).find((s) => s.name === 'work_mem') as Json
    expect(row).toMatchObject({ name: 'work_mem', editable: true })
    const forPlain = await plain.get(`${S}/settings`)
    expect(forPlain.json.scopes).toEqual(['stored'])
    expect(forPlain.json.canReload).toBe(false)
  })

  it('previews, sets and resets a setting of the server', async () => {
    const before = await current()
    try {
      const preview = await t.post(`${S}/settings/preview`, { name: NAME, value: '12345' })
      expect(texts(preview)).toEqual([
        `ALTER SYSTEM SET "${NAME}" TO '12345'`,
        'SELECT pg_catalog.pg_reload_conf()',
      ])
      expect(await current()).toBe(before)
      const applied = await t.post(`${S}/settings/apply`, { name: NAME, value: '12345' })
      expect(applied.status, JSON.stringify(applied.json)).toBe(200)
      expect(texts(applied)).toEqual(texts(preview))
      expect(await waitFor('12345')).toBe(true)
      const reset = await t.post(`${S}/settings/apply`, { name: NAME, value: null })
      expect(texts(reset)[0]).toBe(`ALTER SYSTEM RESET "${NAME}"`)
      expect(await waitFor(before as string)).toBe(true)
    } finally {
      await admin(`ALTER SYSTEM RESET ${NAME}`)
      await admin('SELECT pg_reload_conf()')
    }
    expect((await t.post(`${S}/settings/reload`)).status).toBe(200)
    const unknown = await t.post(`${S}/settings/apply`, { name: 'no_such_setting', value: '1' })
    expect(unknown.status).toBe(404)
  })

  it('refuses a plain role the configuration of the server', async () => {
    for (const path of ['settings/preview', 'settings/apply']) {
      const r = await plain.post(`${S}/${path}`, { name: NAME, value: '1' })
      expect(r.status).toBe(404)
      expect(errorOf(r)).toMatchObject({ code: 'UNSUPPORTED', capability: 'settings.write' })
    }
    // a session's own settings are a console's: this API has no such scope
    expect(
      (await t.post(`${S}/settings/apply`, { name: NAME, value: '1', scope: { level: 'session' } })).status,
    ).toBe(400)
  })

  it('stores a value for a database, lists it and takes it away', async () => {
    const scope = { level: 'stored', database: db, account: null }
    const preview = await t.post(`${S}/settings/preview`, { name: 'statement_timeout', value: '5s', scope })
    expect(texts(preview)).toEqual([`ALTER DATABASE "${db}" SET "statement_timeout" TO '5s'`])
    expect(
      (await t.post(`${S}/settings/apply`, { name: 'statement_timeout', value: '5s', scope })).status,
    ).toBe(200)
    const stored = await t.get(`${S}/settings/stored`)
    expect((stored.json.stored as Json[]).filter((s) => s.database === db)).toEqual([
      { database: db, account: null, name: 'statement_timeout', value: '5s' },
    ])
    const denied = await plain.post(`${S}/settings/apply`, { name: 'statement_timeout', value: '9s', scope })
    expect(denied.status).toBe(403)
    expect(
      (await t.post(`${S}/settings/apply`, { name: 'statement_timeout', value: null, scope })).status,
    ).toBe(200)
    const after = await t.get(`${S}/settings/stored`)
    expect((after.json.stored as Json[]).filter((s) => s.database === db)).toEqual([])
  })
})

describe('status', () => {
  it('answers a snapshot, the databases and the costly statements', async () => {
    const snap = await t.get(`${S}/status`)
    expect(snap.status).toBe(200)
    expect(Object.keys(snap.json.values).length).toBeGreaterThan(5)
    expect(typeof snap.json.startedAt).toBe('string')
    const dbs = await t.get(`${S}/status/databases`)
    expect(JSON.stringify(dbs.json.rows)).toContain(db)
    const top = await t.get(`${dbPath}/status/statements${q({ limit: 5 })}`)
    if (top.status === 200) {
      expect(top.json.orders.length).toBeGreaterThan(0)
      expect((await t.get(`${dbPath}/status/statements${q({ orderBy: 'nonsense' })}`)).status).toBe(400)
    } else {
      expect(errorOf(top)).toMatchObject({ code: 'UNSUPPORTED', capability: 'status.statements' })
    }
    expect((await plain.get(`${S}/status`)).status).toBe(200)
  })
})

describe('maintenance', () => {
  const table = () => inDb(['schema', 'app'], ['table', 'customers'])

  it('shows the tables, the operations of one, and the statement before it runs', async () => {
    const overview = await t.get(`${dbPath}/schemas/app/maintenance`)
    expect(overview.status).toBe(200)
    expect(JSON.stringify(overview.json.rows)).toContain('customers')
    const ops = await t.post(`${dbPath}/maintenance/operations`, { ref: table() })
    const ids = (ops.json.operations as Json[]).map((o) => o.id)
    expect(ids).toEqual(expect.arrayContaining(['vacuum', 'analyze', 'reindex']))
    const vacuum = (ops.json.operations as Json[]).find((o) => o.id === 'vacuum') as Json
    expect((vacuum.options as Json[]).map((o) => o.name)).toEqual(expect.arrayContaining(['verbose', 'full']))

    const request = { ref: table(), operation: 'vacuum', options: { verbose: 'true', analyze: 'true' } }
    const preview = await t.post(`${dbPath}/maintenance/preview`, request)
    expect(texts(preview)).toEqual(['VACUUM (VERBOSE, ANALYZE) "app"."customers"'])
    const ran = await t.post(`${dbPath}/maintenance/run`, request)
    expect(ran.status).toBe(200)
    expect(ran.json).toMatchObject({ ok: true, error: null, statement: { text: texts(preview)[0] } })
    expect((ran.json.notices as Json[]).length).toBeGreaterThan(0)
  })

  it('refuses an option the operation does not have, and reports what the role may not do', async () => {
    const bad = await t.post(`${dbPath}/maintenance/run`, {
      ref: table(),
      operation: 'analyze',
      options: { explode: 'true' },
    })
    expect(bad.status).toBe(400)
    expect((await t.post(`${dbPath}/maintenance/run`, { ref: table(), operation: 'defrag' })).status).toBe(
      400,
    )
    // PostgreSQL skips a table the role may not vacuum with a warning rather than an error
    const denied = await plain.post(`${dbPath}/maintenance/run`, { ref: table(), operation: 'analyze' })
    expect(denied.status).toBe(200)
    expect(JSON.stringify(denied.json.notices)).toMatch(
      /permission denied|only table or database owner|skipping/,
    )
  })
})

describe('query plans', () => {
  const count = () => sql('SELECT count(*)::text FROM app.customers').then((r) => r[0]?.[0])

  it('offers the options of the version and shows the statement first', async () => {
    const options = await t.get(`${dbPath}/explain/options`)
    expect((options.json.options as Json[]).map((o) => o.name)).toEqual(
      expect.arrayContaining(['buffers', 'verbose', 'costs']),
    )
    const preview = await t.post(`${dbPath}/explain`, {
      query: { language: LANG, text: 'SELECT * FROM app.customers' },
      analyze: true,
      options: { buffers: 'true' },
      preview: true,
    })
    expect(preview.json.result).toBeNull()
    expect(preview.json.statement.text).toMatch(
      /^EXPLAIN \(FORMAT JSON, ANALYZE TRUE.*BUFFERS TRUE.*\) SELECT \* FROM app\.customers$/,
    )
  })

  it('plans a SELECT, and with analyze says what happened', async () => {
    const planned = await t.post(`${dbPath}/explain`, {
      query: { language: LANG, text: 'SELECT * FROM app.customers WHERE id = 1' },
    })
    expect(planned.status, JSON.stringify(planned.json)).toBe(200)
    expect(planned.json.result.format).toBe('tree')
    expect(planned.json.result.plan.root.type).toMatch(/Scan/)
    expect(planned.json.result.plan.root.actual).toBeNull()
    const analyzed = await t.post(`${dbPath}/schemas/app/explain`, {
      query: { language: LANG, text: 'SELECT * FROM customers' },
      analyze: true,
    })
    expect(analyzed.json.result.plan.root.actual.rows).toBeGreaterThan(0)
    expect(analyzed.json.result.plan.executionMs).toBeGreaterThanOrEqual(0)
  })

  it('analyzes a statement that changes data and leaves the data as it was', async () => {
    const before = await count()
    const r = await t.post(`${dbPath}/explain`, {
      query: { language: LANG, text: 'DELETE FROM app.order_items' },
      analyze: true,
    })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(r.json.result.plan.root.type).toBe('ModifyTable')
    expect(await sql('SELECT count(*) > 0 FROM app.order_items')).toEqual([['t']])
    expect(await count()).toBe(before)
  })

  it('reports a statement that cannot be planned, and one the role may not read', async () => {
    const bad = await t.post(`${dbPath}/explain`, { query: { language: LANG, text: 'SELECT FROM WHERE' } })
    expect(bad.status).toBe(400)
    expect(errorOf(bad)).toMatchObject({ kind: 'syntax' })
    await sql('CREATE TABLE IF NOT EXISTS public.plan_secret (id integer)')
    const denied = await plain.post(`${dbPath}/explain`, {
      query: { language: LANG, text: 'SELECT * FROM public.plan_secret' },
    })
    expect(denied.status).toBe(403)
  })
})

describe('replication', () => {
  it('is read by a superuser, and not offered to a role that sees nothing of it', async () => {
    const r = await t.get(`${S}/replication`)
    expect(r.status).toBe(200)
    expect(r.json.state).toMatchObject({ inRecovery: 'false' })
    expect((r.json.sections as Json[]).map((s) => s.id)).toEqual([
      'senders',
      'receiver',
      'slots',
      'publications',
      'subscriptions',
    ])
    const denied = await plain.get(`${S}/replication`)
    expect(denied.status).toBe(404)
    expect(errorOf(denied)).toMatchObject({ code: 'UNSUPPORTED', capability: 'replication' })
  })
})

describe('databases', () => {
  it('creates, alters and drops a database, each previewed first', async () => {
    const name = unique('db')
    databases.push(name)
    const kinds = await t.get(`${S}/objects/kinds`)
    // the kinds with a form of their own come first; the kinds of the change planner follow
    const listed = (kinds.json.kinds as Json[]).map((k) => k.kind)
    expect(listed.slice(0, 4)).toEqual(['database', 'schema', 'extension', 'sequence'])
    expect(listed).toEqual(expect.arrayContaining(['table', 'index', 'view', 'function']))
    const create = {
      ref: dbRef(name),
      before: null,
      after: { kind: 'database', values: { name, template: 'template0', comment: "a test's database" } },
    }
    const preview = await t.post(`${S}/objects/changes/preview`, create)
    expect(texts(preview)).toEqual([
      `CREATE DATABASE "${name}" WITH TEMPLATE = "template0"`,
      `COMMENT ON DATABASE "${name}" IS 'a test''s database'`,
    ])
    expect(await admin('SELECT 1 FROM pg_database WHERE datname = $1', [name])).toEqual([])
    const created = await t.post(`${S}/objects/changes`, create)
    expect(created.status, JSON.stringify(created.json)).toBe(200)
    expect(texts(created)).toEqual(texts(preview))

    const list = await t.post(`${S}/objects/list`, { parent: [], kind: 'database' })
    expect((list.json.objects as Json[]).map((o) => o.label)).toContain(name)
    const props = await t.post(`${S}/objects/properties`, { ref: dbRef(name) })
    expect(props.json).toMatchObject({ kind: 'database', values: { name, comment: "a test's database" } })

    const altered = await t.post(`${S}/objects/changes`, {
      ref: dbRef(name),
      before: props.json,
      after: { kind: 'database', values: { ...props.json.values, connectionLimit: '3', comment: null } },
    })
    expect(altered.status, JSON.stringify(altered.json)).toBe(200)
    expect(texts(altered)).toEqual([
      `ALTER DATABASE "${name}" WITH CONNECTION LIMIT 3`,
      `COMMENT ON DATABASE "${name}" IS NULL`,
    ])

    // a role without CREATEDB is refused by the server
    const other = unique('db')
    const denied = await plain.post(`${S}/objects/changes`, {
      ref: dbRef(other),
      before: null,
      after: { kind: 'database', values: { name: other } },
    })
    expect(denied.status).toBe(403)

    const drop = { ref: dbRef(name), before: props.json, after: null, options: { force: 'true' } }
    expect(texts(await t.post(`${S}/objects/changes/preview`, drop))).toEqual([
      `DROP DATABASE "${name}" WITH (FORCE)`,
    ])
    expect((await t.post(`${S}/objects/changes`, drop)).status).toBe(200)
    expect(await admin('SELECT 1 FROM pg_database WHERE datname = $1', [name])).toEqual([])
    // the database a connection is in cannot be dropped through it
    const self = await t.post(`${dbPath}/objects/changes`, { ref: dbRef(), before: props.json, after: null })
    expect(self.status).toBe(400)
  })
})

describe('schemas and sequences', () => {
  it('creates, renames and drops a schema', async () => {
    const ref = inDb(['schema', 'made'])
    const created = await t.post(`${dbPath}/objects/changes`, {
      ref,
      before: null,
      after: { kind: 'schema', values: { name: 'made', comment: 'made here' } },
    })
    expect(texts(created)).toEqual(['CREATE SCHEMA "made"', `COMMENT ON SCHEMA "made" IS 'made here'`])
    await sql('CREATE TABLE made.t (id integer)')
    const props = await t.post(`${dbPath}/objects/properties`, { ref })
    const renamed = await t.post(`${dbPath}/objects/changes`, {
      ref,
      before: props.json,
      after: { kind: 'schema', values: { ...props.json.values, name: 'made 2' } },
    })
    expect(texts(renamed)).toEqual(['ALTER SCHEMA "made" RENAME TO "made 2"'])
    const moved = inDb(['schema', 'made 2'])
    const plainDrop = await t.post(`${dbPath}/objects/changes`, {
      ref: moved,
      before: props.json,
      after: null,
    })
    expect(plainDrop.status).toBe(409)
    const cascade = await t.post(`${dbPath}/objects/changes`, {
      ref: moved,
      before: props.json,
      after: null,
      options: { cascade: 'true' },
    })
    expect(texts(cascade)).toEqual(['DROP SCHEMA "made 2" CASCADE'])
    expect(await sql(`SELECT 1 FROM pg_namespace WHERE nspname LIKE 'made%'`)).toEqual([])
    // the connection of another database does not reach this one's schemas
    const elsewhere = await t.post(`${S}/objects/properties`, { ref: inDb(['schema', 'app']) })
    expect(elsewhere.status).toBe(400)
  })

  it('reads a sequence and alters it', async () => {
    const ref = inDb(['schema', 'app'], ['sequence', 'order_no_seq'])
    const list = await t.post(`${dbPath}/objects/list`, { parent: inDb(['schema', 'app']), kind: 'sequence' })
    expect((list.json.objects as Json[]).map((o) => o.label)).toEqual(
      expect.arrayContaining(['order_no_seq', 'countdown']),
    )
    const props = await t.post(`${dbPath}/objects/properties`, { ref })
    expect(props.json.values).toMatchObject({
      name: 'order_no_seq',
      dataType: 'bigint',
      increment: '5',
      min: '100',
      max: '999999',
      cache: '10',
      cycle: 'true',
    })
    const definition = await t.post(`${dbPath}/objects/definition`, { ref })
    expect(texts(definition).join('\n')).toContain('CREATE SEQUENCE app.order_no_seq')
    const change = {
      ref,
      before: props.json,
      after: {
        kind: 'sequence',
        values: { ...props.json.values, increment: '7', cycle: 'false', restart: '500' },
      },
    }
    const preview = await t.post(`${dbPath}/objects/changes/preview`, change)
    expect(texts(preview)).toEqual([
      'ALTER SEQUENCE "app"."order_no_seq" INCREMENT BY 7 RESTART WITH 500 NO CYCLE',
    ])
    expect((await t.post(`${dbPath}/objects/changes`, change)).status).toBe(200)
    expect(await sql(`SELECT nextval('app.order_no_seq')::text`)).toEqual([['500']])
    expect((await plain.post(`${dbPath}/objects/changes`, change)).status).toBe(403)
  })
})

describe('definitions as the parts of a form', () => {
  const body = { kind: 'constraint', property: 'definition' }
  it('says which fields have parts, takes a definition apart and puts the parts together', async () => {
    const kinds = (await t.get(`${dbPath}/objects/kinds`)).json.kinds as Json[]
    const field = (kind: string, name: string) =>
      ((kinds.find((k) => k.kind === kind)?.properties ?? []) as Json[]).find((p) => p.name === name)
    expect(field('constraint', 'definition')?.parts).toMatchObject({ shape: 'constraint' })
    expect(field('index', 'columns')?.parts).toMatchObject({ shape: 'index-key' })
    expect(field('function', 'definition')?.parts).toMatchObject({ shape: 'routine' })
    expect(field('view', 'definition')?.parts).toBeUndefined()

    const text = 'FOREIGN KEY (customer) REFERENCES app."Customer"(id) ON DELETE SET NULL'
    const apart = await t.post(`${dbPath}/objects/parts`, { ...body, text })
    expect(apart.status, JSON.stringify(apart.json)).toBe(200)
    expect(apart.json).toEqual({
      parts: {
        type: 'foreign',
        columns: ['customer'],
        refSchema: 'app',
        refTable: 'Customer',
        refColumns: ['id'],
        matchFull: false,
        onUpdate: 'none',
        onDelete: 'null',
        deferrable: '',
        notValid: false,
      },
    })
    const together = await t.post(`${dbPath}/objects/parts`, { ...body, parts: apart.json.parts })
    expect(together.json).toEqual({ text })
    // what the parts cannot carry whole stays text
    const whole = await t.post(`${dbPath}/objects/parts`, { ...body, text: 'EXCLUDE USING gist (c WITH &&)' })
    expect(whole.json).toEqual({ parts: null })
  })

  it('names a new routine as the form does, and refuses what is no definition', async () => {
    const routine = { kind: 'function', property: 'definition' }
    const kinds = (await t.get(`${dbPath}/objects/kinds`)).json.kinds as Json[]
    const spec = ((kinds.find((k) => k.kind === 'function')?.properties ?? []) as Json[]).find(
      (p) => p.name === 'definition',
    )
    const blank = ((spec?.parts as Json).blank as Json).function as Json
    const named = await t.post(`${dbPath}/objects/parts`, {
      ...routine,
      parts: blank,
      named: { name: 'Sum', namespace: 'app' },
    })
    expect(named.status, JSON.stringify(named.json)).toBe(200)
    expect(String(named.json.text)).toMatch(/^CREATE OR REPLACE FUNCTION app\."Sum"\(\)/)
    // parts with no name are no routine
    expect((await t.post(`${dbPath}/objects/parts`, { ...routine, parts: blank })).status).toBe(400)
    expect(
      (await t.post(`${dbPath}/objects/parts`, { ...body, parts: { type: 'unique', columns: [] } })).status,
    ).toBe(400)
    expect(
      (await t.post(`${dbPath}/objects/parts`, { kind: 'view', property: 'definition', text: 'x' })).status,
    ).toBe(400)
    expect((await t.post(`${dbPath}/objects/parts`, { ...body })).status).toBe(400)
    expect((await t.post(`${dbPath}/objects/parts`, { ...body, text: 'x', parts: {} })).status).toBe(400)
    // signed out: refused before anything is read
    const out = await pgApp().post(`${dbPath}/objects/parts`, { ...body, text: 'UNIQUE (a)' })
    expect(out.status).toBe(403)
    expect(out.json.parts).toBeUndefined()
  })
})

describe('extensions', () => {
  it('lists what is installed and what can be, and installs, updates and drops with a preview', async () => {
    // a database of its own: nothing else depends on what is installed here
    const own = await createDatabase('ext_life')
    const path = `${S}/databases/${own}`
    const at = (...more: [string, string][]) => [
      { kind: 'database', name: own },
      ...more.map(([kind, name]) => ({ kind, name })),
    ]
    const list = await t.post(`${path}/objects/list`, { parent: at(), kind: 'extension' })
    expect(list.status, JSON.stringify(list.json)).toBe(200)
    const byName = new Map((list.json.objects as Json[]).map((o) => [o.label as string, o]))
    expect(byName.get('plpgsql')?.features).toContain('installed')
    for (const name of ['pg_trgm', 'hstore']) {
      expect(byName.has(name)).toBe(true)
      expect(byName.get(name)?.features).not.toContain('installed')
    }
    expect(JSON.stringify(byName.get('hstore')?.summary.versions)).toMatch(/1\.4/)

    const trgm = {
      ref: at(['extension', 'pg_trgm']),
      before: null,
      after: { kind: 'extension', values: { name: 'pg_trgm' } },
    }
    expect(texts(await t.post(`${path}/objects/changes`, trgm))).toEqual(['CREATE EXTENSION "pg_trgm"'])
    expect(await sql(`SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'`, undefined, own)).toEqual([['1']])

    const ref = at(['extension', 'hstore'])
    const create = {
      ref,
      before: null,
      after: { kind: 'extension', values: { name: 'hstore', version: '1.4' } },
    }
    expect(texts(await t.post(`${path}/objects/changes/preview`, create))).toEqual([
      `CREATE EXTENSION "hstore" WITH VERSION '1.4'`,
    ])
    expect(await sql(`SELECT 1 FROM pg_extension WHERE extname = 'hstore'`, undefined, own)).toEqual([])
    const created = await t.post(`${path}/objects/changes`, create)
    expect(created.status, JSON.stringify(created.json)).toBe(200)
    const props = await t.post(`${path}/objects/properties`, { ref })
    expect(props.json.values).toMatchObject({ name: 'hstore', version: '1.4' })
    const latest = String(props.json.values.defaultVersion)
    expect(latest).not.toBe('1.4')
    const update = {
      ref,
      before: props.json,
      after: { kind: 'extension', values: { ...props.json.values, version: latest } },
    }
    expect(texts(await t.post(`${path}/objects/changes`, update))).toEqual([
      `ALTER EXTENSION "hstore" UPDATE TO '${latest}'`,
    ])

    // something that depends on it: the drop is refused, and the cascade says what goes
    await sql('CREATE TABLE public.uses_hstore (id integer, tags hstore)', undefined, own)
    const deps = await t.post(`${path}/objects/dependencies`, { ref })
    expect(deps.status, JSON.stringify(deps.json)).toBe(200)
    expect(JSON.stringify(deps.json.dependents)).toContain('uses_hstore')
    const drop = { ref, before: props.json, after: null }
    const refused = await t.post(`${path}/objects/changes`, drop)
    expect(refused.status).toBe(409)
    const cascade = { ...drop, options: { cascade: 'true' } }
    expect(texts(await t.post(`${path}/objects/changes/preview`, cascade))).toEqual([
      'DROP EXTENSION "hstore" CASCADE',
    ])
    expect((await t.post(`${path}/objects/changes`, cascade)).status).toBe(200)
    expect(await sql('SELECT extname FROM pg_extension ORDER BY 1', undefined, own)).toEqual([
      ['pg_trgm'],
      ['plpgsql'],
    ])
    const dropTrgm = await t.post(`${path}/objects/changes`, { ...trgm, before: trgm.after, after: null })
    expect(texts(dropTrgm)).toEqual(['DROP EXTENSION "pg_trgm"'])
  })

  it('flags the objects of an extension in the tree and protects them', async () => {
    const nodes = await t.get(`${S}/tree${q({ parent: inDb(['schema', 'ext']), limit: 1000 })}`)
    const members = (nodes.json.nodes as Json[]).filter((n) =>
      (n.features as string[]).includes('extension-member'),
    )
    expect(members.length).toBeGreaterThan(0)
    for (const n of members) {
      expect(n.badges).toEqual(expect.arrayContaining([expect.objectContaining({ text: 'extension' })]))
      for (const action of ['alter', 'rename', 'drop']) expect(n.actions ?? []).not.toContain(action)
    }
    const own = (nodes.json.nodes as Json[]).find((n) => n.kind === 'table') as Json | undefined
    if (own !== undefined) expect(own.features).not.toContain('extension-member')
    // a role that is no superuser installs a trusted extension only with CREATE on the database
    const denied = await plain.post(`${dbPath}/objects/changes`, {
      ref: inDb(['extension', 'pg_buffercache']),
      before: null,
      after: { kind: 'extension', values: { name: 'pg_buffercache' } },
    })
    expect(denied.status).toBe(403)
  })
})

describe('the console inside a transaction', () => {
  it('reports a syntax error with the message and the place of the statement itself', async () => {
    const tab = 'tx_tab'
    expect((await run(t, 'BEGIN', { tab })).json.transaction).toBe('open')
    const bad = await run(t, 'select 1 +', { tab })
    const error = bad.json.statements[0].error as Json
    expect(error).toMatchObject({ kind: 'syntax', sqlState: '42601' })
    expect(error.message).toBe('syntax error at end of input')
    expect(error.message).not.toMatch(/LIMIT/)
    expect(error.position).toBe('select 1 +'.length)
    // the statement failed inside the transaction, as it would have without the console
    expect(bad.json.transaction).toBe('failed')
    await run(t, 'ROLLBACK', { tab })

    // a limited statement that fails for a reason of its own aborts the transaction, once
    await run(t, 'BEGIN', { tab })
    const zero = await run(t, 'select 1/0', { tab })
    expect(zero.json.statements[0].error).toMatchObject({ sqlState: '22012' })
    expect(zero.json.transaction).toBe('failed')
    await run(t, 'ROLLBACK', { tab })

    // and a limited statement that works leaves the transaction open, with its effects
    await run(t, 'BEGIN; CREATE TEMP TABLE tx_probe (id integer); INSERT INTO tx_probe VALUES (1), (2)', {
      tab,
    })
    const ok = await run(t, 'SELECT * FROM tx_probe ORDER BY id', { tab, limit: 1 })
    expect(ok.json.statements[0]).toMatchObject({ paged: true, hasMore: true, rows: [['1']] })
    expect(ok.json.transaction).toBe('open')
    await run(t, 'ROLLBACK', { tab })
    await t.post(`${S}/execute/close`, { tab })
  })
})
