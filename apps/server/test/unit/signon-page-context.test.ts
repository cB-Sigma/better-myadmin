import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig, serverDefaults } from '@bettermyadmin/config'
import { Hono } from 'hono'
import { afterAll, describe, expect, it } from 'vitest'
import type { AppDeps, AppEnv } from '../../src/app.ts'
import { signonPages } from '../../src/auth/signon-page.ts'
import { decodeSignonSession, signonRedirect } from '../../src/auth/signon.ts'
import type { AppConfig, ServerConfig } from '../../src/config.ts'

/**
 * The SignonPage contract: a module written before the pipeline existed gets what it always got,
 * and `ctx.signon` is one more field. No database: nothing here signs on.
 */
const dir = mkdtempSync(join(tmpdir(), 'bma-signon-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const probe = join(dir, 'probe.mjs')
writeFileSync(
  probe,
  `export default (request, ctx) => Response.json({
     keys: Object.keys(ctx).sort(),
     server: ctx.server.index,
     servers: ctx.signon.servers,
     has: ['signOn', 'page', 'agentCredentials', 'ensureLogin', 'loginName', 'lockLogin', 'unlockLogin', 'sessionCookie']
       .filter((k) => typeof ctx.signon[k] === 'function'),
     sources: Object.keys(ctx.signon.sources).sort(),
     policies: Object.keys(ctx.signon.policies).sort(),
     name: ctx.signon.loginName('ada@example.com'),
     tooLong: (() => { try { return ctx.signon.loginName('a'.repeat(33)) } catch (e) { return e.message } })(),
   })`,
)

const server = (extra: Partial<ServerConfig>): ServerConfig =>
  ({ ...serverDefaults(), auth_type: 'signon', ...extra }) as ServerConfig
const SECRET = 'unit-test-blowfish-secret-0123456789'
const cfg = {
  ...defaultConfig(),
  blowfish_secret: SECRET,
  Servers: {
    '1': server({ host: 'db1', SignonURL: '/signon/', SignonPage: probe, SignonSession: 'SignonA' }),
    '2': server({
      host: 'db2',
      verbose: 'Second',
      SignonURL: '/signon/',
      SignonPage: probe,
      SignonSession: 'SignonB',
    }),
    '3': server({
      host: 'db3',
      SignonSession: 'SignonSession',
      SignonURL: '/legacy/',
      SignonPage: join(process.cwd(), 'apps/server/examples/signon-page.mjs'),
    }),
    '4': server({
      host: 'db4',
      SignonSession: 'SignonCf',
      SignonURL: '/cf/',
      SignonPage: join(process.cwd(), 'apps/server/examples/signon-cloudflare.mjs'),
    }),
    '5': server({
      host: 'db5',
      SignonSession: 'SignonNb',
      SignonURL: '/nb/',
      SignonPage: join(process.cwd(), 'apps/server/examples/signon-netbird.mjs'),
    }),
  },
} as unknown as AppConfig

const app = new Hono<AppEnv>()
app.use('*', signonPages({ cfg } as AppDeps))
app.get('*', (c) => c.text('not a sign-on page', 404))

describe('SignonPage context', () => {
  it('adds the pipeline to what a module receives', async () => {
    const body = (await (await app.request('/signon/')).json()) as Record<string, unknown>
    expect(body).toEqual({
      keys: ['clientIp', 'returnTo', 'server', 'session', 'sessionCookie', 'signon'],
      server: 1,
      servers: [
        { index: 1, name: 'db1', engine: 'mysql', canProvision: true },
        { index: 2, name: 'Second', engine: 'mysql', canProvision: true },
      ],
      has: [
        'signOn',
        'page',
        'agentCredentials',
        'ensureLogin',
        'loginName',
        'lockLogin',
        'unlockLogin',
        'sessionCookie',
      ],
      sources: ['cloudflareAccess', 'firstOf', 'netbirdProxy', 'oidc', 'trustedHeader'],
      policies: ['hmac', 'legacy'],
      name: 'ada@example.com',
      tooLong: 'The user name is longer than 32 characters',
    })
  })

  it('serves the server ?server=N names when several share the page', async () => {
    const at = async (path: string) => ((await (await app.request(path)).json()) as { server: number }).server
    expect(await at('/signon/?server=2')).toBe(2)
    expect(await at('/signon/callback?server=2&code=x')).toBe(2)
    // not a server of this page: the first one, as before
    expect(await at('/signon/?server=3')).toBe(1)
    expect(await at('/signon/?server=9')).toBe(1)
  })

  it('leaves a module written before the pipeline as it was', async () => {
    const res = await app.request('/legacy/', {
      method: 'POST',
      body: new URLSearchParams({ user: 'root', password: 'secret' }),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    })
    expect(res.status).toBe(302)
    const [pair, ...attrs] = (res.headers.get('Set-Cookie') ?? '').split('; ')
    // SignonCookieParams defaults
    expect(attrs).toEqual(['Path=/'])
    const value = decodeURIComponent((pair as string).replace('SignonSession=', ''))
    // the SignonSession holds exactly the keys the module wrote
    expect(decodeSignonSession(SECRET, value)).toEqual({
      PMA_single_signon_user: 'root',
      PMA_single_signon_password: 'secret',
    })
  })
})

describe('the example modules', () => {
  it('answer a request without an identity, and refuse a header from an untrusted peer', async () => {
    process.env.TRUSTED_PROXIES = '100.64.0.5'
    process.env.SIGNON_SECRET = 'x'.repeat(32)
    try {
      expect((await app.request('/cf/')).status).toBe(401)
      expect((await app.request('/cf/', { headers: { 'Cf-Access-Jwt-Assertion': 'forged' } })).status).toBe(
        403,
      )
      expect((await app.request('/nb/')).status).toBe(401)
      // app.request has no socket: the peer is unknown, so the header is not believed
      const res = await app.request('/nb/', { headers: { 'X-NetBird-User': 'ada@example.com' } })
      expect(res.status).toBe(403)
      expect(await res.text()).toContain('not a trusted proxy')
      const out = await app.request('/nb/?logout')
      expect(out.headers.get('Set-Cookie')).toMatch(/^SignonNb=; Max-Age=0/)
    } finally {
      Reflect.deleteProperty(process.env, 'TRUSTED_PROXIES')
      Reflect.deleteProperty(process.env, 'SIGNON_SECRET')
    }
  })
})

describe('the redirect to SignonURL', () => {
  const servers = cfg.Servers as Record<string, ServerConfig>
  it('is SignonURL as configured for a server with a page of its own', () => {
    expect(signonRedirect(servers, 3, servers['3'] as ServerConfig)).toBe('/legacy/')
    const external = server({ SignonURL: 'https://sso.example/login?app=db' })
    expect(signonRedirect({ ...servers, '4': external, '5': external }, 4, external)).toBe(
      'https://sso.example/login?app=db',
    )
  })

  it('names the server when several share one SignonPage', () => {
    expect(signonRedirect(servers, 2, servers['2'] as ServerConfig)).toBe('/signon/?server=2')
    const q = server({ SignonURL: '/sso/?x=1#top', SignonPage: probe })
    expect(signonRedirect({ '1': q, '2': q }, 2, q)).toBe('/sso/?x=1&server=2#top')
  })
})
