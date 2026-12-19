import type { Identity, ProvisionLogin, Session } from '@bettermyadmin/engine-api/server'
import { createMysqlLoginProvisioner } from '@bettermyadmin/engine-mysql'
import { describe, expect, it, vi } from 'vitest'
import { allOf, allowClients, allowEmailDomains, allowGroups, anyOf, httpGate } from '../../src/auth/gates.ts'
import { firstOf } from '../../src/auth/identity/index.ts'
import { type AppIdentitySource, IdentityRejected } from '../../src/auth/identity/index.ts'
import { signonPagePath } from '../../src/auth/signon-context.ts'
import { safeReturn } from '../../src/auth/signon-page.ts'
import {
  type AccessGate,
  type EngineProvisioning,
  SignonState,
  createSignonHelper,
  signonServers,
} from '../../src/auth/signon-provisioning.ts'
import {
  decodeSignonSession,
  encodeSignonSession,
  signonExpired,
  signonPerson,
} from '../../src/auth/signon.ts'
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
  opts: {
    servers?: Record<string, ServerConfig>
    defaultServer?: number
    returnTo?: string
    now?: () => number
  } = {},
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
    { cfg, engines, now: opts.now ?? (() => NOW) },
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

  it('makes no login on a server without accounts: the person and their groups go in the session', async () => {
    const cfg = {
      blowfish_secret: SECRET,
      Servers: { '1': srv({ engine: 'sqlite' as never, host: '', SignonSession: 'SignonFiles' }) },
    } as unknown as AppConfig
    const mysql = fakeEngine()
    const helper = createSignonHelper(
      { cfg, engines: { mysql: mysql.engine }, now: () => NOW },
      signonServers(cfg, '/signon', signonPagePath, { mysql: mysql.engine }, (i) => i === 1),
      { clientIp: '203.0.113.9', peerIp: '10.0.0.2', defaultServer: 1, base: '/signon', returnTo: '/' },
    )
    const policy = helper.policies.legacy({ salt: 'unused-salt', suffix: '' })
    const r = await helper.signOn(get(), { sources: fixed(person), policy, admin })
    expect(r).toMatchObject({
      status: 'ok',
      credentials: { user: 'ada@example.com', password: '' },
      data: {
        PMA_single_signon_user: 'ada@example.com',
        PMA_single_signon_password: '',
        BMA_signon_email: 'ada@example.com',
        BMA_signon_groups: ['dba'],
      },
      provisioned: 'cached',
    })
    expect(mysql.log).toEqual([])
    // and what the session vouches for reaches the login
    if (r?.status !== 'ok') throw new Error('not ok')
    expect(signonPerson(r.data)).toEqual({ email: 'ada@example.com', groups: ['dba'] })
    expect(signonPerson({ PMA_single_signon_user: 'x' })).toBeUndefined()
    expect(signonPerson({ BMA_signon_groups: ['a', 3 as never, ''] })).toEqual({ groups: ['a'] })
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

  it('a name MySQL cannot store is explained on the page, or shortened when the policy says so', async () => {
    // MySQL's own naming: 32 characters, longer names refused unless shortening is asked for
    const mysql = fakeEngine(32, 'mysql')
    mysql.engine.provisioner.loginName = createMysqlLoginProvisioner().loginName
    const cfg = { blowfish_secret: SECRET, Servers: { '1': srv({}) } } as unknown as AppConfig
    const engines = { mysql: mysql.engine }
    const make = () =>
      createSignonHelper(
        { cfg, engines, now: () => NOW },
        signonServers(cfg, '/signon', signonPagePath, engines),
        { clientIp: '203.0.113.9', defaultServer: 1, base: '/signon', returnTo: '/' },
      )
    const upn = { ...person, email: 'firstname.lastname@contoso.onmicrosoft.com' }
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const helper = make()
      const page = await helper.page(get(), {
        sources: fixed(upn),
        policy: helper.policies.hmac({ secret: 'x'.repeat(32) }),
        admin,
      })
      expect(page.status).toBe(403)
      expect(page.headers.get('X-Signon-Status')).toBe('unprovisionable')
      expect(await page.text()).toContain(
        'A database login cannot be made for you on this server: The user name is longer than 32 characters. Ask an administrator.',
      )
      // nothing was made
      expect(mysql.log.filter((l) => l.startsWith('ensure'))).toEqual([])
      expect(() => helper.loginName(upn.email)).toThrow(
        expect.objectContaining({ name: 'LoginProvisionError', reason: 'invalid-name' }),
      )
    } finally {
      errors.mockRestore()
    }
    const helper = make()
    const shortened = await helper.signOn(get(), {
      sources: fixed(upn),
      policy: helper.policies.hmac({ secret: 'x'.repeat(32), shortenNames: true }),
      admin,
    })
    const name = (shortened as { credentials: { user: string } }).credentials.user
    expect(name).toMatch(/^firstname\.lastname@cont~[0-9a-f]{8}$/)
    expect(mysql.log).toContain(`ensure ${name}@-`)
    expect(helper.loginName(upn.email, 1, { shorten: true })).toBe(name)
    // the legacy policy takes the option too
    expect(
      helper.policies
        .legacy({ salt: 's', shortenNames: true })
        .credentials(upn, { index: 1, engine: 'mysql' }).name,
    ).toBe(name)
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

describe('the gate decision of agent requests', () => {
  const counting = (decision: () => ReturnType<AccessGate>) => {
    const asked: string[] = []
    const gate: AccessGate = (identity, server) => {
      asked.push(`${identity.subject}@${server.index}`)
      return decision()
    }
    return { gate, asked }
  }

  it('is believed for a short while, per identity and server, and never for a page', async () => {
    let now = NOW
    const { helper } = setup({ now: () => now })
    const { gate, asked } = counting(() => ({ allow: true }))
    const opts = { sources: fixed(person), policy: helper.policies.legacy({ salt: 's' }), admin, gate }
    await helper.agentCredentials(get(), opts)
    await helper.agentCredentials(get(), opts)
    expect(asked).toEqual(['u-123@1'])
    // another server, and the same person with other groups, are other questions
    await helper.agentCredentials(get('/signon/?server=2'), opts)
    await helper.agentCredentials(get(), { ...opts, sources: fixed({ ...person, groups: ['intern'] }) })
    expect(asked).toEqual(['u-123@1', 'u-123@2', 'u-123@1'])
    now += 29_999
    await helper.agentCredentials(get(), opts)
    expect(asked).toHaveLength(3)
    now += 2
    await helper.agentCredentials(get(), opts)
    expect(asked).toHaveLength(4)
    // a page signs on once: it always asks
    await helper.signOn(get(), opts)
    await helper.signOn(get(), opts)
    expect(asked).toHaveLength(6)
  })

  it('takes the configured time, and 0 asks every time', async () => {
    let now = NOW
    const { helper } = setup({ now: () => now })
    const { gate, asked } = counting(() => ({ allow: true }))
    const opts = { sources: fixed(person), policy: helper.policies.legacy({ salt: 's' }), admin, gate }
    await helper.agentCredentials(get(), { ...opts, gateCacheMs: 1000 })
    now += 1001
    await helper.agentCredentials(get(), { ...opts, gateCacheMs: 1000 })
    expect(asked).toHaveLength(2)
    await helper.agentCredentials(get(), { ...opts, gateCacheMs: 0 })
    await helper.agentCredentials(get(), { ...opts, gateCacheMs: 0 })
    expect(asked).toHaveLength(4)
  })

  it('never outlives the grant, and a refusal is asked for again after three seconds', async () => {
    let now = NOW
    const { helper } = setup({ now: () => now })
    const policy = helper.policies.legacy({ salt: 's' })
    const granted = counting(() => ({ allow: true, until: new Date(NOW + 5000) }))
    const opts = { sources: fixed(person), policy, admin, gate: granted.gate }
    expect(await helper.agentCredentials(get(), opts)).not.toBeNull()
    now += 4999
    expect(await helper.agentCredentials(get(), opts)).not.toBeNull()
    expect(granted.asked).toHaveLength(1)
    now += 2
    // the grant has ended: the gate is asked again and its (stale) answer refused
    expect(await helper.agentCredentials(get(), opts)).toBeNull()
    expect(granted.asked).toHaveLength(2)

    const other = { ...person, subject: 'u-999', email: 'bob@example.com' }
    let allow = false
    const refused = counting(() => (allow ? { allow: true } : { allow: false, pending: true }))
    const o2 = { sources: fixed(other), policy, admin, gate: refused.gate }
    expect(await helper.agentCredentials(get(), o2)).toBeNull()
    allow = true
    now += 2999
    expect(await helper.agentCredentials(get(), o2)).toBeNull()
    expect(refused.asked).toHaveLength(1)
    now += 2
    expect(await helper.agentCredentials(get(), o2)).not.toBeNull()
    expect(refused.asked).toHaveLength(2)
  })

  it('is forgotten on log out, on lock and on request', async () => {
    const { helper, cfg } = setup()
    const { gate, asked } = counting(() => ({ allow: true }))
    const opts = { sources: fixed(person), policy: helper.policies.legacy({ salt: 's' }), admin, gate }
    const ask = () => helper.agentCredentials(get(), opts)
    const creds = await ask()
    await ask()
    expect(asked).toHaveLength(1)

    const session = encodeSignonSession(SECRET, {
      PMA_single_signon_user: creds?.user ?? '',
      PMA_single_signon_password: creds?.password ?? '',
    })
    await helper.page(
      get('/signon/?logout', { cookie: `SignonSession=${encodeURIComponent(session)}` }),
      opts,
    )
    await ask()
    expect(asked).toHaveLength(2)

    await helper.lockLogin({ admin, name: creds?.user ?? '' })
    await ask()
    expect(asked).toHaveLength(3)

    helper.forgetAccess({ source: 'fixed', subject: 'someone-else' })
    await ask()
    expect(asked).toHaveLength(3)
    helper.forgetAccess(person)
    await ask()
    expect(asked).toHaveLength(4)
    helper.forgetAccess()
    await ask()
    expect(asked).toHaveLength(5)
    expect(cfg.blowfish_secret).toBe(SECRET)
  })

  it('remembers a bounded number of decisions', async () => {
    const { helper, state } = setup()
    const policy = helper.policies.legacy({ salt: 's' })
    for (let i = 0; i < 2010; i++) {
      await helper.agentCredentials(get(), {
        sources: fixed({ ...person, subject: `u-${i}` }),
        policy,
        admin,
        gate: () => ({ allow: false }),
      })
    }
    expect(state.decisions.size).toBe(2000)
  })
})

describe('identify', () => {
  it('says who the request is from without asking the gate or making a login', async () => {
    const { helper, mysql } = setup()
    expect(helper.request).toEqual({ clientIp: '203.0.113.9', peerIp: '10.0.0.2' })
    expect(await helper.identify(get(), { sources: fixed(person) })).toEqual(person)
    expect(await helper.identify(get(), { sources: [fixed(null), fixed(person)] })).toEqual(person)
    expect(await helper.identify(get(), { sources: fixed(null) })).toBeNull()
    const unsigned = { ...person, verified: false }
    expect(await helper.identify(get(), { sources: fixed(unsigned), requireVerified: true })).toBeNull()
    await expect(
      helper.identify(get(), { sources: fixed(new IdentityRejected('fixed', 'forged')) }),
    ).rejects.toThrow('forged')
    expect(mysql.log).toEqual([])
  })

  it('hands the source the addresses of the request', async () => {
    const { helper } = setup()
    let seen: unknown
    const source: AppIdentitySource = {
      id: 'peek',
      async identify(_r, ctx) {
        seen = ctx
        return null
      },
    }
    await helper.identify(get(), { sources: source })
    expect(seen).toMatchObject({ clientIp: '203.0.113.9', peerIp: '10.0.0.2' })
  })
})

describe('log out with several sources', () => {
  const withLogout = (id: string, identity: Identity | null, logoutUrl?: string): AppIdentitySource => ({
    id,
    ...(logoutUrl !== undefined ? { logoutUrl } : {}),
    identify: async () => (identity === null ? null : { ...identity, source: id }),
  })
  const sessionOf = (res: Response) => {
    const set = cookiesOf(res).find((c) => c.startsWith('SignonSession=')) as string
    const value = decodeURIComponent(set.slice('SignonSession='.length, set.indexOf(';')))
    return { value, data: decodeSignonSession(SECRET, value) }
  }

  it('leads to the page of the source that identified the user', async () => {
    const { helper } = setup()
    const policy = helper.policies.legacy({ salt: 's' })
    const sources = [
      withLogout('cf', null, 'https://team.example/cdn-cgi/access/logout'),
      withLogout('oidc', person, 'https://idp.example/logout'),
    ]
    const on = await helper.page(get(), { sources, policy, admin })
    const { value, data } = sessionOf(on)
    expect(data?.BMA_signon_source).toBe('oidc')
    const out = await helper.page(
      get('/signon/?logout', { cookie: `SignonSession=${encodeURIComponent(value)}` }),
      { sources, policy, admin },
    )
    const html = await out.text()
    expect(html).toContain('https://idp.example/logout')
    expect(html).not.toContain('team.example')
  })

  it('offers no provider log-out when that source has none, and the first one when the source is unknown', async () => {
    const { helper } = setup()
    const policy = helper.policies.legacy({ salt: 's' })
    const sources = [withLogout('header', person), withLogout('oidc', null, 'https://idp.example/logout')]
    const on = await helper.page(get(), { sources, policy, admin })
    const { value } = sessionOf(on)
    const out = await helper.page(
      get('/signon/?logout', { cookie: `SignonSession=${encodeURIComponent(value)}` }),
      { sources, policy, admin },
    )
    expect(await out.text()).not.toContain('idp.example')
    const unknown = await helper.page(get('/signon/?logout'), { sources, policy, admin })
    expect(await unknown.text()).toContain('https://idp.example/logout')
  })

  it('leaves the cookie of a single source as it was', async () => {
    const { helper } = setup()
    const policy = helper.policies.legacy({ salt: 's' })
    for (const sources of [fixed(person), [fixed(person)]]) {
      const on = await helper.page(get(), { sources, policy, admin })
      expect(Object.keys(sessionOf(on).data ?? {})).toEqual([
        'PMA_single_signon_user',
        'PMA_single_signon_password',
        'PMA_single_signon_cfgupdate',
      ])
    }
  })

  it('finds the source inside nested lists', () => {
    const chain = firstOf(
      withLogout('a', null),
      firstOf(withLogout('b', null, 'https://b.example/out'), withLogout('c', null, 'https://c.example/out')),
    )
    expect(chain.logoutUrlOf?.('c')).toBe('https://c.example/out')
    expect(chain.logoutUrlOf?.('a')).toBeUndefined()
    expect(chain.logoutUrlOf?.('nobody')).toBeUndefined()
    expect(chain.logoutUrl).toBe('https://b.example/out')
  })
})

describe('the page options', () => {
  const idp = (): AppIdentitySource & { started: string[] } => {
    const started: string[] = []
    return {
      started,
      id: 'idp',
      identify: async () => null,
      async loginRedirect(_r, returnTo) {
        started.push(returnTo)
        return new Response(null, { status: 302, headers: { Location: 'https://idp.example/authorize' } })
      },
    }
  }
  const formOf = (html: string) => ({
    token: /name="token" value="([0-9a-f]{64})"/.exec(html)?.[1] ?? '',
    hasForm: html.includes('name="pma_username"'),
    hasSso: html.includes('id="signon_sso"'),
  })
  const post = (fields: Record<string, string>, headers: Record<string, string> = {}, path = '/signon/') =>
    new Request(`https://db.example${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', host: 'db.example', ...headers },
      body: new URLSearchParams(fields).toString(),
    })
  const cookieHeader = (res: Response, name: string) => {
    const set = cookiesOf(res).find((c) => c.startsWith(`${name}=`)) as string
    return `${name}=${set.slice(name.length + 1, set.indexOf(';'))}`
  }

  it('landing "choose" shows a button instead of sending the browser away, and ?sso goes', async () => {
    const { helper } = setup()
    const source = idp()
    const opts = {
      sources: source,
      policy: helper.policies.legacy({ salt: 's' }),
      admin,
      landing: 'choose' as const,
      providerName: 'Example <SSO>',
    }
    const res = await helper.page(get(), opts)
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(formOf(html)).toMatchObject({ hasSso: true, hasForm: false })
    expect(html).toContain('Sign in with Example &#60;SSO&#62;')
    expect(html).toContain('href="/signon/?server=1&#38;sso"')
    expect(source.started).toEqual([])
    const go = await helper.page(get('/signon/?server=1&sso'), opts)
    expect(go.headers.get('Location')).toBe('https://idp.example/authorize')
    expect(source.started).toEqual(['1|/s/1/db/shop'])
  })

  it('the default still redirects at once, and ?form asks for the page', async () => {
    const { helper } = setup()
    const source = idp()
    const opts = { sources: source, policy: helper.policies.legacy({ salt: 's' }), admin, passwordForm: true }
    expect((await helper.page(get(), opts)).status).toBe(302)
    const res = await helper.page(get('/signon/?form'), opts)
    expect(res.status).toBe(200)
    expect(formOf(await res.text())).toMatchObject({ hasSso: true, hasForm: true })
  })

  it('the password form signs on with what was typed, without a source, a gate or a login being made', async () => {
    const { helper, mysql } = setup()
    const gate = vi.fn(() => ({ allow: false }))
    const opts = {
      sources: fixed(null),
      policy: helper.policies.legacy({ salt: 's' }),
      admin,
      gate,
      passwordForm: true,
    }
    const shown = await helper.page(get(), opts)
    expect(shown.status).toBe(200)
    const html = await shown.text()
    const { token, hasForm, hasSso } = formOf(html)
    expect({ hasForm, hasSso }).toEqual({ hasForm: true, hasSso: false })
    expect(html).toContain('<select name="server"')
    const formCookie = cookiesOf(shown).find((c) => c.startsWith('bma_signon_form=')) as string
    expect(formCookie).toMatch(/Path=\/signon; HttpOnly; Secure; SameSite=Strict$/)

    const res = await helper.page(
      post(
        { token, server: '2', pma_username: 'report', pma_password: 'p&ss word' },
        { cookie: cookieHeader(shown, 'bma_signon_form'), origin: 'https://db.example' },
      ),
      opts,
    )
    expect(res.status).toBe(302)
    expect(res.headers.get('Location')).toBe('/s/1/db/shop')
    const set = cookiesOf(res)
    expect(set[0]).toMatch(/^bma_signon_form=; Max-Age=0/)
    const value = decodeURIComponent(
      (set[1] as string).slice('SignonPg='.length, (set[1] as string).indexOf(';')),
    )
    expect(decodeSignonSession(SECRET, value)).toEqual({
      PMA_single_signon_user: 'report',
      PMA_single_signon_password: 'p&ss word',
    })
    expect(gate).not.toHaveBeenCalled()
    expect(mysql.log).toEqual([])
  })

  it('refuses a form post without its token, with another token, or from another origin', async () => {
    const { helper } = setup()
    const opts = {
      sources: fixed(null),
      policy: helper.policies.legacy({ salt: 's' }),
      admin,
      passwordForm: true,
    }
    const shown = await helper.page(get(), opts)
    const { token } = formOf(await shown.text())
    const cookie = cookieHeader(shown, 'bma_signon_form')
    const fields = { token, pma_username: 'report', pma_password: 'x' }
    for (const request of [
      post(fields), // no cookie: a form another site made the browser send
      post({ ...fields, token: 'f'.repeat(64) }, { cookie }),
      post({ ...fields, token: '' }, { cookie }),
      post(fields, { cookie, origin: 'https://evil.example' }),
      post(fields, { cookie, origin: 'null' }),
      post(fields, { cookie: 'bma_signon_form=forged' }),
    ]) {
      const res = await helper.page(request, opts)
      expect(res.status).toBe(403)
      expect(cookiesOf(res).some((c) => c.startsWith('SignonSession=') || c.startsWith('SignonPg='))).toBe(
        false,
      )
      expect(await res.text()).toContain('The form has expired')
    }
    // an empty user name shows the form again
    const empty = await helper.page(post({ ...fields, pma_username: '' }, { cookie }), opts)
    expect(empty.status).toBe(200)
    expect(cookiesOf(empty)).toEqual([])
  })

  it('shows a refused login and the signed-out notice with the form', async () => {
    const { helper } = setup()
    const opts = {
      sources: fixed(null),
      policy: helper.policies.legacy({ salt: 's' }),
      admin,
      passwordForm: true,
    }
    const failed = encodeSignonSession(SECRET, {
      PMA_single_signon_error_message: 'Access denied for <report>',
    })
    const res = await helper.page(
      get('/signon/', { cookie: `SignonSession=${encodeURIComponent(failed)}` }),
      opts,
    )
    expect(res.status).toBe(403)
    const html = await res.text()
    expect(html).toContain('id="signon_error">Access denied for &#60;report&#62;')
    expect(formOf(html).hasForm).toBe(true)
    const out = await helper.page(get('/signon/?logout'), opts)
    expect(out.status).toBe(200)
    const outHtml = await out.text()
    expect(outHtml).toContain('You are signed out of the database server.')
    expect(formOf(outHtml).hasForm).toBe(true)
  })

  it('a page without the form treats a POST as any request', async () => {
    const { helper } = setup()
    const res = await helper.page(post({ pma_username: 'report', pma_password: 'x' }), {
      sources: fixed(null),
      policy: helper.policies.legacy({ salt: 's' }),
      admin,
    })
    expect(res.status).toBe(401)
    expect(cookiesOf(res)).toEqual([])
  })
})

describe('gates', () => {
  const server = { index: 1, name: 'db1', engine: 'mysql' }
  const service: Identity = { subject: 'reporting-job', kind: 'service', verified: true, source: 'oidc' }

  it('allow-lists admit their members and refuse the other kind of identity unless told otherwise', async () => {
    const bare: Identity = { subject: 'u-123', kind: 'person', verified: true, source: 'fixed' }
    expect(await allowGroups(['dba'])(person, server)).toEqual({ allow: true })
    expect(await allowGroups(['ops'])(person, server)).toMatchObject({ allow: false })
    expect(await allowGroups(['ops'])(bare, server)).toMatchObject({ allow: false })
    expect(await allowGroups(['ops'])(service, server)).toMatchObject({ allow: false })
    expect(await allowGroups(['ops'], { services: 'allow' })(service, server)).toEqual({ allow: true })
    expect(await allowGroups(['ops'], { message: 'no' })(person, server)).toEqual({
      allow: false,
      message: 'no',
    })

    expect(await allowEmailDomains(['Example.com'])(person, server)).toEqual({ allow: true })
    expect(await allowEmailDomains(['example.org'])(person, server)).toMatchObject({ allow: false })
    expect(
      await allowEmailDomains(['example.com'])({ ...person, email: 'ada@example.com@evil.org' }, server),
    ).toMatchObject({ allow: false })
    expect(await allowEmailDomains(['example.com'])(bare, server)).toMatchObject({
      allow: false,
    })
    expect(await allowEmailDomains(['example.org'])(service, server)).toMatchObject({ allow: false })
    expect(await allowEmailDomains(['example.org'], { services: 'allow' })(service, server)).toEqual({
      allow: true,
    })

    expect(await allowClients(['reporting-job'])(service, server)).toEqual({ allow: true })
    expect(await allowClients(['other'])(service, server)).toMatchObject({ allow: false })
    expect(await allowClients(['*'])(service, server)).toEqual({ allow: true })
    expect(await allowClients(['*'])(person, server)).toMatchObject({ allow: false })
    expect(await allowClients([], { people: 'allow' })(person, server)).toEqual({ allow: true })
  })

  it('an allow-list of some sources leaves the identities of the others unjudged', async () => {
    const fromCloudflare: Identity = { ...person, groups: [], source: 'cloudflare-access' }
    const fromOidc: Identity = { ...person, groups: [], source: 'oidc' }
    const groups = allowGroups(['dba'], { sources: ['oidc'] })
    expect(await groups(fromCloudflare, server)).toEqual({ allow: true })
    expect(await groups(fromOidc, server)).toMatchObject({ allow: false })
    expect(await groups({ ...fromOidc, groups: ['dba'] }, server)).toEqual({ allow: true })
    // a client of a judged source is still refused by a list of people; of another source it passes
    expect(await groups(service, server)).toMatchObject({ allow: false })
    expect(await groups({ ...service, source: 'cloudflare-access' }, server)).toEqual({ allow: true })
    const domains = allowEmailDomains(['example.org'], { sources: ['oidc'] })
    expect(await domains(fromCloudflare, server)).toEqual({ allow: true })
    expect(await domains(fromOidc, server)).toMatchObject({ allow: false })
    const clients = allowClients(['reporting-job'], { sources: ['oidc'] })
    expect(await clients({ ...service, subject: 'x', source: 'cloudflare-access' }, server)).toEqual({
      allow: true,
    })
    expect(await clients({ ...service, subject: 'x' }, server)).toMatchObject({ allow: false })
    // no source at all: nothing is judged by this list
    expect(await allowGroups(['dba'], { sources: [] })(fromOidc, server)).toEqual({ allow: true })
  })

  it('allOf needs every gate and keeps the earliest end; anyOf needs one', async () => {
    const until =
      (ms: number): AccessGate =>
      () => ({ allow: true, until: new Date(NOW + ms) })
    const no: AccessGate = () => ({ allow: false, message: 'no' })
    const wait: AccessGate = () => ({ allow: false, pending: true })
    const calls: string[] = []
    const spy: AccessGate = () => {
      calls.push('asked')
      return { allow: true }
    }
    expect(await allOf()(person, server)).toEqual({ allow: true })
    expect(await allOf(until(9000), until(5000), spy)(person, server)).toEqual({
      allow: true,
      until: new Date(NOW + 5000),
    })
    calls.length = 0
    expect(await allOf(no, spy)(person, server)).toEqual({ allow: false, message: 'no' })
    expect(calls).toEqual([])

    expect(await anyOf()(person, server)).toEqual({ allow: false })
    expect(await anyOf(no, until(5000), spy)(person, server)).toEqual({
      allow: true,
      until: new Date(NOW + 5000),
    })
    expect(await anyOf(no, wait)(person, server)).toEqual({ allow: false, pending: true })
    expect(await anyOf(no)(person, server)).toEqual({ allow: false, message: 'no' })
  })

  describe('httpGate', () => {
    const answering = (answer: unknown, status = 200) => {
      const calls: { url: string; init: RequestInit | undefined }[] = []
      const fetcher = async (url: string, init?: RequestInit) => {
        calls.push({ url, init })
        if (answer instanceof Error) throw answer
        return typeof answer === 'string'
          ? new Response(answer, { status })
          : new Response(JSON.stringify(answer), { status })
      }
      return { fetcher, calls }
    }
    const errors: string[] = []
    const make = (answer: unknown, extra: Record<string, unknown> = {}, status = 200) => {
      const { fetcher, calls } = answering(answer, status)
      const gate = httpGate({
        url: 'https://access.internal/decide',
        fetch: fetcher,
        now: () => NOW,
        onError: (why) => errors.push(why),
        ...extra,
      })
      return { gate, calls }
    }

    it('asks the service about the identity and the server', async () => {
      const { gate, calls } = make({ allow: true }, { token: 'secret' })
      expect(await gate(person, server)).toEqual({ allow: true })
      expect(calls[0]?.url).toBe('https://access.internal/decide')
      expect(calls[0]?.init?.method).toBe('POST')
      expect((calls[0]?.init?.headers as Record<string, string>).Authorization).toBe('Bearer secret')
      expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
        identity: {
          subject: 'u-123',
          email: 'ada@example.com',
          displayName: 'Ada Lovelace',
          groups: ['dba'],
          kind: 'person',
          source: 'fixed',
          verified: true,
        },
        server: { index: 1, name: 'db1', engine: 'mysql' },
      })
      const plain = make({ allow: true })
      await plain.gate(person, server)
      expect((plain.calls[0]?.init?.headers as Record<string, string>).Authorization).toBeUndefined()
    })

    it('reads a grant with its end, a refusal and a pending approval', async () => {
      expect(await make({ allow: true, until: '2027-01-15T08:00:10Z' }).gate(person, server)).toEqual({
        allow: true,
        until: new Date('2027-01-15T08:00:10Z'),
      })
      expect(await make({ allow: true, until: NOW / 1000 + 60 }).gate(person, server)).toEqual({
        allow: true,
        until: new Date(NOW + 60_000),
      })
      expect(await make({ allow: true, until: NOW / 1000 - 1 }).gate(person, server)).toEqual({
        allow: false,
        message: 'Your access to this server has ended.',
      })
      expect(
        await make({ allow: false, pending: true, message: 'Ask your lead.' }).gate(person, server),
      ).toEqual({
        allow: false,
        pending: true,
        message: 'Ask your lead.',
      })
      expect(await make({ allow: false, message: 'x'.repeat(900) }).gate(person, server)).toEqual({
        allow: false,
        message: 'x'.repeat(500),
      })
    })

    it('stays closed when the service gives no decision, unless failOpen is set', async () => {
      const silent: [unknown, number][] = [
        [new Error('connect ECONNREFUSED'), 200],
        [{ allow: true }, 503],
        ['not json', 200],
        [[true], 200],
        [{ allowed: true }, 200],
        [{ allow: 'yes' }, 200],
        [{ allow: true, until: 'soon' }, 200],
        [{ allow: true, until: {} }, 200],
      ]
      for (const [answer, status] of silent) {
        errors.length = 0
        expect(await make(answer, {}, status).gate(person, server)).toEqual({
          allow: false,
          message: 'The access service could not be asked whether you may sign on. Try again later.',
        })
        expect(errors).toHaveLength(1)
        expect(await make(answer, { failOpen: true }, status).gate(person, server)).toEqual({ allow: true })
      }
      // a clear refusal is a refusal whatever failOpen says
      expect(await make({ allow: false }, { failOpen: true }).gate(person, server)).toEqual({ allow: false })
      expect(await make('x', { message: 'Closed.' }).gate(person, server)).toEqual({
        allow: false,
        message: 'Closed.',
      })
      expect(() => httpGate({ url: '' })).toThrow(/url is empty/)
    })
  })

  it('are on the helper', () => {
    const { helper } = setup()
    expect(Object.keys(helper.gates).sort()).toEqual([
      'allOf',
      'allowClients',
      'allowEmailDomains',
      'allowGroups',
      'anyOf',
      'httpGate',
    ])
  })
})

describe('what the page tells apart', () => {
  const idp = (identity: Identity): AppIdentitySource & { started: string[] } => {
    const started: string[] = []
    return {
      started,
      id: 'idp',
      identify: async () => null,
      async loginRedirect(_r, returnTo) {
        started.push(returnTo)
        return new Response(null, { status: 302, headers: { Location: 'https://idp.example/authorize' } })
      },
      async handleCallback() {
        return { identity, returnTo: started.at(-1) ?? '' }
      },
    }
  }

  it('an approval that is waited for is not a refusal', async () => {
    const { helper } = setup()
    const policy = helper.policies.legacy({ salt: 's' })
    const pending = await helper.page(get(), {
      sources: fixed(person),
      policy,
      admin,
      gate: () => ({ allow: false, pending: true, message: 'Waiting for Grace.' }),
    })
    expect(pending.status).toBe(403)
    expect(pending.headers.get('X-Signon-Status')).toBe('pending')
    expect(pending.headers.get('Retry-After')).toBe('30')
    const html = await pending.text()
    expect(html).toContain('<title>Waiting for approval</title>')
    expect(html).toContain('Waiting for Grace.')
    expect(html).toContain('Check again')
    const denied = await helper.page(get(), {
      sources: fixed(person),
      policy,
      admin,
      gate: () => ({ allow: false, message: 'Not for you.' }),
      deniedTitle: 'Closed <here>',
    })
    expect(denied.status).toBe(403)
    expect(denied.headers.get('X-Signon-Status')).toBe('denied')
    expect(denied.headers.get('Retry-After')).toBeNull()
    const text = await denied.text()
    expect(text).toContain('<title>Closed &#60;here&#62;</title>')
    expect(text).not.toContain('Check again')
  })

  it('a login the engine cannot make is explained; any other failure stays in the log', async () => {
    const { helper } = setup()
    class LoginProvisionError extends Error {
      readonly reason: string
      constructor(reason: string, message: string) {
        super(message)
        this.name = 'LoginProvisionError'
        this.reason = reason
      }
    }
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const failing = (e: Error) =>
        helper.page(get(), {
          sources: fixed(person),
          policy: {
            credentials: () => {
              throw e
            },
          },
          admin,
        })
      const shown = await failing(
        new LoginProvisionError('invalid-name', 'The name is longer than 32 characters'),
      )
      expect(shown.status).toBe(403)
      expect(shown.headers.get('X-Signon-Status')).toBe('unprovisionable')
      expect(await shown.text()).toContain('The name is longer than 32 characters. Ask an administrator.')
      for (const hidden of [
        new LoginProvisionError('not-found', 'There is no role "secret_role"'),
        new Error('connect ECONNREFUSED 10.0.0.7:5432'),
      ]) {
        const res = await failing(hidden)
        expect(res.status).toBe(502)
        const html = await res.text()
        expect(html).not.toContain('secret_role')
        expect(html).not.toContain('10.0.0.7')
      }
    } finally {
      errors.mockRestore()
    }
  })

  it('with the choice page, switching servers after a provider login does not ask again', async () => {
    const { helper } = setup()
    const source = idp({ ...person, source: 'idp' })
    const opts = {
      sources: source,
      policy: helper.policies.legacy({ salt: 's' }),
      admin,
      landing: 'choose' as const,
      passwordForm: true,
    }
    // nobody is signed on anywhere: the choice is shown, for either server
    expect((await helper.page(get('/signon/?server=2'), opts)).status).toBe(200)
    expect(source.started).toEqual([])
    await helper.page(get('/signon/?server=1&sso'), opts)
    const back = await helper.page(get('/signon/callback?state=x'), opts)
    expect(back.status).toBe(302)
    const session = (cookiesOf(back).find((c) => c.startsWith('SignonSession=')) as string).split(
      ';',
    )[0] as string
    // signed on to server 1 through the provider: server 2 goes there without the page
    const other = await helper.page(get('/signon/?server=2', { cookie: session }), opts)
    expect(other.status).toBe(302)
    expect(other.headers.get('Location')).toBe('https://idp.example/authorize')
    expect(source.started.at(-1)).toBe('2|/s/1/db/shop')
    // asking for the form still shows it, and a cookie that is not a session changes nothing
    expect((await helper.page(get('/signon/?server=2&form', { cookie: session }), opts)).status).toBe(200)
    expect(
      (await helper.page(get('/signon/?server=2', { cookie: 'SignonSession=forged' }), opts)).status,
    ).toBe(200)
  })

  it('the helper says what it can do', () => {
    const { helper } = setup()
    expect(helper.features).toEqual(
      expect.arrayContaining(['gates.closed-lists', 'gates.sources', 'page.silent-switch', 'page.pending']),
    )
  })
})

describe('the page to return to', () => {
  it('is a path of this host without control characters, else the start page', () => {
    expect(safeReturn('/s/1/db/shop?x=1#y', '/signon')).toBe('/s/1/db/shop?x=1#y')
    for (const bad of [
      undefined,
      '',
      'https://evil.example/',
      '//evil.example/',
      '/\\evil.example/',
      '/\t/evil.example/',
      '/\n/evil.example/',
      '/a\r\nSet-Cookie: x=1',
      '/a\u0000b',
      '/a\u007fb',
      '/signon',
      '/signon/?server=2',
    ]) {
      expect(safeReturn(bad, '/signon'), JSON.stringify(bad)).toBe('/')
    }
  })
})
