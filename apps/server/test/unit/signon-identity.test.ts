import { describe, expect, it } from 'vitest'
import {
  type AppIdentitySource,
  IdentityRejected,
  cloudflareAccess,
  firstOf,
  netbirdProxy,
  trustedHeader,
} from '../../src/auth/identity/index.ts'
import { Jwks } from '../../src/auth/identity/jwt.ts'
import { type FakeKey, makeKey, signJwt } from './fixtures/fake-idp.ts'

const TEAM = 'https://team.cloudflareaccess.com'
const AUD = 'aud-tag-1'
const NOW = 1_800_000_000_000
const ctx = { clientIp: '203.0.113.9', peerIp: '10.0.0.2' }
const req = (headers: Record<string, string> = {}) => new Request('https://db.example/signon/', { headers })

function certs(keys: FakeKey[]) {
  const calls: string[] = []
  return {
    calls,
    fetch: async (url: string) => {
      calls.push(url)
      return new Response(JSON.stringify({ keys: keys.map((k) => k.jwk) }))
    },
  }
}
const claims = (extra: Record<string, unknown> = {}) => ({
  iss: TEAM,
  aud: [AUD],
  exp: NOW / 1000 + 60,
  email: 'ada@example.com',
  sub: '7335d417',
  ...extra,
})
const rejected = async (p: Promise<unknown>) => {
  const e = await p.catch((err: unknown) => err)
  expect(e).toBeInstanceOf(IdentityRejected)
  return (e as IdentityRejected).message
}

describe('Cloudflare Access', () => {
  const key = makeKey('cf1')
  const jwks = certs([key])
  const source = cloudflareAccess({
    teamDomain: `${TEAM}/`,
    audience: AUD,
    fetch: jwks.fetch,
    now: () => NOW,
  })
  const token = (c: Record<string, unknown>, k = key, header = {}) => ({
    'Cf-Access-Jwt-Assertion': signJwt(k, c, header),
  })

  it('has nothing to say without its header', async () => {
    expect(await source.identify(req(), ctx)).toBeNull()
    expect(await source.identify(req({ 'Cf-Access-Jwt-Assertion': '' }), ctx)).toBeNull()
  })

  it('verifies a person against the team keys', async () => {
    expect(await source.identify(req(token(claims({ custom: { name: 'Ada L' } }))), ctx)).toEqual({
      subject: '7335d417',
      email: 'ada@example.com',
      displayName: 'Ada L',
      kind: 'person',
      verified: true,
      source: 'cloudflare-access',
    })
    expect(jwks.calls).toEqual([`${TEAM}/cdn-cgi/access/certs`])
    // the keys are cached
    await source.identify(req(token(claims({ aud: AUD }))), ctx)
    expect(jwks.calls).toHaveLength(1)
    expect(source.logoutUrl).toBe(`${TEAM}/cdn-cgi/access/logout`)
  })

  it('verifies a service token', async () => {
    const svc = {
      iss: TEAM,
      aud: [AUD],
      exp: NOW / 1000 + 60,
      sub: '',
      common_name: '88bf3b6d86161464f6509f7219099e57.access',
    }
    expect(await source.identify(req(token(svc)), ctx)).toEqual({
      subject: '88bf3b6d86161464f6509f7219099e57.access',
      displayName: 'Service token 88bf3b6d',
      kind: 'service',
      verified: true,
      source: 'cloudflare-access',
    })
  })

  it('refuses what does not check out', async () => {
    const other = makeKey('cf1')
    for (const headers of [
      { 'Cf-Access-Jwt-Assertion': 'not-a-jwt' },
      { 'Cf-Access-Jwt-Assertion': 'a.b.c' },
      token(claims(), other), // signed by someone else under the same key id
      token(claims({ iss: 'https://evil.cloudflareaccess.com' })),
      token(claims({ aud: ['other'] })),
      token(claims({ exp: NOW / 1000 - 1 })),
      token(claims({ exp: undefined })),
      token(claims({ email: undefined, sub: 'x' })), // neither a person nor a service
      token(claims(), key, { alg: 'none' }),
      token(claims(), key, { kid: undefined }),
      token(claims(), makeKey('cf1', 'ES256')),
    ]) {
      await rejected(source.identify(req(headers as Record<string, string>), ctx))
    }
  })

  it('believes a key the provider has just rotated in, without a wait', async () => {
    let now = NOW
    const rotating = [makeKey('old')]
    const served = certs(rotating)
    const s = cloudflareAccess({ teamDomain: TEAM, audience: AUD, fetch: served.fetch, now: () => now })
    await s.identify(req({ 'Cf-Access-Jwt-Assertion': signJwt(rotating[0] as FakeKey, claims()) }), ctx)
    const fresh = makeKey('new')
    rotating.push(fresh)
    now += 1000
    const next = { 'Cf-Access-Jwt-Assertion': signJwt(fresh, claims({ exp: NOW / 1000 + 7200 })) }
    expect((await s.identify(req(next), ctx))?.verified).toBe(true)
    expect(served.calls).toHaveLength(2)
    // known now: no further fetch until the hour is over
    await s.identify(req(next), ctx)
    expect(served.calls).toHaveLength(2)
    now += 3600_001
    await s.identify(req(next), ctx)
    expect(served.calls).toHaveLength(3)
  })

  it('rations the refetches forged key ids can cause', async () => {
    let now = NOW
    const key = makeKey('cf1')
    const served = certs([key])
    const s = cloudflareAccess({ teamDomain: TEAM, audience: AUD, fetch: served.fetch, now: () => now })
    await s.identify(req({ 'Cf-Access-Jwt-Assertion': signJwt(key, claims()) }), ctx)
    expect(served.calls).toHaveLength(1)
    const other = makeKey('other')
    const forged = (kid: string) => ({ 'Cf-Access-Jwt-Assertion': signJwt(other, claims(), { kid }) })
    // the same unknown key id asks once in ten seconds
    for (let i = 0; i < 5; i++)
      expect(await rejected(s.identify(req(forged('x1')), ctx))).toBe('unknown signing key')
    expect(served.calls).toHaveLength(2)
    // and all key ids together twice
    for (let i = 2; i < 40; i++) await rejected(s.identify(req(forged(`x${i}`)), ctx))
    expect(served.calls).toHaveLength(3)
    now += 9_999
    await rejected(s.identify(req(forged('y1')), ctx))
    expect(served.calls).toHaveLength(3)
    now += 2
    await rejected(s.identify(req(forged('y2')), ctx))
    expect(served.calls).toHaveLength(4)
    // the real key was never in doubt
    expect(
      (await s.identify(req({ 'Cf-Access-Jwt-Assertion': signJwt(key, claims()) }), ctx))?.verified,
    ).toBe(true)
    expect(served.calls).toHaveLength(4)
  })

  it('reads the claims unverified when the team domain and audience are not configured', async () => {
    const fetched: string[] = []
    const open = cloudflareAccess({
      fetch: async (u) => {
        fetched.push(u)
        return new Response('{}')
      },
    })
    const forged = signJwt(makeKey('x'), { email: 'ada@example.com', sub: 's', exp: 1 })
    expect(await open.identify(req({ 'Cf-Access-Jwt-Assertion': forged }), ctx)).toMatchObject({
      subject: 's',
      email: 'ada@example.com',
      displayName: 'ada@example.com',
      verified: false,
    })
    expect(fetched).toEqual([])
    await rejected(open.identify(req({ 'Cf-Access-Jwt-Assertion': 'x.y' }), ctx))
    // only one of the two is not enough to verify
    const half = cloudflareAccess({ teamDomain: TEAM })
    expect((await half.identify(req({ 'Cf-Access-Jwt-Assertion': forged }), ctx))?.verified).toBe(false)
  })
})

describe('signing keys', () => {
  it('reports a key set that cannot be fetched', async () => {
    const jwks = new Jwks('https://idp.example/keys', async () => new Response('', { status: 503 }))
    await expect(jwks.keys('k')).rejects.toThrow(/HTTP 503/)
  })
})

describe('trusted headers', () => {
  it('needs a list of proxies', () => {
    expect(() => netbirdProxy({ trustedProxies: [] })).toThrow(/trustedProxies/)
    expect(() => trustedHeader({ trustedProxies: [' '], userHeader: 'X-User' })).toThrow(/trustedProxies/)
  })

  const netbird = netbirdProxy({ trustedProxies: ['100.64.0.0/10', '10.0.0.2', 'fd00::/8'] })

  it('reads the NetBird proxy headers from the proxy', async () => {
    expect(await netbird.identify(req(), ctx)).toBeNull()
    expect(
      await netbird.identify(
        req({ 'X-NetBird-User': 'ada@example.com', 'X-NetBird-Groups': 'dba, eng ,,ops' }),
        ctx,
      ),
    ).toEqual({
      subject: 'ada@example.com',
      email: 'ada@example.com',
      groups: ['dba', 'eng', 'ops'],
      kind: 'person',
      verified: false,
      source: 'netbird-proxy',
    })
    for (const peerIp of ['100.92.1.7', '::ffff:10.0.0.2', 'fd12::1']) {
      expect(
        await netbird.identify(req({ 'X-NetBird-User': 'u-1' }), { clientIp: '', peerIp }),
      ).toMatchObject({
        subject: 'u-1',
      })
    }
    // an id that is not an address gives no email
    expect(await netbird.identify(req({ 'X-NetBird-User': 'u-1' }), ctx)).not.toHaveProperty('email')
  })

  it('refuses the headers from any other peer', async () => {
    for (const peerIp of ['203.0.113.9', '10.0.0.3', '100.128.0.1', '2001:db8::1', '']) {
      const message = await rejected(
        netbird.identify(req({ 'X-NetBird-User': 'ada@example.com' }), { clientIp: '10.0.0.2', peerIp }),
      )
      expect(message).toMatch(/trusted proxy/)
    }
    // the forwarded client address is no substitute for the peer, also when the peer is not known
    expect(
      await rejected(netbird.identify(req({ 'X-NetBird-User': 'u' }), { clientIp: '10.0.0.2' })),
    ).toMatch(/trusted proxy/)
  })

  it('takes configurable header names', async () => {
    const source = trustedHeader({
      id: 'oauth2-proxy',
      trustedProxies: ['10.0.0.2'],
      userHeader: 'X-Auth-Request-User',
      emailHeader: 'X-Auth-Request-Email',
      nameHeader: 'X-Auth-Request-Preferred-Username',
      groupsHeader: 'X-Auth-Request-Groups',
      groupsSeparator: ';',
      logoutUrl: '/oauth2/sign_out',
    })
    expect(
      await source.identify(
        req({
          'X-Auth-Request-User': 'u-77',
          'X-Auth-Request-Email': 'ada@example.com',
          'X-Auth-Request-Preferred-Username': 'ada',
          'X-Auth-Request-Groups': 'a;b',
        }),
        ctx,
      ),
    ).toEqual({
      subject: 'u-77',
      email: 'ada@example.com',
      displayName: 'ada',
      groups: ['a', 'b'],
      kind: 'person',
      verified: false,
      source: 'oauth2-proxy',
    })
    expect(source.logoutUrl).toBe('/oauth2/sign_out')
    // an email header is configured and absent: the user id is not taken for one
    expect(await source.identify(req({ 'X-Auth-Request-User': 'a@b' }), ctx)).not.toHaveProperty('email')
  })
})

describe('firstOf', () => {
  const fixed = (id: string, subject: string | null | Error): AppIdentitySource => ({
    id,
    async identify() {
      if (subject instanceof Error) throw subject
      return subject === null ? null : { subject, kind: 'person', verified: true, source: id }
    },
  })

  it('asks the sources in order', async () => {
    expect(
      (await firstOf(fixed('a', null), fixed('b', 'B'), fixed('c', 'C')).identify(req(), ctx))?.source,
    ).toBe('b')
    expect(await firstOf(fixed('a', null)).identify(req(), ctx)).toBeNull()
    expect(firstOf(fixed('a', null), fixed('b', null)).id).toBe('first-of(a,b)')
  })

  it('stops at a source that refuses', async () => {
    const chain = firstOf(fixed('a', new IdentityRejected('a', 'forged')), fixed('b', 'B'))
    expect(await rejected(chain.identify(req(), ctx))).toBe('forged')
  })

  it('takes the interactive parts of the first source that has them', async () => {
    const interactive: AppIdentitySource = {
      ...fixed('i', null),
      logoutUrl: 'https://idp.example/logout',
      loginRedirect: async (_r, returnTo) =>
        new Response(null, { status: 302, headers: { Location: `/login?to=${returnTo}` } }),
      handleCallback: async () => ({
        identity: { subject: 's', kind: 'person', verified: true, source: 'i' },
        returnTo: '/x',
      }),
    }
    const chain = firstOf(fixed('a', null), interactive)
    const away = (await chain.loginRedirect?.(req(), '/db')) as Response
    expect(away.headers.get('Location')).toBe('/login?to=/db')
    expect(await chain.handleCallback?.(req())).toMatchObject({ returnTo: '/x' })
    expect(chain.logoutUrl).toBe('https://idp.example/logout')
    expect(firstOf(fixed('a', null)).loginRedirect).toBeUndefined()
  })
})
