import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveConfig } from '@bettermyadmin/config'
import mysql from 'mysql2/promise'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { PG_ROLES } from '../../../../tests/pg/support/target.ts'
import { MYSQL, testApp } from '../support/app.ts'
import { type Json, PG, SECRET, admin } from './support.ts'

/**
 * One sign-on, several servers: a person who signed on to one server and chooses another in the
 * interface is not asked again. A MySQL and a PostgreSQL server share one SignonPage whose
 * identity comes with every request (a header, as behind an identity-aware proxy); the API of the
 * server without a session says where to sign on, and the page signs on and comes back to the
 * address it is given. Needs a MySQL server next to the PostgreSQL one; skipped without.
 */
const HEADER = { 'x-test-identity': `switch-${process.pid}@example.com` }

let dir: string
let page: string
let mysqlUp = false
const made = { mysql: new Set<string>(), pg: new Set<string>() }
let t: ReturnType<typeof testApp> | undefined

const config = () =>
  resolveConfig({
    blowfish_secret: SECRET,
    DataDir: '',
    Servers: [
      {
        host: MYSQL.host,
        port: MYSQL.port,
        auth_type: 'signon',
        SignonSession: 'SsoMysql',
        SignonURL: '/signon',
        SignonPage: page,
        verbose: 'Shop',
      },
      {
        host: PG.host,
        port: PG.port,
        engine: 'postgresql',
        auth_type: 'signon',
        SignonSession: 'SsoPg',
        SignonURL: '/signon',
        SignonPage: page,
        verbose: 'Warehouse',
      },
    ],
  })

beforeAll(async () => {
  mkdirSync(join(process.cwd(), '.data'), { recursive: true })
  dir = mkdtempSync(join(process.cwd(), '.data', 'signon-switch-'))
  page = join(dir, 'signon-page.mjs')
  // the module holds configuration only: who the request is, what the login is called, who makes it
  writeFileSync(
    page,
    `const source = {
      id: 'test-header',
      identify: async (request) => {
        const who = request.headers.get('x-test-identity')
        return who === null ? null : { subject: who, email: who, kind: 'user', verified: true, source: 'test-header' }
      },
    }
    const ADMINS = ${JSON.stringify({
      mysql: { user: MYSQL.user, password: MYSQL.password },
      postgresql: { user: PG_ROLES.managed.user, password: PG_ROLES.managed.password },
    })}
    export default (request, ctx) =>
      ctx.signon.page(request, {
        sources: [source],
        policy: ctx.signon.policies.hmac({ secret: 'switch-secret-switch-secret-0123' }),
        admin: (server) => ADMINS[server.engine],
        reuse: true,
      })\n`,
  )
  try {
    const conn = await mysql.createConnection({ ...MYSQL, connectTimeout: 2000 })
    await conn.end()
    mysqlUp = true
  } catch {
    mysqlUp = false
  }
})
afterEach(async () => {
  await t?.deps.engines.closeAll()
  await t?.close()
  t = undefined
})
afterAll(async () => {
  rmSync(dir, { recursive: true, force: true })
  for (const name of made.pg)
    await admin(`DROP ROLE IF EXISTS "${name.replaceAll('"', '""')}"`).catch(() => {})
  if (mysqlUp && made.mysql.size > 0) {
    const conn = await mysql.createConnection(MYSQL)
    for (const name of made.mysql) await conn.query('DROP USER IF EXISTS ?@?', [name, '%']).catch(() => {})
    await conn.end()
  }
})

const location = (r: { res: Response }) => r.res.headers.get('location')
const get = (path: string, headers: Record<string, string> = HEADER) =>
  (t as ReturnType<typeof testApp>).req('GET', path, undefined, headers)

/** A page load of a server through the gate and the sign-on page, as a browser follows it. */
async function open(path: string): Promise<void> {
  const gate = await get(path)
  expect(gate.status).toBe(302)
  const signon = await get(location(gate) as string)
  expect(signon.status, signon.text).toBe(302)
  expect(location(signon)).toBe(path)
  expect((await get(path)).status).not.toBe(302)
}

async function user(server: number): Promise<string> {
  const r = await get(`/api/servers/${server}`)
  expect(r.status, JSON.stringify(r.json)).toBe(200)
  const json = r.json as Json
  const name = server === 1 ? (json.capabilities.currentUser[0] as string) : (json.neutral.user as string)
  ;(server === 1 ? made.mysql : made.pg).add(name)
  return name
}

describe('choosing another server under one sign-on', () => {
  it('the API of a server without a session says where to sign on', async () => {
    t = testApp(config())
    const pg = await get('/api/servers/2')
    expect(pg.status).toBe(401)
    expect((pg.json as Json).error).toMatchObject({
      code: 'AUTH_REQUIRED',
      signon: { url: '/signon?server=2', returnParam: 'return' },
    })
    const my = await get('/api/servers/1/databases')
    expect((my.json as Json).error.signon).toEqual({ url: '/signon?server=1', returnParam: 'return' })
    // the state of the session says the same for its current server
    const state = await get('/api/auth/state')
    expect((state.json as Json).failure).toMatchObject({ kind: 'reload', signon: { returnParam: 'return' } })
    // another application's login page is given as configured, and takes no return address
    await t.close()
    const cfg = config()
    t = testApp(
      resolveConfig({
        blowfish_secret: SECRET,
        DataDir: '',
        Servers: [{ ...cfg.Servers['2'], SignonPage: '', SignonURL: 'https://sso.example/login?app=db' }],
      }),
    )
    const other = await get('/api/servers/1')
    expect((other.json as Json).error.signon).toEqual({
      url: 'https://sso.example/login?app=db',
      returnParam: null,
    })
  })

  it('the page comes back to a path of this host and to nothing else', async () => {
    t = testApp(config())
    const back = async (value: string) =>
      location(await get(`/signon?server=2&return=${encodeURIComponent(value)}`))
    expect(await back('/s/2/db/postgres/structure?x=1')).toBe('/s/2/db/postgres/structure?x=1')
    made.pg.add(await user(2).catch(() => ''))
    for (const evil of [
      '//evil.example/',
      'https://evil.example/',
      '/\\evil.example',
      'javascript:alert(1)',
      'evil.example',
      '/signon?server=1',
      '/signon/callback',
    ]) {
      // signed on already: the page only sends the browser on
      expect(await back(evil), evil).toBe('/')
    }
  })

  it('MySQL first, then PostgreSQL: one request to the page, no question', async () => {
    if (!mysqlUp) return
    t = testApp(config())
    await open('/s/1/')
    const first = await user(1)
    // the user picks the other server: its API has no session yet
    const denied = await get('/api/servers/2')
    expect(denied.status).toBe(401)
    const entry = (denied.json as Json).error.signon as { url: string; returnParam: string }
    const target = '/s/2/db/postgres/structure'
    const signon = await get(`${entry.url}&${entry.returnParam}=${encodeURIComponent(target)}`)
    expect(signon.status).toBe(302)
    expect(location(signon)).toBe(target)
    expect(t.jar.get('SsoPg') ?? '').not.toBe('')
    expect((await get(target)).status).not.toBe(302)
    const second = await user(2)
    expect(second).not.toBe('')
    expect((await get('/api/servers/2')).json).toMatchObject({ engine: 'postgresql' })
    // the first server's session is still there: going back asks nothing either
    expect(await user(1)).toBe(first)
    expect((await get('/api/auth/state')).json).toMatchObject({ authenticated: true })
  })

  it('PostgreSQL first, then MySQL', async () => {
    if (!mysqlUp) return
    t = testApp(config())
    await open('/s/2/')
    const first = await user(2)
    const denied = await get('/api/servers/1')
    expect(denied.status).toBe(401)
    const entry = (denied.json as Json).error.signon as { url: string; returnParam: string }
    const signon = await get(`${entry.url}&${entry.returnParam}=${encodeURIComponent('/s/1/sql')}`)
    expect(signon.status).toBe(302)
    expect(location(signon)).toBe('/s/1/sql')
    expect((await get('/s/1/sql')).status).not.toBe(302)
    expect(await user(1)).not.toBe('')
    expect(await user(2)).toBe(first)
  })

  it('without an identity the page asks, and remembers where to come back to', async () => {
    t = testApp(config())
    const asked = await get('/signon?server=2&return=%2Fs%2F2%2Fsql', {})
    expect(asked.status).toBe(401)
    expect(t.jar.get('bma_signon_return')).toBe(encodeURIComponent('/s/2/sql'))
    // the request that carries the identity completes it and comes back there
    const done = await get('/signon?server=2')
    expect(done.status).toBe(302)
    expect(location(done)).toBe('/s/2/sql')
    made.pg.add(await user(2).catch(() => ''))
  })
})
