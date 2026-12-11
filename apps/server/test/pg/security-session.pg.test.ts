import { resolveConfig } from '@bettermyadmin/config'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropCreatedDatabases } from '../../../../tests/pg/support/database.ts'
import { setup } from './security-support.ts'
import {
  type Json,
  PG,
  type PgApp,
  SECRET,
  admin,
  connectionsOf,
  pgApp,
  pgConfig,
  unique,
  until,
} from './support.ts'

/**
 * Security review (docs/architecture/21-neutral-api-security-review.md), areas 1, 2 and 4:
 * who may call the engine-neutral API, what a request without the token changes, and what a
 * record identity, a console tab, a run or an export ticket of one session is worth in another.
 */
const LANG = 'sql:postgresql'

let db: string
let dbPath: string
let base: string
let a: PgApp
let b: PgApp
let plain: PgApp

const run = (app: PgApp, text: string, more: Json = {}) =>
  app.post(`${dbPath}/execute`, { query: { language: LANG, text }, ...more })
const browse = (app: PgApp, table: string, body: Json = {}) =>
  app.post(`${base}/tables/${table}/browse`, body)
const exists = async (table: string) =>
  (await admin('SELECT to_regclass($1)::text', [`public.${table}`], db))[0]?.[0] !== null

/** Every route of the neutral API that changes something, with a body it would accept. */
const writes = (): [string, Json][] => {
  const ref = [
    { kind: 'database', name: db },
    { kind: 'schema', name: 'public' },
    { kind: 'table', name: 't' },
  ]
  const q = { language: LANG, text: 'CREATE TABLE public.csrf_probe (i int)' }
  return [
    [`${dbPath}/execute`, { query: q }],
    ['/api/servers/1/execute', { query: q }],
    [`${base}/execute`, { query: q }],
    ['/api/servers/1/execute/cancel', { runId: 'x' }],
    ['/api/servers/1/execute/close', { tab: 'x' }],
    [`${base}/tables/t/browse`, {}],
    [`${base}/tables/t/count`, {}],
    [`${base}/tables/t/record`, { id: 'x.y' }],
    [`${base}/tables/t/changes/preview`, { changes: [{ op: 'insert', values: { id: 99, v: 'csrf' } }] }],
    [`${base}/tables/t/changes`, { changes: [{ op: 'insert', values: { id: 99, v: 'csrf' } }] }],
    ['/api/servers/1/accounts/changes/preview', { change: { kind: 'create', name: 'csrf_role' } }],
    ['/api/servers/1/accounts/changes', { change: { kind: 'create', name: 'csrf_role' } }],
    ['/api/servers/1/accounts/own-password', { password: 'csrf-password' }],
    ['/api/servers/1/privileges', { target: { kind: 'database', name: db } }],
    ['/api/servers/1/activity/cancel', { id: '1' }],
    ['/api/servers/1/activity/terminate', { id: '1' }],
    ['/api/servers/1/settings', { name: 'work_mem', value: '8MB', scope: { level: 'system' } }],
    ['/api/servers/1/settings/preview', { name: 'work_mem', value: '8MB', scope: { level: 'system' } }],
    ['/api/servers/1/settings/reload', {}],
    [`${dbPath}/maintenance/operations`, { ref }],
    [`${dbPath}/maintenance/preview`, { ref, operation: 'vacuum' }],
    [`${dbPath}/maintenance/run`, { ref, operation: 'vacuum' }],
    [`${dbPath}/explain`, { query: q }],
    [`${dbPath}/objects/list`, { parent: [{ kind: 'database', name: db }], kind: 'schema' }],
    [`${dbPath}/objects/properties`, { ref }],
    [`${dbPath}/objects/definition`, { ref }],
    [`${dbPath}/objects/dependencies`, { ref }],
    [
      `${dbPath}/objects/changes`,
      {
        ref: [
          { kind: 'database', name: db },
          { kind: 'schema', name: 'csrf_schema' },
        ],
        before: null,
        after: { kind: 'schema', values: { name: 'csrf_schema' } },
      },
    ],
    [`${dbPath}/export`, { kind: 'bulk', source: { container: ref }, format: 'csv' }],
    [`${dbPath}/import`, {}],
    ['/api/auth/logout', {}],
  ]
}

/** The reading routes, for the checks that need no body. */
const reads = (): string[] => [
  '/api/servers/1',
  '/api/servers/1/tree',
  '/api/servers/1/search?text=t',
  `${dbPath}/completion`,
  `${dbPath}/types`,
  `${dbPath}/types/describe?type=integer`,
  `${base}/tables/t`,
  `${base}/tables/t/insert-form`,
  `${base}/tables/t/definition`,
  '/api/servers/1/accounts',
  '/api/servers/1/accounts/one?name=postgres',
  '/api/servers/1/accounts/grants',
  '/api/servers/1/activity',
  '/api/servers/1/activity/locks',
  '/api/servers/1/settings',
  '/api/servers/1/settings/stored',
  '/api/servers/1/status',
  '/api/servers/1/status/databases',
  '/api/servers/1/status/statements',
  `${dbPath}/maintenance`,
  `${dbPath}/explain/options`,
  '/api/servers/1/replication',
  `${dbPath}/objects/kinds`,
  `${dbPath}/transfer/options`,
  '/api/servers/1/transfer/download/0123456789abcdef0123456789abcdef',
]

beforeAll(async () => {
  db = await createDatabase('sec_session')
  dbPath = `/api/servers/1/databases/${db}`
  base = `${dbPath}/schemas/public`
  await setup(
    [
      'CREATE TABLE public.t (id int PRIMARY KEY, v text)',
      "INSERT INTO public.t VALUES (1, 'one'), (2, 'two'), (3, 'three')",
      'CREATE TABLE public.t2 (id int PRIMARY KEY, v text)',
      "INSERT INTO public.t2 VALUES (1, 'other one'), (2, 'other two')",
      'CREATE TABLE public.hidden (id int PRIMARY KEY, v text)',
      "INSERT INTO public.hidden VALUES (1, 'secret row')",
      'GRANT SELECT, UPDATE ON public.t TO bma_plain',
      'CREATE SEQUENCE public.seq',
    ],
    db,
  )
  a = pgApp()
  expect((await a.loginAs('super')).status).toBe(200)
  b = pgApp()
  expect((await b.loginAs('super')).status).toBe(200)
  plain = pgApp()
  expect((await plain.loginAs('plain')).status).toBe(200)
})
afterAll(async () => {
  await a?.close()
  await b?.close()
  await plain?.close()
  await dropCreatedDatabases()
})

describe('a request without a login', () => {
  it('is refused with 401 on every reading route', async () => {
    const anon = pgApp()
    try {
      await anon.get('/api/auth/state')
      const answers: [string, number][] = []
      for (const path of reads()) answers.push([path, (await anon.get(path)).status])
      expect(answers.filter(([, status]) => status !== 401)).toEqual([])
    } finally {
      await anon.close()
    }
  })

  it('is refused with 401 on every writing route, even with the token of its own session', async () => {
    const anon = pgApp()
    try {
      // the anonymous session has a token of its own: the header is right, the login is missing
      await anon.get('/api/auth/state')
      await anon.get('/api/auth/state')
      const answers: [string, number][] = []
      for (const [path, body] of writes()) {
        if (path === '/api/auth/logout') continue
        answers.push([path, (await anon.post(path, body)).status])
      }
      expect(answers.filter(([, status]) => status !== 401)).toEqual([])
      expect(await exists('csrf_probe')).toBe(false)
    } finally {
      await anon.close()
    }
  })

  it('a made-up session cookie is no login, and is not adopted as the session id', async () => {
    const anon = pgApp()
    try {
      anon.jar.set('phpMyAdmin', 'a'.repeat(32))
      for (const name of ['bma_session', 'bmaSession', 'session']) anon.jar.set(name, 'a'.repeat(32))
      const r = await anon.get('/api/servers/1/tree')
      expect(r.status).toBe(401)
      // session fixation: whatever cookie the client brought, the server names the session itself
      const set = r.res.headers.getSetCookie().join('\n')
      expect(set).not.toContain('a'.repeat(32))
    } finally {
      await anon.close()
    }
  })
})

describe('the session cookie', () => {
  it('is HttpOnly and SameSite, changes at login, and is Secure with ForceSSL', async () => {
    const t = pgApp(pgConfig({}, { ForceSSL: true }))
    try {
      // plain http is redirected away before anything is answered
      expect((await t.get('/api/auth/state')).status).toBe(301)
      const https = { 'x-forwarded-proto': 'https' }
      const first = await t.req('GET', '/api/auth/state', undefined, https)
      const before = new Map(t.jar)
      const cookies = first.res.headers.getSetCookie()
      const sessionCookie = cookies.find((c) => c.startsWith('bma_sid=')) ?? ''
      expect(sessionCookie).toMatch(/HttpOnly/i)
      expect(sessionCookie).toMatch(/SameSite=Strict/i)
      expect(sessionCookie).toMatch(/Secure/i)
      // every cookie is Secure and SameSite; only the token of the double submit is readable by script
      for (const c of cookies) {
        expect(c).toMatch(/Secure/i)
        expect(c).toMatch(/SameSite=Strict/i)
        if (!c.startsWith('bma_token=')) expect(c).toMatch(/HttpOnly/i)
      }
      const name = 'bma_sid'
      const login = await t.req(
        'POST',
        '/api/auth/login',
        { server: 1, username: 'bma_plain', password: 'bma_plain' },
        https,
      )
      expect(login.status).toBe(200)
      // the password is in no cookie, in clear or encoded
      const all = login.res.headers.getSetCookie().join('\n')
      expect(all).not.toContain('bma_plain')
      expect(all).not.toContain(Buffer.from('bma_plain').toString('base64').replace(/=+$/, ''))
      // Session::secure(): the id an attacker could have planted before the login is not the login's
      expect(t.jar.get(name)).not.toBe(before.get(name))
      expect(t.jar.get(name)).toMatch(/^[A-Za-z0-9_-]{20,}$/)
    } finally {
      await t.close()
    }
  })

  it('the old session id is worth nothing after the login and after the logout', async () => {
    const t = pgApp()
    const thief = pgApp()
    try {
      await t.get('/api/auth/state')
      const pre = new Map(t.jar)
      await t.loginAs('plain')
      const live = new Map(t.jar)
      for (const [k, v] of pre) thief.jar.set(k, v)
      expect((await thief.get('/api/servers/1/tree')).status).toBe(401)
      await t.post('/api/auth/logout')
      thief.jar.clear()
      for (const [k, v] of live) thief.jar.set(k, v)
      expect((await thief.get('/api/servers/1/tree')).status).toBe(401)
    } finally {
      await t.close()
      await thief.close()
    }
  })
})

describe('the token of state-changing requests', () => {
  it('every writing route refuses a missing and a wrong X-BMA-Token with 403, and changes nothing', async () => {
    const answers: [string, string, number, unknown][] = []
    for (const [path, body] of writes()) {
      for (const token of ['', 'wrong', 'a'.repeat(64)]) {
        const r = await a.req('POST', path, body, { 'X-BMA-Token': token })
        answers.push([path, token, r.status, (r.json.error as Json | undefined)?.code])
      }
    }
    expect(answers.filter(([, , status, code]) => status !== 403 || code !== 'CSRF')).toEqual([])
    expect(await exists('csrf_probe')).toBe(false)
    expect((await admin('SELECT count(*)::text FROM public.t WHERE id = 99', undefined, db))[0]?.[0]).toBe(
      '0',
    )
    expect((await admin("SELECT count(*)::text FROM pg_roles WHERE rolname = 'csrf_role'"))[0]?.[0]).toBe('0')
    expect(
      (
        await admin("SELECT count(*)::text FROM pg_namespace WHERE nspname = 'csrf_schema'", undefined, db)
      )[0]?.[0],
    ).toBe('0')
    // the login is still there: a refused token does not log out
    expect((await a.get('/api/servers/1/tree')).status).toBe(200)
  })

  it('the token of another session is a wrong token', async () => {
    const other = b.jar.get('pma_csrf') ?? [...b.jar.values()].at(-1) ?? ''
    const r = await a.req(
      'POST',
      `${dbPath}/execute`,
      { query: { language: LANG, text: 'CREATE TABLE public.csrf_probe (i int)' } },
      { 'X-BMA-Token': other },
    )
    // the two sessions have different tokens, so this is only a check when they differ
    expect(r.status).toBe(403)
    expect(await exists('csrf_probe')).toBe(false)
  })

  it('a writing route does not answer to GET, PUT or DELETE', async () => {
    const answers: [string, string, number][] = []
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
      for (const path of [
        `${dbPath}/execute?query=${encodeURIComponent(JSON.stringify({ language: LANG, text: 'CREATE TABLE public.csrf_probe (i int)' }))}`,
        `${base}/tables/t/changes`,
        '/api/servers/1/accounts/changes',
        '/api/servers/1/activity/terminate?id=1',
        `${dbPath}/import`,
        `${dbPath}/export`,
      ]) {
        const r = await a.req(method, path, method === 'GET' ? undefined : {})
        answers.push([method, path, r.status])
      }
    }
    expect(answers.filter(([, , status]) => status < 400 || status >= 500)).toEqual([])
    expect(await exists('csrf_probe')).toBe(false)
  })

  it('the reading routes change nothing: no sequence moves, no statistics are reset, no backend stays busy', async () => {
    const stat = async () =>
      (
        await admin(
          `SELECT coalesce(stats_reset::text, '') || '/' || (SELECT last_value::text || is_called::text FROM public.seq)
             FROM pg_stat_database WHERE datname = current_database()`,
          undefined,
          db,
        )
      )[0]?.[0]
    const before = await stat()
    const tables = async () =>
      (
        await admin(
          "SELECT count(*)::text FROM pg_class WHERE relnamespace = 'public'::regnamespace",
          undefined,
          db,
        )
      )[0]?.[0]
    const count = await tables()
    for (const path of reads()) {
      const r = await a.get(path)
      expect([path, r.status < 500]).toEqual([path, true])
    }
    await a.get(`${base}/sequences/seq`)
    await a.get(`${base}/sequences/seq/definition`)
    expect(await stat()).toBe(before)
    expect(await tables()).toBe(count)
    // nothing is left in a transaction by a read
    const idle = await admin(
      `SELECT count(*)::text FROM pg_stat_activity
        WHERE datname = $1 AND state IN ('idle in transaction', 'idle in transaction (aborted)')`,
      [db],
    )
    expect(idle[0]?.[0]).toBe('0')
  })
})

describe('another server of the configuration', () => {
  const two = () =>
    resolveConfig({
      blowfish_secret: SECRET,
      DataDir: '',
      Servers: [
        { host: PG.host, port: PG.port, engine: 'postgresql' },
        { host: PG.host, port: PG.port, engine: 'postgresql' },
      ],
    })

  it('a login on server 1 is no login on server 2, on any route', async () => {
    const t = pgApp(two())
    try {
      expect((await t.loginAs('super', 1)).status).toBe(200)
      expect((await t.get('/api/servers/1/tree')).status).toBe(200)
      const answers: [string, number][] = []
      for (const path of reads()) {
        answers.push([path, (await t.get(path.replace('/servers/1', '/servers/2'))).status])
      }
      for (const [path, body] of writes()) {
        if (path === '/api/auth/logout') continue
        answers.push([path, (await t.post(path.replace('/servers/1', '/servers/2'), body)).status])
      }
      expect(answers.filter(([, status]) => status !== 401)).toEqual([])
      expect(await exists('csrf_probe')).toBe(false)
      // a server the configuration does not have
      for (const s of ['0', '3', '-1', '2e0', '02', 'x', '%32', '1/../2']) {
        const r = await t.get(`/api/servers/${s}/tree`)
        expect([s, r.status >= 400 && r.status < 500]).toEqual([s, true])
      }
    } finally {
      await t.close()
    }
  })

  // DEFECT S-10 (low): the server index of the path is read with Number(), so `1e0`, `01`, `0x1`,
  // `+1` and ` 1` all name server 1. No login is bypassed (the answer is server 1's, to its own
  // login), but one resource has many addresses, which defeats path-based rules of a proxy or a WAF
  // in front. Fix: accept /^[1-9][0-9]*$/ only (routes/server.ts) and answer 404 otherwise.
  it.fails('the server index of the path has one spelling', async () => {
    const answers: [string, number][] = []
    for (const s of ['1e0', '01', '1.0', '0x1', '+1', '%201']) {
      answers.push([s, (await a.get(`/api/servers/${s}/tree`)).status])
    }
    expect(answers.filter(([, status]) => status === 200)).toEqual([])
  })

  it('a record identity and an export ticket of server 1 are refused on server 2', async () => {
    const t = pgApp(two())
    try {
      expect((await t.loginAs('super', 1)).status).toBe(200)
      expect((await t.loginAs('super', 2)).status).toBe(200)
      const page = await t.post(`${base}/tables/t/browse`, {})
      const id = page.json.records[0].id as string
      const on2 = base.replace('/servers/1', '/servers/2')
      const got = await t.post(`${on2}/tables/t/record`, { id })
      expect(got.status).toBe(400)
      const change = await t.post(`${on2}/tables/t/changes`, {
        changes: [{ op: 'update', id, set: { v: 'moved' } }],
      })
      expect(change.status).toBe(400)
      expect((await admin('SELECT v FROM public.t WHERE id = 1', undefined, db))[0]?.[0]).toBe('one')
      const ticket = await t.post(`${dbPath}/export`, {
        kind: 'bulk',
        source: {
          container: [
            { kind: 'database', name: db },
            { kind: 'schema', name: 'public' },
            { kind: 'table', name: 't' },
          ],
        },
        format: 'csv',
      })
      expect(ticket.status).toBe(200)
      expect((await t.get(`/api/servers/2/transfer/download/${ticket.json.id}`)).status).toBe(404)
      // refused on the wrong server, it is still good on its own
      expect((await t.get(`/api/servers/1/transfer/download/${ticket.json.id}`)).status).toBe(200)
    } finally {
      await t.close()
    }
  })
})

describe('what one session holds is worth nothing in another', () => {
  it('a record identity is bound to the session, the login, the table and the row', async () => {
    const page = await browse(a, 't')
    expect(page.status).toBe(200)
    const ids = (page.json.records as Json[]).map((r) => r.id as string)
    const [first, second] = ids as [string, string]
    expect(first).toMatch(/^[0-9a-f]{40}\./)
    const record = (app: PgApp, table: string, id: unknown) =>
      app.post(`${base}/tables/${table}/record`, { id })

    expect((await record(a, 't', first)).status).toBe(200)
    // the same role in another session, and another role
    expect((await record(b, 't', first)).status).toBe(400)
    expect((await record(plain, 't', first)).status).toBe(400)
    // another table of the same shape
    expect((await record(a, 't2', first)).status).toBe(400)
    // the signature of one row on the identity of another
    const forged = `${first.slice(0, 40)}.${second.slice(41)}`
    expect((await record(a, 't', forged)).status).toBe(400)
    // a flipped signature, a truncated one, none, and things that are not identities
    const flipped = `${first[0] === '0' ? '1' : '0'}${first.slice(1)}`
    for (const bad of [
      flipped,
      first.slice(1),
      first.slice(41),
      `.${first.slice(41)}`,
      `${first.slice(0, 40)}.`,
      `${first.slice(0, 40).toUpperCase()}.${first.slice(41)}`,
      `${first}\u0000`,
      `${first} `,
      'x'.repeat(16_384),
    ]) {
      const r = await record(a, 't', bad)
      expect([bad.slice(0, 50), r.status]).toEqual([bad.slice(0, 50), 400])
    }
    for (const bad of [null, 1, {}, [], 'x'.repeat(16_385), '']) {
      const r = await record(a, 't', bad)
      expect([JSON.stringify(bad).slice(0, 30), r.status]).toEqual([JSON.stringify(bad).slice(0, 30), 400])
    }
  })

  it('a change set with the identity of another session, table or row changes nothing', async () => {
    const page = await browse(a, 't')
    const [first, second] = (page.json.records as Json[]).map((r) => r.id as string) as [string, string]
    const change = (app: PgApp, table: string, id: string, op: 'update' | 'delete' = 'update') =>
      app.post(`${base}/tables/${table}/changes`, {
        changes: [op === 'update' ? { op, id, set: { v: 'tampered' } } : { op, id }],
      })
    const forged = `${first.slice(0, 40)}.${second.slice(41)}`
    for (const [app, table, id] of [
      [b, 't', first],
      [plain, 't', first],
      [a, 't2', first],
      [a, 't', forged],
    ] as const) {
      expect((await change(app, table, id)).status).toBe(400)
      expect((await change(app, table, id, 'delete')).status).toBe(400)
    }
    const rows = await admin(
      "SELECT (SELECT count(*) FROM public.t)::text, (SELECT count(*) FROM public.t2)::text, (SELECT count(*) FROM public.t WHERE v = 'tampered')::text",
      undefined,
      db,
    )
    expect(rows[0]).toEqual(['3', '2', '0'])
  })

  it('an identity outlives neither the logout nor a new login in the same browser', async () => {
    const t = pgApp()
    try {
      await t.loginAs('super')
      const id = (await browse(t, 't')).json.records[0].id as string
      await t.post('/api/auth/logout')
      await t.loginAs('super')
      expect((await t.post(`${base}/tables/t/record`, { id })).status).toBe(400)
    } finally {
      await t.close()
    }
  })

  it('a role that cannot read a table gets no row of it by an identity it makes up', async () => {
    // the identity of the row as the engine names it, with a signature of the plain role's own for another table
    const own = (await browse(plain, 't')).json.records[0].id as string
    const r = await plain.post(`${base}/tables/hidden/record`, { id: own })
    expect(r.status).toBe(400)
    const page = await browse(plain, 'hidden')
    expect(page.status).toBe(403)
    expect(JSON.stringify(page.json)).not.toContain('secret row')
  })

  it('a console tab belongs to the session that opened it', async () => {
    const tab = 'shared-name'
    const made = await run(a, 'CREATE TEMP TABLE sec_tab_a (i int); INSERT INTO sec_tab_a VALUES (41)', {
      tab,
    })
    expect(made.status).toBe(200)
    expect(made.json.statements.every((s: Json) => s.error === null)).toBe(true)
    // the same tab name in another session of the same role is another connection
    const other = await run(b, 'SELECT i FROM sec_tab_a', { tab })
    expect(other.json.statements[0].error).not.toBeNull()
    // closing it from there leaves the first session's tab as it was
    expect((await b.post('/api/servers/1/execute/close', { tab })).status).toBe(200)
    const still = await run(a, 'SELECT i FROM sec_tab_a', { tab })
    expect(still.json.statements[0].error).toBeNull()
    expect(still.json.statements[0].rows).toEqual([['41']])
    await a.post('/api/servers/1/execute/close', { tab })
  })

  it('a run is cancelled only by the session that started it', async () => {
    const runId = 'sec-run-1'
    const started = Date.now()
    const slow = run(a, 'SELECT pg_sleep(25)', { runId })
    expect(
      await until(
        async () =>
          (
            await admin(
              "SELECT count(*)::text FROM pg_stat_activity WHERE datname = $1 AND query LIKE '%pg_sleep(25)%' AND state = 'active'",
              [db],
            )
          )[0]?.[0] === '1',
      ),
    ).toBe(true)
    const foreign = await b.post('/api/servers/1/execute/cancel', { runId })
    expect(foreign.json.cancelled).toBe(false)
    const other = await plain.post('/api/servers/1/execute/cancel', { runId })
    expect(other.json.cancelled).toBe(false)
    const own = await a.post('/api/servers/1/execute/cancel', { runId })
    expect(own.json.cancelled).toBe(true)
    const done = await slow
    expect(done.status).toBe(200)
    expect(done.json.statements[0].error).not.toBeNull()
    expect(Date.now() - started).toBeLessThan(20_000)
  })

  it('an export ticket is refused after the logout, to a new login of the same browser too', async () => {
    const t = pgApp()
    try {
      await t.loginAs('super')
      const ticket = await t.post(`${dbPath}/export`, {
        kind: 'bulk',
        source: {
          container: [
            { kind: 'database', name: db },
            { kind: 'schema', name: 'public' },
            { kind: 'table', name: 't' },
          ],
        },
        format: 'csv',
      })
      expect(ticket.status).toBe(200)
      expect(ticket.json.id).toMatch(/^[0-9a-f]{32}$/)
      await t.post('/api/auth/logout')
      expect((await t.get(`/api/servers/1/transfer/download/${ticket.json.id}`)).status).toBe(401)
      // another role logs in from the same browser: the file was the first role's to read
      await t.loginAs('plain')
      const r = await t.get(`/api/servers/1/transfer/download/${ticket.json.id}`)
      expect(r.status).toBe(404)
      expect(r.text).not.toContain('three')
    } finally {
      await t.close()
    }
  })
})

describe('the logout', () => {
  it('ends the pooled connections and the console tabs of the login, open transactions included', async () => {
    const app = unique('app')
    const t = pgApp(pgConfig({ application_name: app }))
    try {
      await t.loginAs('super')
      await t.get('/api/servers/1/tree')
      const tab = await run(t, 'CREATE TEMP TABLE sec_logout (i int)', { tab: 'one' })
      expect(tab.status).toBe(200)
      await run(t, 'BEGIN; SELECT 1', { tab: 'two' })
      expect(await connectionsOf(app)).toBeGreaterThanOrEqual(2)
      expect((await t.post('/api/auth/logout')).json).toMatchObject({ ok: true })
      expect(await until(async () => (await connectionsOf(app)) === 0, 10_000)).toBe(true)
    } finally {
      await t.close()
    }
  })

  const logoutWhileRunning = async () => {
    const app = unique('app')
    const t = pgApp(pgConfig({ application_name: app }))
    try {
      await t.loginAs('super')
      const slow = run(t, 'SELECT pg_sleep(12)', { tab: 'three' })
      const running = async () =>
        (
          await admin(
            "SELECT count(*)::text FROM pg_stat_activity WHERE application_name = $1 AND query LIKE '%pg_sleep(12)%'",
            [app],
          )
        )[0]?.[0]
      expect(await until(async () => (await running()) === '1')).toBe(true)
      const started = Date.now()
      expect((await t.post('/api/auth/logout')).json).toMatchObject({ ok: true })
      const answer = await slow
      return {
        answer,
        ms: Date.now() - started,
        endedInTime: await until(async () => (await running()) === '0', 4000),
      }
    } finally {
      await t.close()
    }
  }

  it('answers the request of a statement still running, with an error and nothing of a result', async () => {
    const { answer, ms } = await logoutWhileRunning()
    expect(ms).toBeLessThan(8000)
    expect(answer.status).toBe(200)
    expect(answer.json.statements[0].error).not.toBeNull()
    expect(answer.json.statements[0].rows).toEqual([])
  })

  // DEFECT S-01 (medium): the logout destroys the socket of a console tab whose statement is still
  // running, without a cancel request. The backend goes on executing the statement (and holds its
  // locks, memory and a connection slot) until the statement ends by itself: a login can leave any
  // number of never-ending statements behind, and logging out does not stop a runaway statement.
  // Fix: ConsoleSessions.dropLogin (engines/console-sessions.ts) calls the session's cancel() for
  // every tab in `running` before close(), as execute/cancel does; the same for dropSession.
  it.fails('cancels the statement of a tab that is still running', async () => {
    const { endedInTime } = await logoutWhileRunning()
    expect(endedInTime).toBe(true)
  })
})

describe('a capability the role does not have', () => {
  it('closes the route and its siblings: preview, apply and the read are refused alike', async () => {
    const pairs: [string, Json][] = [
      ['/api/servers/1/accounts/changes/preview', { change: { kind: 'create', name: 'sec_escalate' } }],
      ['/api/servers/1/accounts/changes', { change: { kind: 'create', name: 'sec_escalate' } }],
      ['/api/servers/1/settings', { name: 'work_mem', value: '8MB', scope: { level: 'system' } }],
      ['/api/servers/1/settings/preview', { name: 'work_mem', value: '8MB', scope: { level: 'system' } }],
      ['/api/servers/1/settings/reload', {}],
    ]
    for (const [path, body] of pairs) {
      const r = await plain.post(path, body)
      expect([path, r.status >= 400 && r.status < 500]).toEqual([path, true])
    }
    expect((await admin("SELECT count(*)::text FROM pg_roles WHERE rolname = 'sec_escalate'"))[0]?.[0]).toBe(
      '0',
    )
    expect((await admin('SHOW work_mem'))[0]?.[0]).not.toBe('8MB')
    // the route with a namespace in front is the same route
    const viaDb = await plain.post(`${dbPath}/settings`, {
      name: 'work_mem',
      value: '8MB',
      scope: { level: 'system' },
    })
    expect(viaDb.status).toBeGreaterThanOrEqual(400)
    expect(viaDb.status).toBeLessThan(500)
  })

  it('the backend of another role is neither cancelled nor terminated', async () => {
    const pid = (await run(a, 'SELECT pg_backend_pid()', { tab: 'victim' })).json.statements[0]
      .rows[0][0] as number
    for (const action of ['cancel', 'terminate']) {
      const r = await plain.post(`/api/servers/1/activity/${action}`, { id: String(pid) })
      expect([action, r.status >= 400 && r.status < 500]).toEqual([action, true])
    }
    // ids that are no backend ids never reach the server as SQL
    for (const id of [
      '1; SELECT pg_terminate_backend(pid) FROM pg_stat_activity',
      '-1',
      '1e3',
      ' 1',
      '0x10',
      '99999999999999999999',
    ]) {
      const r = await a.post('/api/servers/1/activity/terminate', { id })
      expect([id, r.status >= 400 && r.status < 500]).toEqual([id, true])
    }
    const again = await run(a, 'SELECT pg_backend_pid()', { tab: 'victim' })
    expect(again.json.statements[0].rows[0][0]).toBe(pid)
    await a.post('/api/servers/1/execute/close', { tab: 'victim' })
  })
})
