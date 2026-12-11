import { afterEach, describe, expect, it } from 'vitest'
import { PG_ROLES } from '../../../../tests/pg/support/target.ts'
import { signonPagePath } from '../../src/auth/signon-context.ts'
import {
  createSignonHelper,
  postgresqlProvisioning,
  signonServers,
} from '../../src/auth/signon-provisioning.ts'
import { encodeSignonSession } from '../../src/auth/signon.ts'
import { PG, type PgApp, SECRET, admin, connectionsOf, pgApp, pgConfig, unique, until } from './support.ts'

/**
 * Logging in to a PostgreSQL server with each auth type, the rules that run before and after the
 * connection, and what a login leaves behind when it ends.
 */
let t: PgApp | undefined
afterEach(async () => {
  await t?.close()
  t = undefined
})

const basic = (u: string, p: string) => ({
  authorization: `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`,
})

describe('cookie auth on a PostgreSQL server', () => {
  it('lists the server with its engine and logs in', async () => {
    t = pgApp(pgConfig({ verbose: 'Warehouse' }))
    const state = await t.get('/api/auth/state')
    expect(state.json.servers).toEqual([
      {
        index: 1,
        label: 'Warehouse',
        authType: 'cookie',
        mysqlPages: false,
        engine: { id: 'postgresql', label: 'PostgreSQL' },
      },
    ])
    const r = await t.loginAs('test')
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ ok: true, server: 1, twoFactorRequired: false })
    expect((await t.get('/api/auth/state')).json).toMatchObject({ authenticated: true, user: 'bma_test' })
    const scope = await t.get('/api/servers/1')
    expect(scope.status).toBe(200)
    expect(scope.json).toMatchObject({
      index: 1,
      engine: 'postgresql',
      flavor: 'postgresql',
      isMariaDb: false,
      namespaceLevels: ['database', 'schema'],
      neutral: { label: 'PostgreSQL', user: 'bma_test', definitions: true },
    })
    expect(scope.json.versionInt).toBeGreaterThanOrEqual(PG.major * 10000)
    expect(String(scope.json.version)).toMatch(new RegExp(`^${PG.major}\\.`))
  })

  it("shows the server's own refusal, or hides it with hide_connection_errors", async () => {
    t = pgApp()
    await t.get('/api/auth/state')
    const bad = await t.post('/api/auth/login', { server: 1, username: 'bma_test', password: 'wrong' })
    expect(bad.status).toBe(403)
    expect(bad.json.error).toMatchObject({
      code: 'FORBIDDEN',
      message: '28P01: password authentication failed for user "bma_test"',
    })
    expect((await t.get('/api/servers/1')).status).toBe(401)
    await t.close()

    t = pgApp(pgConfig({ hide_connection_errors: true }))
    await t.get('/api/auth/state')
    const hidden = await t.post('/api/auth/login', { server: 1, username: 'bma_test', password: 'wrong' })
    expect(hidden.status).toBe(403)
    expect((hidden.json.error as { message: string }).message).toBe('Cannot log in to the database server.')
  })

  it('a server that does not answer is a login failure, not a crash', async () => {
    t = pgApp(pgConfig({ port: 1 }))
    await t.get('/api/auth/state')
    const r = await t.post('/api/auth/login', { server: 1, username: 'bma_test', password: 'bma_test' })
    expect(r.status).toBe(403)
    expect((r.json.error as { code: string }).code).toBe('FORBIDDEN')
    expect((r.json.error as { message: string }).message).toMatch(/ECONNREFUSED|connect|refused/i)
  })

  it('AllowNoPassword and AllowRoot: the postgres role and any superuser', async () => {
    const su = unique('su')
    await admin(`CREATE ROLE ${su} LOGIN SUPERUSER PASSWORD 'pw-${su}'`)
    try {
      t = pgApp(pgConfig({ AllowRoot: false }))
      await t.get('/api/auth/state')
      const empty = await t.post('/api/auth/login', { server: 1, username: 'bma_test', password: '' })
      expect(empty.status).toBe(403)
      expect((empty.json.error as { message: string }).message).toContain('AllowNoPassword')
      const root = await t.post('/api/auth/login', { server: 1, username: 'postgres', password: 'postgres' })
      expect(root.status).toBe(403)
      expect((root.json.error as { message: string }).message).toBe('Access denied!')
      // a superuser under another name is found out once the connection says so
      const other = await t.post('/api/auth/login', { server: 1, username: su, password: `pw-${su}` })
      expect(other.status).toBe(403)
      expect((other.json.error as { message: string }).message).toBe('Access denied!')
      expect((await t.get('/api/auth/state')).json.authenticated).toBe(false)
      // an ordinary role is let in
      expect((await t.loginAs('test')).status).toBe(200)
      await t.close()

      t = pgApp()
      expect((await t.loginAs('super')).status).toBe(200)
    } finally {
      await admin(`DROP ROLE IF EXISTS ${su}`)
    }
  })

  it('logout ends the connections of the login; the session is refused afterwards', async () => {
    const app = unique('app')
    t = pgApp(pgConfig({ application_name: app }))
    await t.loginAs('test')
    expect((await t.get('/api/servers/1/tree')).status).toBe(200)
    expect(await connectionsOf(app)).toBeGreaterThan(0)
    const out = await t.post('/api/auth/logout')
    expect(out.json).toMatchObject({ ok: true })
    expect(await until(async () => (await connectionsOf(app)) === 0)).toBe(true)
    expect((await t.get('/api/servers/1')).status).toBe(401)
  })

  it('the MySQL pages and the agent API answer UNSUPPORTED, never a crash', async () => {
    t = pgApp(pgConfig({}, { AgentApi: true }))
    await t.loginAs('test')
    for (const path of [
      '/api/servers/1/home',
      '/api/servers/1/navigation/tree',
      '/api/servers/1/preferences',
      '/api/servers/1/databases/postgres',
      '/api/servers/1/databases/postgres/tables/t/capabilities',
      // `status` itself is a route of the neutral API on this server; the MySQL pages below it are not
      '/api/servers/1/status/queries',
      '/api/servers/1/variables',
    ]) {
      const r = await t.get(path)
      expect([path, r.status, (r.json.error as { code: string }).code]).toEqual([path, 404, 'UNSUPPORTED'])
    }
    const post = await t.post('/api/servers/1/query', { sql: 'select 1' })
    expect([post.status, (post.json.error as { code: string }).code]).toEqual([404, 'UNSUPPORTED'])
    const agent = await t.get('/api/agent/v1/servers/1/databases', basic('bma_test', 'bma_test'))
    expect(agent.status).toBe(404)
    expect((agent.json.error as { code: string }).code).toBe('UNSUPPORTED')
    // and says where a client of this server goes instead
    expect((agent.json.error as { message: string }).message).toContain('/api/servers/1')
  })
})

describe('the other auth types on a PostgreSQL server', () => {
  it('config: the configured role logs in without a form', async () => {
    t = pgApp(pgConfig({ auth_type: 'config', user: 'bma_test', password: 'bma_test' }))
    const scope = await t.get('/api/servers/1')
    expect(scope.status).toBe(200)
    expect(scope.json.neutral).toMatchObject({ user: 'bma_test' })
    expect((await t.get('/api/auth/state')).json).toMatchObject({ authenticated: true, authType: 'config' })
  })

  it('config: a refused login shows the server error and neutral advice', async () => {
    t = pgApp(pgConfig({ auth_type: 'config', user: 'bma_test', password: 'bad' }))
    t.deps.configFile = '/etc/bettermyadmin.config.json'
    const s = await t.get('/api/auth/state')
    expect(s.json.authenticated).toBe(false)
    const failure = s.json.failure as { kind: string; errors: string[]; notice: string | null }
    expect(failure.kind).toBe('config')
    expect(failure.errors[0]).toBe('28P01: password authentication failed for user "bma_test"')
    expect(failure.errors[1]).toMatch(/^The database server rejected the connection\./)
    expect(failure.errors.join(' ')).not.toContain('MySQL')
    expect((await t.get('/api/servers/1')).status).toBe(401)
  })

  it('http: Basic credentials log in on a page load', async () => {
    t = pgApp(pgConfig({ auth_type: 'http' }))
    expect((await t.get('/')).status).toBe(401)
    expect((await t.get('/s/1/', basic('bma_test', 'bad'))).status).toBe(401)
    const ok = await t.get('/s/1/', basic('bma_test', 'bma_test'))
    expect(ok.status).toBe(404) // past the gate (no SPA in the in-process app)
    expect((await t.get('/api/auth/state')).json).toMatchObject({ authenticated: true, user: 'bma_test' })
    expect((await t.get('/api/servers/1/tree')).status).toBe(200)
  })

  it('signon: the SignonSession of another application logs in', async () => {
    t = pgApp(
      pgConfig({
        auth_type: 'signon',
        SignonSession: 'SignonSession',
        SignonURL: 'https://sso.example/login',
      }),
    )
    const r = await t.get('/')
    expect(r.status).toBe(302)
    expect(r.res.headers.get('location')).toBe('https://sso.example/login')
    t.jar.set(
      'SignonSession',
      encodeSignonSession(SECRET, {
        PMA_single_signon_user: 'bma_test',
        PMA_single_signon_password: 'bma_test',
      }),
    )
    expect((await t.get('/s/1/')).status).toBe(404)
    expect((await t.get('/api/auth/state')).json).toMatchObject({ authenticated: true, user: 'bma_test' })
    expect((await t.get('/api/servers/1')).json).toMatchObject({ engine: 'postgresql' })
    const out = await t.post('/api/auth/logout')
    expect(out.json.logoutUrl).toBe('https://sso.example/login')
  })

  it('signon: the helper makes the login on the PostgreSQL server of the configuration', async () => {
    const name = unique('sso')
    const cfg = pgConfig({
      auth_type: 'signon',
      SignonSession: 'SignonPg',
      SignonURL: '/signon',
      verbose: 'Warehouse',
    })
    const engines = { postgresql: postgresqlProvisioning() }
    const servers = signonServers(cfg, '/signon', signonPagePath, engines)
    expect(
      servers.map(({ index, name: n, engine, canProvision }) => ({ index, n, engine, canProvision })),
    ).toEqual([{ index: 1, n: 'Warehouse', engine: 'postgresql', canProvision: true }])
    const helper = createSignonHelper({ cfg, engines }, servers, {
      clientIp: '203.0.113.9',
      peerIp: '203.0.113.9',
      defaultServer: 1,
      base: '/signon',
      returnTo: '/',
    })
    const creator = { user: PG_ROLES.managed.user, password: PG_ROLES.managed.password }
    try {
      const made = await helper.ensureLogin({ admin: creator, login: { name, password: 'first-Password-1' } })
      expect(made).toMatchObject({ created: true, outcome: 'created' })
      const again = await helper.ensureLogin({
        admin: creator,
        login: { name, password: 'second-Password-2' },
      })
      expect(again.created).toBe(false)
      // the login that was made signs on through the page gate
      t = pgApp(cfg)
      t.jar.set(
        'SignonPg',
        encodeSignonSession(SECRET, {
          PMA_single_signon_user: name,
          PMA_single_signon_password: 'second-Password-2',
        }),
      )
      await t.get('/s/1/')
      expect((await t.get('/api/auth/state')).json).toMatchObject({ authenticated: true, user: name })
      expect((await t.get('/api/servers/1')).json.neutral).toMatchObject({ user: name })
      // a role without attributes: it may not make logins itself
      expect((await t.get('/api/servers/1')).json.caps).not.toContain('signon.provision')
      await t.close()
      t = undefined
      const locked = await helper.lockLogin({ admin: creator, name })
      expect(locked.changed).toBe(true)
    } finally {
      await admin(`DROP ROLE IF EXISTS ${name}`)
    }
  })

  it('signon: a machine client signs on at the page with its bearer token and works through the neutral API', async () => {
    const client = unique('job')
    const cfg = pgConfig({ auth_type: 'signon', SignonSession: 'SignonPg', SignonURL: '/signon' })
    const engines = { postgresql: postgresqlProvisioning() }
    const helper = createSignonHelper(
      { cfg, engines },
      signonServers(cfg, '/signon', signonPagePath, engines),
      {
        clientIp: '203.0.113.9',
        peerIp: '203.0.113.9',
        defaultServer: 1,
        base: '/signon',
        returnTo: '/s/1/',
      },
    )
    // stands for signon.sources.oidc({ bearer: true }): the token's client is a service identity
    const bearer = {
      id: 'oidc',
      identify: async (request: Request) => {
        const token = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')?.[1]
        return token === undefined
          ? null
          : { subject: token, kind: 'service' as const, verified: true, source: 'oidc' }
      },
    }
    const opts = {
      sources: [bearer],
      gate: helper.gates.allowClients([client]),
      policy: helper.policies.hmac({ secret: 'h'.repeat(32) }),
      admin: { user: PG_ROLES.managed.user, password: PG_ROLES.managed.password },
    }
    const at = (token: string) =>
      new Request('https://db.example/signon/?server=1', { headers: { authorization: `Bearer ${token}` } })
    let login = ''
    try {
      expect((await helper.page(at('somebody-else'), opts)).status).toBe(403)
      const res = await helper.page(at(client), opts)
      expect(res.status).toBe(302)
      const [name, value] = (res.headers.getSetCookie()[0] as string).split(';')[0]?.split('=') ?? []
      expect(name).toBe('SignonPg')
      t = pgApp(cfg)
      t.jar.set('SignonPg', decodeURIComponent(value ?? ''))
      await t.get('/s/1/')
      const state = (await t.get('/api/auth/state')).json
      login = state.user as string
      expect(state.authenticated).toBe(true)
      expect(login.startsWith('svc-')).toBe(true)
      expect((await t.get('/api/servers/1')).json).toMatchObject({
        engine: 'postgresql',
        neutral: { user: login },
      })
    } finally {
      if (login.startsWith('svc-')) await admin(`DROP ROLE IF EXISTS "${login}"`)
    }
  })
})
