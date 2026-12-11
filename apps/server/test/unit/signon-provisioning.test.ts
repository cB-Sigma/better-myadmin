import type { Identity, ProvisionLogin, Session } from '@bettermyadmin/engine-api/server'
import { describe, expect, it } from 'vitest'
import { type AppIdentitySource, IdentityRejected } from '../../src/auth/identity/index.ts'
import { signonPagePath } from '../../src/auth/signon-context.ts'
import {
  type AccessGate,
  type EngineProvisioning,
  SignonState,
  createSignonHelper,
  signonServers,
} from '../../src/auth/signon-provisioning.ts'
import { decodeSignonSession, encodeSignonSession, signonExpired } from '../../src/auth/signon.ts'
import type { AppConfig, ServerConfig } from '../../src/config.ts'

const NOW = 1_800_000_000_000
const SECRET = 'unit-test-blowfish-secret-0123456789'

const srv = (extra: Partial<ServerConfig>): ServerConfig =>
  ({
    auth_type: 'signon',
    engine: 'mysql',
    host: 'db1.internal',
    verbose: '',
    SignonURL: '/signon/',
    SignonPage: './signon.mjs',
    SignonSession: 'SignonSession',
    SignonCookieParams: { lifetime: 0, path: '/', domain: '', secure: true, httponly: true, samesite: 'Lax' },
    ...extra,
  }) as ServerConfig

/** An engine that records what it was asked instead of talking to a server. */
function fakeEngine(maxName = 32, flavor = 'mysql') {
  const log: string[] = []
  const logins = new Map<string, string>()
  const locked = new Set<string>()
  const session = { identity: { flavor } } as Session
  const engine: EngineProvisioning = {
    provisioner: {
      loginName: (identity, server) => {
        const max = server?.flavor === 'mariadb' ? 80 : maxName
        return identity.length > max ? { name: identity.slice(0, max) } : { name: identity }
      },
      async ensureLogin(_s, login: ProvisionLogin) {
        log.push(`ensure ${login.name}@${login.host ?? '-'}`)
        if (login.name === 'broken@example.com') throw new Error('CREATE USER failed')
        const before = logins.get(login.name)
        logins.set(login.name, login.password)
        const created = before === undefined
        const passwordChanged = before !== login.password
        return {
          created,
          passwordChanged,
          outcome: created ? 'created' : passwordChanged ? 'updated' : 'unchanged',
        }
      },
      async lockLogin(_s, name) {
        log.push(`lock ${name}`)
        const changed = !locked.has(name)
        locked.add(name)
        return { changed, terminated: 2 }
      },
      async unlockLogin(_s, name) {
        log.push(`unlock ${name}`)
        return { changed: locked.delete(name) }
      },
    },
    async open(server, index, admin) {
      log.push(`open ${index} ${server.host} as ${admin.user}`)
      return { session, close: async () => void log.push(`close ${index}`) }
    },
  }
  return { engine, log, logins }
}

const person: Identity = {
  subject: 'u-123',
  email: 'ada@example.com',
  displayName: 'Ada Lovelace',
  groups: ['dba'],
  kind: 'person',
  verified: true,
  source: 'fixed',
}
const fixed = (identity: Identity | null | Error): AppIdentitySource => ({
  id: 'fixed',
  async identify() {
    if (identity instanceof Error) throw identity
    return identity
  },
})

function setup(
  opts: { servers?: Record<string, ServerConfig>; defaultServer?: number; returnTo?: string } = {},
) {
  const mysql = fakeEngine()
  const postgresql = fakeEngine(63)
  const cfg = {
    blowfish_secret: SECRET,
    Servers: opts.servers ?? {
      '1': srv({}),
      '2': srv({
        host: 'pg1.internal',
        verbose: 'Warehouse',
        engine: 'postgresql' as never,
        SignonSession: 'SignonPg',
      }),
      '3': srv({ host: 'elsewhere', SignonURL: '/other/' }),
      '4': srv({ host: 'cookie-server', auth_type: 'cookie' }),
      '5': srv({ host: 'mongo1', engine: 'mongodb' as never, SignonSession: 'SignonMongo' }),
    },
  } as unknown as AppConfig
  const engines = { mysql: mysql.engine, postgresql: postgresql.engine }
  const state = new SignonState()
  const helper = createSignonHelper(
    { cfg, engines, now: () => NOW },
    signonServers(cfg, '/signon', signonPagePath, engines),
    {
      clientIp: '203.0.113.9',
      peerIp: '10.0.0.2',
      defaultServer: opts.defaultServer ?? 1,
      base: '/signon',
      returnTo: opts.returnTo ?? '/s/1/db/shop',
    },
    state,
  )
  return { helper, mysql, postgresql, cfg, state }
}

const admin = { user: 'creator', password: 'creator-secret' }
const get = (path = '/signon/', headers: Record<string, string> = {}) =>
  new Request(`https://db.example${path}`, { headers })
const cookiesOf = (res: Response) => res.headers.getSetCookie()

describe('the servers of a sign-on page', () => {
  it('are the signon servers that share its path, with what their engine can do', () => {
    expect(setup().helper.servers).toEqual([
      { index: 1, name: 'db1.internal', engine: 'mysql', canProvision: true },
      { index: 2, name: 'Warehouse', engine: 'postgresql', canProvision: true },
      { index: 5, name: 'mongo1', engine: 'mongodb', canProvision: false },
    ])
  })
})

describe('signOn', () => {
  it('runs source, policy and the provisioner of the server, and returns the SignonSession', async () => {
    const { helper, mysql } = setup()
    const policy = helper.policies.legacy({ salt: 's3cr3t-salt', suffix: '!Aa1', host: '10.%' })
    const r = await helper.signOn(get(), { sources: fixed(person), policy, admin })
    expect(r).toMatchObject({
      status: 'ok',
      server: 1,
      identity: person,
      credentials: { user: 'ada@example.com', password: 'ee0dfcb5888891d4bd8c195bf2eb!Aa1' },
      data: {
        PMA_single_signon_user: 'ada@example.com',
        PMA_single_signon_password: 'ee0dfcb5888891d4bd8c195bf2eb!Aa1',
        PMA_single_signon_cfgupdate: { verbose: 'Ada Lovelace' },
      },
      expiresAt: null,
      provisioned: { created: true, passwordChanged: true, outcome: 'created' },
    })
    expect(mysql.log).toEqual(['open 1 db1.internal as creator', 'ensure ada@example.com@10.%', 'close 1'])
    if (r?.status !== 'ok') throw new Error('not ok')
    // exactly the keys phpMyAdmin's signon session has: nothing added without a gate
    expect(Object.keys(r.data)).toEqual([
      'PMA_single_signon_user',
      'PMA_single_signon_password',
      'PMA_single_signon_cfgupdate',
    ])
    const [pair, ...attrs] = r.cookie.split('; ')
    expect(attrs).toEqual(['Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax'])
    expect(
      decodeSignonSession(SECRET, decodeURIComponent((pair as string).replace('SignonSession=', ''))),
    ).toEqual(r.data)
  })

  it('selects the server by option, then ?server=N, then the page default', async () => {
    const { helper, mysql, postgresql } = setup()
    const opts = {
      sources: [fixed(null), fixed(person)],
      policy: helper.policies.hmac({ secret: 'k'.repeat(32) }),
      admin: (s: { engine: string }) => ({ user: `creator-${s.engine}`, password: 'x' }),
    }
    const pg = await helper.signOn(get('/signon/?server=2'), opts)
    expect(pg).toMatchObject({ status: 'ok', server: 2 })
    expect(postgresql.log[0]).toBe('open 2 pg1.internal as creator-postgresql')
    expect((pg as { cookie: string }).cookie.startsWith('SignonPg=')).toBe(true)
    expect(await helper.signOn(get('/signon/?server=2'), { ...opts, server: 1 })).toMatchObject({ server: 1 })
    expect(mysql.log[0]).toBe('open 1 db1.internal as creator-mysql')
    // a password per server
    expect((pg as { credentials: { password: string } }).credentials.password).toHaveLength(43)
    // not a server of this page, and an engine without a provisioner
    await expect(helper.signOn(get('/signon/?server=3'), opts)).rejects.toThrow(
      /not a sign-on server of this page/,
    )
    await expect(helper.signOn(get('/signon/?server=4'), opts)).rejects.toThrow(/not a sign-on server/)
    await expect(helper.signOn(get('/signon/?server=5'), opts)).rejects.toThrow(/cannot create logins/)
  })

  it('fits the name to the engine of the server', async () => {
    const { helper } = setup()
    const long = { ...person, email: `${'a'.repeat(40)}@example.com` }
    const policy = helper.policies.legacy({ salt: 's' })
    const on = async (server: number) =>
      (
        (await helper.signOn(get(), { server, sources: fixed(long), policy, admin })) as {
          credentials: { user: string }
        }
      ).credentials.user
    expect(await on(1)).toHaveLength(32)
    expect(await on(2)).toBe(long.email)
    expect(helper.loginName('x'.repeat(70), 2)).toHaveLength(63)
  })

  it('names the login by the flavour the creator session reports: 80 characters on MariaDB', async () => {
    const maria = fakeEngine(32, 'mariadb')
    const cfg = { blowfish_secret: SECRET, Servers: { '1': srv({}) } } as unknown as AppConfig
    const engines = { mysql: maria.engine }
    const state = new SignonState()
    const helper = createSignonHelper(
      { cfg, engines, now: () => NOW },
      signonServers(cfg, '/signon', signonPagePath, engines),
      { clientIp: '203.0.113.9', defaultServer: 1, base: '/signon', returnTo: '/' },
      state,
    )
    const long = { ...person, email: `${'a'.repeat(40)}@example.com` }
    const policy = helper.policies.legacy({ salt: 's' })
    // nothing is known of the server yet: MySQL's limit
    expect(helper.loginName(long.email)).toHaveLength(32)
    const first = await helper.signOn(get(), { sources: fixed(long), policy, admin, reuse: true })
    expect(first).toMatchObject({ status: 'ok', credentials: { user: long.email } })
    // one connection: the login was named inside it, once the flavour was known
    expect(maria.log).toEqual(['open 1 db1.internal as creator', `ensure ${long.email}@-`, 'close 1'])
    expect(state.flavors.get(1)).toBe('mariadb')
    expect(helper.loginName(long.email)).toBe(long.email)
    // the next sign-on names it before connecting, and reuses the login that was made
    const again = await helper.signOn(get(), { sources: fixed(long), policy, admin, reuse: true })
    expect(again).toMatchObject({ status: 'ok', provisioned: 'cached' })
    expect(maria.log).toHaveLength(3)
  })

  it('returns null without an identity, and skips unverified ones when asked', async () => {
    const { helper, mysql } = setup()
    const policy = helper.policies.legacy({ salt: 's' })
    expect(await helper.signOn(get(), { sources: fixed(null), policy, admin })).toBeNull()
    expect(
      await helper.signOn(get(), {
        sources: fixed({ ...person, verified: false }),
        policy,
        admin,
        requireVerified: true,
      }),
    ).toBeNull()
    await expect(
      helper.signOn(get(), { sources: fixed(new IdentityRejected('fixed', 'forged')), policy, admin }),
    ).rejects.toBeInstanceOf(IdentityRejected)
    expect(mysql.log).toEqual([])
  })

  it('asks the gate before any login is made, and caps the cookie by the grant', async () => {
    const { helper, mysql } = setup()
    const policy = helper.policies.legacy({ salt: 's' })
    const seen: unknown[] = []
    const gate =
      (decision: Awaited<ReturnType<AccessGate>>): AccessGate =>
      (identity, server) => {
        seen.push([identity.subject, identity.groups, server])
        return decision
      }
    const base = { sources: fixed(person), policy, admin }
    expect(await helper.signOn(get(), { ...base, gate: gate({ allow: false }) })).toEqual({
      status: 'denied',
      identity: person,
      server: 1,
      message: 'You have no access to this server.',
    })
    expect(
      await helper.signOn(get(), {
        ...base,
        gate: gate({ allow: false, pending: true, message: 'Waiting for Grace.' }),
      }),
    ).toMatchObject({
      status: 'pending',
      message: 'Waiting for Grace.',
    })
    expect(
      await helper.signOn(get(), { ...base, gate: gate({ allow: true, until: new Date(NOW - 1) }) }),
    ).toMatchObject({ status: 'denied' })
    expect(mysql.log).toEqual([])
    expect(seen[0]).toEqual(['u-123', ['dba'], { index: 1, name: 'db1.internal', engine: 'mysql' }])

    const until = new Date(NOW + 6 * 3600_000)
    const r = await helper.signOn(get(), { ...base, gate: gate({ allow: true, until }) })
    if (r?.status !== 'ok') throw new Error('not ok')
    expect(r.expiresAt).toEqual(until)
    expect(r.data.BMA_signon_expires).toBe(NOW / 1000 + 21600)
    expect(r.cookie).toContain('; Max-Age=21600;')
    expect(signonExpired(r.data, NOW)).toBe(false)
    expect(signonExpired(r.data, until.getTime())).toBe(true)
    expect(signonExpired({ PMA_single_signon_user: 'x' }, NOW)).toBe(false)
  })

  it('never lets a grant lengthen the configured cookie lifetime', () => {
    const { helper } = setup({
      servers: {
        '1': srv({
          SignonCookieParams: {
            lifetime: 3600,
            path: '/',
            domain: '',
            secure: true,
            httponly: true,
            samesite: 'Lax',
          },
        }),
      },
    })
    expect(
      helper.sessionCookie({ PMA_single_signon_user: 'x' }, { expiresAt: new Date(NOW + 86400_000) }),
    ).toContain('Max-Age=3600')
    expect(
      helper.sessionCookie({ PMA_single_signon_user: 'x' }, { expiresAt: new Date(NOW + 60_000) }),
    ).toContain('Max-Age=60')
    expect(helper.sessionCookie(null)).toMatch(/^SignonSession=; Max-Age=0; /)
  })
})

describe('agentCredentials', () => {
  it('makes the login once per identity and password, and again when the password changes', async () => {
    const { helper, mysql } = setup()
    const opts = (salt: string) => ({
      sources: fixed(person),
      policy: helper.policies.legacy({ salt }),
      admin,
    })
    const first = await helper.agentCredentials(get(), opts('a'))
    expect(first).toEqual({ user: 'ada@example.com', password: expect.stringMatching(/^[0-9a-f]{32}$/) })
    expect(await helper.agentCredentials(get(), opts('a'))).toEqual(first)
    expect(mysql.log.filter((l) => l.startsWith('ensure'))).toHaveLength(1)
    await helper.agentCredentials(get(), opts('b'))
    expect(mysql.log.filter((l) => l.startsWith('ensure'))).toHaveLength(2)
    // a page signs on once and always provisions
    await helper.signOn(get(), opts('b'))
    expect(mysql.log.filter((l) => l.startsWith('ensure'))).toHaveLength(3)
  })

  it('is null for no identity, a refused credential and a closed gate; a failed provisioning throws', async () => {
    const { helper } = setup()
    const policy = helper.policies.legacy({ salt: 's' })
    expect(await helper.agentCredentials(get(), { sources: fixed(null), policy, admin })).toBeNull()
    expect(
      await helper.agentCredentials(get(), {
        sources: fixed(new IdentityRejected('fixed', 'forged')),
        policy,
        admin,
      }),
    ).toBeNull()
    expect(
      await helper.agentCredentials(get(), {
        sources: fixed(person),
        policy,
        admin,
        gate: () => ({ allow: false }),
      }),
    ).toBeNull()
    await expect(
      helper.agentCredentials(get(), {
        sources: fixed({ ...person, email: 'broken@example.com' }),
        policy,
        admin,
      }),
    ).rejects.toThrow(/CREATE USER failed/)
  })
})

describe('ensureLogin, lockLogin and unlockLogin', () => {
  it('connect as the creator, act and disconnect', async () => {
    const { helper, mysql, postgresql } = setup()
    expect(await helper.ensureLogin({ admin, login: { name: 'ada', password: 'p' } })).toEqual({
      created: true,
      passwordChanged: true,
      outcome: 'created',
    })
    expect(await helper.lockLogin({ server: 2, admin, name: 'ada' })).toEqual({
      changed: true,
      terminated: 2,
    })
    expect(await helper.unlockLogin({ server: 2, admin, name: 'ada' })).toEqual({ changed: true })
    expect(mysql.log).toEqual(['open 1 db1.internal as creator', 'ensure ada@-', 'close 1'])
    expect(postgresql.log).toEqual([
      'open 2 pg1.internal as creator',
      'lock ada',
      'close 2',
      'open 2 pg1.internal as creator',
      'unlock ada',
      'close 2',
    ])
    await expect(
      helper.ensureLogin({ server: 5, admin, login: { name: 'a', password: 'p' } }),
    ).rejects.toThrow(/cannot create logins/)
  })

  it('forgets a locked login, so the next agent request provisions again', async () => {
    const { helper, mysql } = setup()
    const opts = { sources: fixed(person), policy: helper.policies.legacy({ salt: 's' }), admin }
    await helper.agentCredentials(get(), opts)
    await helper.lockLogin({ admin, name: 'ada@example.com' })
    await helper.agentCredentials(get(), opts)
    expect(mysql.log.filter((l) => l.startsWith('ensure'))).toHaveLength(2)
  })
})

describe('the ready-made page', () => {
  const interactive = (identity: Identity): AppIdentitySource & { started: string[] } => {
    const started: string[] = []
    return {
      started,
      id: 'idp',
      logoutUrl: 'https://idp.example/logout',
      identify: async () => null,
      async loginRedirect(_r, returnTo) {
        started.push(returnTo)
        return new Response(null, { status: 302, headers: { Location: 'https://idp.example/authorize' } })
      },
      async handleCallback(request) {
        if (new URL(request.url).searchParams.get('state') !== 'good')
          throw new IdentityRejected('idp', 'The sign-on response does not belong to this browser')
        return {
          identity,
          returnTo: started.at(-1) ?? '',
          setCookies: ['bma_oidc=; Max-Age=0; Path=/signon'],
        }
      },
    }
  }

  it('signs on a request that carries an identity and returns to the interrupted page', async () => {
    const { helper, cfg } = setup()
    const res = await helper.page(get(), {
      sources: fixed(person),
      policy: helper.policies.legacy({ salt: 's' }),
      admin,
    })
    expect(res.status).toBe(302)
    expect(res.headers.get('Location')).toBe('/s/1/db/shop')
    const value = decodeURIComponent(
      (cookiesOf(res)[0] as string).split(';')[0]?.replace('SignonSession=', '') ?? '',
    )
    expect(decodeSignonSession(cfg.blowfish_secret, value)).toMatchObject({
      PMA_single_signon_user: 'ada@example.com',
    })
  })

  it('sends a browser without an identity to the provider and finishes at the callback, for the server asked for', async () => {
    const { helper, postgresql } = setup({ returnTo: '/s/2/' })
    const source = interactive(person)
    const opts = { sources: [fixed(null), source], policy: helper.policies.legacy({ salt: 's' }), admin }
    const away = await helper.page(get('/signon/?server=2'), opts)
    expect(away.headers.get('Location')).toBe('https://idp.example/authorize')
    expect(source.started).toEqual(['2|/s/2/'])

    const back = await helper.page(get('/signon/callback?state=good&code=c'), opts)
    expect(back.status).toBe(302)
    expect(back.headers.get('Location')).toBe('/s/2/')
    expect(cookiesOf(back).map((c) => c.split('=')[0])).toEqual(['bma_oidc', 'SignonPg'])
    expect(postgresql.log).toContain('ensure ada@example.com@-')

    const forged = await helper.page(get('/signon/callback?state=bad&code=c'), opts)
    expect(forged.status).toBe(403)
    expect(await forged.text()).toContain('does not belong to this browser')
  })

  it('goes straight on for a user who is signed on, unless the sign-on has ended', async () => {
    const { helper, mysql } = setup()
    const opts = { sources: fixed(person), policy: helper.policies.legacy({ salt: 's' }), admin }
    const cookie = (data: object) => ({
      Cookie: `a=b; SignonSession=${encodeURIComponent(encodeSignonSession(SECRET, data))}`,
    })
    const res = await helper.page(
      get('/signon/', cookie({ PMA_single_signon_user: 'ada@example.com' })),
      opts,
    )
    expect([res.status, res.headers.get('Location'), cookiesOf(res)]).toEqual([302, '/s/1/db/shop', []])
    expect(mysql.log).toEqual([])
    await helper.page(
      get(
        '/signon/',
        cookie({ PMA_single_signon_user: 'ada@example.com', BMA_signon_expires: NOW / 1000 - 1 }),
      ),
      opts,
    )
    expect(mysql.log).toContain('ensure ada@example.com@-')
  })

  it('shows a login the server refused instead of signing on in a loop', async () => {
    const { helper, mysql } = setup()
    const headers = {
      Cookie: `SignonSession=${encodeURIComponent(encodeSignonSession(SECRET, { PMA_single_signon_user: 'ada@example.com', PMA_single_signon_error_message: 'Access denied for <ada>' }))}`,
    }
    const res = await helper.page(get('/signon/', headers), {
      sources: fixed(person),
      policy: helper.policies.legacy({ salt: 's' }),
      admin,
    })
    expect(res.status).toBe(403)
    expect(await res.text()).toContain('Access denied for &#60;ada&#62;')
    expect(cookiesOf(res)[0]).toMatch(/^SignonSession=; Max-Age=0/)
    expect(mysql.log).toEqual([])
  })

  it('answers without a redirect when nothing can be done', async () => {
    const { helper } = setup()
    const policy = helper.policies.legacy({ salt: 's' })
    const status = async (opts: Parameters<typeof helper.page>[1], path = '/signon/') =>
      (await helper.page(get(path), opts)).status
    expect(await status({ sources: fixed(null), policy, admin })).toBe(401)
    expect(await status({ sources: fixed(new IdentityRejected('fixed', 'forged')), policy, admin })).toBe(403)
    expect(
      await status({ sources: fixed(person), policy, admin, gate: () => ({ allow: false, pending: true }) }),
    ).toBe(403)
    expect(await status({ sources: fixed(person), policy, admin }, '/signon/?server=5')).toBe(502)
    const failed = await helper.page(get(), {
      sources: fixed({ ...person, email: 'broken@example.com' }),
      policy,
      admin,
    })
    expect(failed.status).toBe(502)
    // the cause goes to the log, not to the browser
    expect(await failed.text()).not.toContain('CREATE USER')
  })

  it('logs out: clears the SignonSession and offers the provider log-out', async () => {
    const { helper } = setup()
    const res = await helper.page(get('/signon/?logout&server=2'), {
      sources: interactive(person),
      policy: helper.policies.legacy({ salt: 's' }),
      admin,
    })
    expect(res.status).toBe(200)
    expect(cookiesOf(res)[0]).toMatch(/^SignonPg=; Max-Age=0/)
    expect(await res.text()).toContain('https://idp.example/logout')
  })
})
