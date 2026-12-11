import { describe, expect, it } from 'vitest'
import { IdentityRejected, type OidcOptions, groupsOf, oidc } from '../../src/auth/identity/index.ts'
import { SecretBox } from '../../src/session/crypto.ts'
import { type FakeIdp, fakeIdp, makeKey, signJwt } from './fixtures/fake-idp.ts'

const NOW = 1_800_000_000_000
const CLIENT = 'bettermyadmin'
const REDIRECT = 'https://db.example/signon/callback'
const ctx = { clientIp: '203.0.113.9' }
const box = new SecretBox('unit-test-secret', 'signon-oidc')

function setup(extra: Partial<OidcOptions> = {}, idp: FakeIdp = fakeIdp(), secret = true) {
  let now = NOW
  const source = oidc({
    issuer: idp.issuer,
    clientId: CLIENT,
    ...(secret ? { clientSecret: 's3cret/+ :' } : {}),
    redirectUri: REDIRECT,
    seal: (p) => box.encrypt(p),
    unseal: (s) => box.decrypt(s),
    fetch: idp.fetch,
    now: () => now,
    ...extra,
  })
  return {
    idp,
    source,
    tick: (ms: number) => {
      now += ms
    },
  }
}

/** The browser's part: follows the redirect, and comes back with the provider's code. */
async function start(source: ReturnType<typeof oidc>, returnTo = '/s/1/db/shop') {
  const res = (await source.loginRedirect?.(new Request('https://db.example/signon/'), returnTo)) as Response
  const location = new URL(res.headers.get('Location') ?? '')
  const cookie = (res.headers.get('Set-Cookie') ?? '').split(';')[0] as string
  return { res, location, cookie, q: location.searchParams }
}
const callback = (query: string, cookie: string) =>
  new Request(`${REDIRECT}?${query}`, { headers: { Cookie: `other=1; ${cookie}` } })
const idClaims = (idp: FakeIdp, nonce: string | null, extra: Record<string, unknown> = {}) => ({
  iss: idp.issuer,
  aud: CLIENT,
  sub: 'u-123',
  exp: NOW / 1000 + 300,
  iat: NOW / 1000,
  ...(nonce !== null ? { nonce } : {}),
  email: 'ada@example.com',
  email_verified: true,
  name: 'Ada Lovelace',
  groups: ['dba', 'eng'],
  ...extra,
})
const rejected = async (p: Promise<unknown> | undefined) => {
  const e = await (p as Promise<unknown>).catch((err: unknown) => err)
  expect(e).toBeInstanceOf(IdentityRejected)
  return (e as IdentityRejected).message
}

describe('the authorization code flow', () => {
  it('redirects with state, nonce and a PKCE challenge, and keeps them in a sealed cookie', async () => {
    const { source, idp } = setup()
    const { res, location, q } = await start(source)
    expect(res.status).toBe(302)
    expect(`${location.origin}${location.pathname}`).toBe(`${idp.issuer}/authorize`)
    expect(Object.fromEntries(q)).toMatchObject({
      response_type: 'code',
      client_id: CLIENT,
      redirect_uri: REDIRECT,
      scope: 'openid email profile',
      code_challenge_method: 'S256',
    })
    for (const k of ['state', 'nonce', 'code_challenge']) expect(q.get(k)?.length).toBeGreaterThanOrEqual(32)
    const setCookie = res.headers.get('Set-Cookie') ?? ''
    expect(setCookie).toMatch(/^bma_oidc=[^;]+; Max-Age=600; Path=\/signon; HttpOnly; Secure; SameSite=Lax$/)
    // nothing readable in it
    expect(setCookie).not.toContain(q.get('state') as string)
    expect(setCookie).not.toContain(q.get('nonce') as string)
    // a second start is a different flow
    expect((await start(source)).q.get('state')).not.toBe(q.get('state'))
  })

  it('exchanges the code and returns the verified identity with its groups', async () => {
    const { source, idp } = setup()
    const { q, cookie } = await start(source)
    idp.codes.set('c1', {
      claims: idClaims(idp, q.get('nonce')),
      challenge: q.get('code_challenge') as string,
    })
    const done = await source.handleCallback?.(callback(`code=c1&state=${q.get('state')}`, cookie))
    expect(done).toEqual({
      identity: {
        subject: 'u-123',
        email: 'ada@example.com',
        displayName: 'Ada Lovelace',
        groups: ['dba', 'eng'],
        kind: 'person',
        verified: true,
        source: 'oidc',
      },
      returnTo: '/s/1/db/shop',
      setCookies: ['bma_oidc=; Max-Age=0; Path=/signon; HttpOnly; Secure; SameSite=Lax'],
    })
    const sent = idp.tokenRequests[0]
    expect(Object.fromEntries(sent?.form ?? [])).toMatchObject({
      grant_type: 'authorization_code',
      code: 'c1',
      redirect_uri: REDIRECT,
      client_id: CLIENT,
    })
    expect(sent?.form.has('client_secret')).toBe(false)
    // client_secret_basic, both parts form-encoded
    expect(Buffer.from((sent?.headers.Authorization ?? '').replace('Basic ', ''), 'base64').toString()).toBe(
      'bettermyadmin:s3cret%2F%2B+%3A',
    )
    // discovery and the keys were read once
    expect(idp.calls.filter((c) => c.endsWith('openid-configuration'))).toHaveLength(1)
    expect(idp.calls.filter((c) => c.endsWith('/keys'))).toHaveLength(1)
  })

  it('sends the secret in the body when asked, and none for a public client', async () => {
    const post = setup({ clientAuth: 'post' })
    let s = await start(post.source)
    post.idp.codes.set('c', {
      claims: idClaims(post.idp, s.q.get('nonce')),
      challenge: s.q.get('code_challenge') as string,
    })
    await post.source.handleCallback?.(callback(`code=c&state=${s.q.get('state')}`, s.cookie))
    expect(post.idp.tokenRequests[0]?.form.get('client_secret')).toBe('s3cret/+ :')
    expect(post.idp.tokenRequests[0]?.headers.Authorization).toBeUndefined()

    const pub = setup({}, fakeIdp(), false)
    s = await start(pub.source)
    pub.idp.codes.set('c', {
      claims: idClaims(pub.idp, s.q.get('nonce')),
      challenge: s.q.get('code_challenge') as string,
    })
    await pub.source.handleCallback?.(callback(`code=c&state=${s.q.get('state')}`, s.cookie))
    expect(pub.idp.tokenRequests[0]?.form.has('client_secret')).toBe(false)
    expect(pub.idp.tokenRequests[0]?.headers.Authorization).toBeUndefined()
  })

  it('reads groups from a configurable claim, also a nested one or a single string', async () => {
    for (const [groupsClaim, extra, want] of [
      ['roles', { roles: ['a', 7, 'b'], groups: undefined }, ['a', 'b']],
      ['realm_access.roles', { realm_access: { roles: ['admin'] }, groups: undefined }, ['admin']],
      ['https://example.com/groups', { 'https://example.com/groups': 'solo', groups: undefined }, ['solo']],
      ['groups', { groups: undefined }, undefined],
    ] as const) {
      const { source, idp } = setup({ groupsClaim })
      const { q, cookie } = await start(source)
      idp.codes.set('c', {
        claims: idClaims(idp, q.get('nonce'), extra),
        challenge: q.get('code_challenge') as string,
      })
      const done = (await source.handleCallback?.(callback(`code=c&state=${q.get('state')}`, cookie))) as {
        identity: { groups?: readonly string[] }
      }
      expect(done.identity.groups).toEqual(want)
    }
    expect(groupsOf(['a', '', 1])).toEqual(['a'])
    expect(groupsOf({})).toBeUndefined()
  })

  it('adds what only UserInfo has, and refuses a UserInfo of another subject', async () => {
    const { source, idp } = setup({ userInfo: true, scopes: ['openid', 'groups'] })
    let s = await start(source)
    expect(s.q.get('scope')).toBe('openid groups')
    idp.userInfo = { sub: 'u-123', groups: ['from-userinfo'], email: 'other@example.com' }
    idp.codes.set('c', {
      claims: idClaims(idp, s.q.get('nonce'), { groups: undefined }),
      challenge: s.q.get('code_challenge') as string,
    })
    const done = (await source.handleCallback?.(callback(`code=c&state=${s.q.get('state')}`, s.cookie))) as {
      identity: { groups?: readonly string[]; email?: string }
    }
    expect(done.identity.groups).toEqual(['from-userinfo'])
    // the signed token wins where both have a claim
    expect(done.identity.email).toBe('ada@example.com')

    s = await start(source)
    idp.userInfo = { sub: 'someone-else', groups: ['admins'] }
    idp.codes.set('c', {
      claims: idClaims(idp, s.q.get('nonce')),
      challenge: s.q.get('code_challenge') as string,
    })
    expect(
      await rejected(source.handleCallback?.(callback(`code=c&state=${s.q.get('state')}`, s.cookie))),
    ).toMatch(/another subject/)
  })

  it('refuses a callback that does not belong to the flow', async () => {
    const { source, idp, tick } = setup()
    const { q, cookie } = await start(source)
    const grant = () =>
      idp.codes.set('c', {
        claims: idClaims(idp, q.get('nonce')),
        challenge: q.get('code_challenge') as string,
      })
    grant()
    // no cookie, a cookie of another secret, another state, no code, the provider's error
    expect(
      await rejected(source.handleCallback?.(new Request(`${REDIRECT}?code=c&state=${q.get('state')}`))),
    ).toMatch(/Start again/)
    const foreign = `bma_oidc=${new SecretBox('other', 'signon-oidc').encrypt('{}')}`
    await rejected(source.handleCallback?.(callback(`code=c&state=${q.get('state')}`, foreign)))
    expect(await rejected(source.handleCallback?.(callback('code=c&state=forged', cookie)))).toMatch(
      /this browser/,
    )
    await rejected(source.handleCallback?.(callback(`state=${q.get('state')}`, cookie)))
    expect(
      await rejected(
        source.handleCallback?.(
          callback(`error=access_denied&error_description=No+access&state=${q.get('state')}`, cookie),
        ),
      ),
    ).toMatch(/No access/)
    // none of these spent the code
    expect(idp.tokenRequests).toHaveLength(0)
    // an unknown code: the provider's answer is reported
    expect(
      await rejected(source.handleCallback?.(callback(`code=zz&state=${q.get('state')}`, cookie))),
    ).toMatch(/unknown code/)
    // too late
    tick(601_000)
    await rejected(source.handleCallback?.(callback(`code=c&state=${q.get('state')}`, cookie)))
  })

  it('refuses an ID token that does not check out', async () => {
    const stranger = makeKey('k1')
    const cases: [Record<string, unknown> | 'nonce' | 'key', RegExp][] = [
      ['nonce', /this sign-on/],
      ['key', /signature/],
      [{ iss: 'https://evil.example' }, /another issuer/],
      [{ aud: 'someone-else' }, /another audience/],
      [{ aud: [CLIENT, 'x'], azp: 'x' }, /another client/],
      [{ exp: NOW / 1000 - 120 }, /expired/],
      [{ nbf: NOW / 1000 + 600 }, /not valid yet/],
      [{ sub: '' }, /no subject/],
      [{ email_verified: false }, /not verified/],
    ]
    for (const [change, message] of cases) {
      const { source, idp } = setup()
      const { q, cookie } = await start(source)
      idp.codes.set('c', {
        claims: idClaims(
          idp,
          change === 'nonce' ? 'another' : q.get('nonce'),
          typeof change === 'object' ? change : {},
        ),
        challenge: q.get('code_challenge') as string,
        ...(change === 'key' ? { key: stranger } : {}),
      })
      expect(
        await rejected(source.handleCallback?.(callback(`code=c&state=${q.get('state')}`, cookie))),
      ).toMatch(message)
    }
  })

  it('accepts ES256 and PS256 keys and never an unsigned token', async () => {
    for (const alg of ['ES256', 'PS256'] as const) {
      const idp = fakeIdp()
      idp.keys = [makeKey('e1', alg)]
      const { source } = setup({}, idp)
      const { q, cookie } = await start(source)
      idp.codes.set('c', {
        claims: idClaims(idp, q.get('nonce')),
        challenge: q.get('code_challenge') as string,
      })
      expect(
        await source.handleCallback?.(callback(`code=c&state=${q.get('state')}`, cookie)),
      ).toHaveProperty('identity')
    }
    const { source, idp } = setup({ bearer: true })
    const none = signJwt(idp.keys[0] as never, idClaims(idp, null), { alg: 'none' })
    await rejected(
      source.identify(
        new Request('https://db.example/api', { headers: { Authorization: `Bearer ${none}` } }),
        ctx,
      ),
    )
  })

  it('refuses a discovery document of another issuer', async () => {
    const idp = fakeIdp('https://idp.example')
    const source = oidc({
      issuer: 'https://idp.example/tenant',
      clientId: CLIENT,
      redirectUri: REDIRECT,
      seal: (p) => p,
      unseal: (s) => s,
      fetch: async (url, init) => idp.fetch(url.replace('/tenant', ''), init),
    })
    await expect(source.loginRedirect?.(new Request('https://db.example/signon/'), '/')).rejects.toThrow(
      /issuer/,
    )
  })
})

describe('bearer tokens', () => {
  const bearer = (token: string) =>
    new Request('https://db.example/api/agent/v1/x', { headers: { Authorization: `Bearer ${token}` } })

  it('are ignored unless enabled', async () => {
    const { source, idp } = setup()
    expect(await source.identify(bearer(signJwt(idp.keys[0] as never, idClaims(idp, null))), ctx)).toBeNull()
    expect(idp.calls).toEqual([])
  })

  it('identify a person or a service', async () => {
    const { source, idp } = setup({ bearer: true })
    const key = idp.keys[0] as never
    expect(await source.identify(new Request('https://db.example/'), ctx)).toBeNull()
    expect(await source.identify(bearer('opaque-token'), ctx)).toBeNull()
    expect(await source.identify(bearer(signJwt(key, idClaims(idp, null))), ctx)).toMatchObject({
      subject: 'u-123',
      kind: 'person',
      verified: true,
      groups: ['dba', 'eng'],
    })
    const machine = {
      iss: idp.issuer,
      aud: CLIENT,
      sub: 'svc-backup',
      client_id: 'svc-backup',
      exp: NOW / 1000 + 60,
      groups: ['machines'],
    }
    expect(await source.identify(bearer(signJwt(key, machine)), ctx)).toEqual({
      subject: 'svc-backup',
      groups: ['machines'],
      kind: 'service',
      verified: true,
      source: 'oidc',
    })
    await rejected(source.identify(bearer(signJwt(key, { ...machine, aud: 'another-api' })), ctx))
    await rejected(source.identify(bearer(signJwt(makeKey('k1'), machine)), ctx))
  })

  it('take a token for a service only on the mark of the client credentials grant', async () => {
    const { source, idp } = setup({ bearer: true })
    const key = idp.keys[0] as never
    const base = { iss: idp.issuer, aud: CLIENT, exp: NOW / 1000 + 60 }
    const kindOf = async (claims: Record<string, unknown>, s = source) =>
      (await s.identify(bearer(signJwt(key, { ...base, ...claims })), ctx))?.kind
    // a person's access token often has no email: that does not make it a client's
    expect(await kindOf({ sub: 'u-9' })).toBe('person')
    expect(await kindOf({ sub: 'u-9', azp: 'web-app', client_id: 'web-app' })).toBe('person')
    expect(await kindOf({ sub: 'job', client_id: 'job' })).toBe('service')
    expect(await kindOf({ sub: 'job', azp: 'job' })).toBe('service')
    expect(await kindOf({ sub: 'job', cid: 'job' })).toBe('service')
    expect(await kindOf({ sub: 'job@clients', azp: 'job', gty: 'client-credentials' })).toBe('service')
    expect(await kindOf({ sub: 'job@clients', azp: 'job' })).toBe('service')
    expect(await kindOf({ sub: 'oid-1', idtyp: 'app' })).toBe('service')
    expect(await kindOf({ sub: 'u-9', idtyp: 'user', gty: 'password' })).toBe('person')
    const never = setup({ bearer: { service: 'never' } }, idp)
    expect(await kindOf({ sub: 'job', client_id: 'job' }, never.source)).toBe('person')
    const own = setup({ bearer: { service: (c) => c.typ_of === 'machine' } }, idp)
    expect(await kindOf({ sub: 'x', typ_of: 'machine' }, own.source)).toBe('service')
    expect(await kindOf({ sub: 'job', client_id: 'job' }, own.source)).toBe('person')
  })

  it('take a configured audience', async () => {
    const { source, idp } = setup({ bearer: { audience: 'https://db.example' } })
    const token = signJwt(idp.keys[0] as never, {
      iss: idp.issuer,
      aud: 'https://db.example',
      sub: 's',
      exp: NOW / 1000 + 60,
    })
    expect((await source.identify(bearer(token), ctx))?.subject).toBe('s')
  })
})
