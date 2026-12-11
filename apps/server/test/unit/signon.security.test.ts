import { describe, expect, it } from 'vitest'
import { allOf, allowClients, allowEmailDomains, allowGroups, anyOf, httpGate } from '../../src/auth/gates.ts'
import { cloudflareAccess, trustedHeader } from '../../src/auth/identity/index.ts'
import type { Identity } from '../../src/auth/identity/types.ts'
import { signonPagePath } from '../../src/auth/signon-context.ts'

/**
 * Security review (docs/architecture/21-neutral-api-security-review.md), area 8: the pieces of the
 * sign-on pipeline that decide who a request is and whether it may sign on.
 */
const person = (over: Partial<Identity> = {}): Identity => ({
  subject: 'u1',
  email: 'ada@corp.example',
  groups: ['staff'],
  kind: 'person',
  verified: true,
  source: 'oidc',
  ...over,
})
const service = (over: Partial<Identity> = {}): Identity => ({
  subject: 'client-1',
  kind: 'service',
  verified: true,
  source: 'oidc',
  ...over,
})
const server = { index: 1, name: 'pg', engine: 'postgresql' }
const b64u = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
const jwt = (claims: Record<string, unknown>, alg = 'none') => `${b64u({ alg, typ: 'JWT' })}.${b64u(claims)}.`

describe('the gates', () => {
  it('a list of groups, domains or clients admits exactly its members of its own kind', async () => {
    const groups = allowGroups(['dba'])
    expect((await groups(person({ groups: ['dba'] }), server)).allow).toBe(true)
    for (const g of [['staff'], [], ['DBA'], ['dba '], ['dbaa'], undefined]) {
      expect((await groups(person({ groups: g as string[] }), server)).allow).toBe(false)
    }
    const domains = allowEmailDomains(['corp.example'])
    expect((await domains(person(), server)).allow).toBe(true)
    expect((await domains(person({ email: 'ada@CORP.EXAMPLE' }), server)).allow).toBe(true)
    for (const email of [
      'ada@evil.example',
      'ada@corp.example.evil.example',
      'ada@evilcorp.example',
      'ada@sub.corp.example',
      'corp.example',
      '@corp.example',
      'ada@corp.example ',
      'ada@corp.example\u0000@evil.example',
      'ada@corp.example@evil.example',
      'ada@corp.examp1e',
      '',
      undefined,
    ]) {
      expect([email, (await domains(person({ email: email as string }), server)).allow]).toEqual([
        email,
        false,
      ])
    }
    const clients = allowClients(['client-1'])
    expect((await clients(service(), server)).allow).toBe(true)
    expect((await clients(service({ subject: 'client-2' }), server)).allow).toBe(false)
    expect((await clients(service({ subject: 'client-1 ' }), server)).allow).toBe(false)
  })

  // DEFECT S-16 (medium): each list gate decides for one kind of identity and answers "allow" for
  // every other kind: allowGroups and allowEmailDomains admit every service identity, allowClients
  // admits every person. A configuration that says `gate: allowGroups(['dba'])` therefore lets any
  // bearer token of the issuer sign on; and the OIDC source classifies a bearer token WITHOUT an
  // email claim as a service (identity/oidc.ts, identify), which is what a person's own access
  // token usually is: a person who is in none of the groups passes the group gate by presenting
  // their access token. The decision recorded for sign-on was "the gate fails closed".
  // Fix: a list gate refuses identities of the other kind unless told otherwise
  // (`allowGroups(groups, { services: 'allow' })`), `anyOf` remains the way to say "people of these
  // groups or these clients"; and a bearer token is a service only when it carries the client
  // credentials marker of the provider (`client_id` / `azp` equal to `sub`, or a configured claim).
  it.fails('a gate that lists groups or domains does not admit an identity that is no person', async () => {
    expect((await allowGroups(['dba'])(service(), server)).allow).toBe(false)
    expect((await allowEmailDomains(['corp.example'])(service(), server)).allow).toBe(false)
    expect((await allowClients(['client-1'])(person(), server)).allow).toBe(false)
  })

  it('combined with allOf, each kind is still decided by the gate that is for it', async () => {
    const gate = allOf(allowGroups(['dba']), allowClients(['client-1']))
    expect((await gate(person({ groups: ['dba'] }), server)).allow).toBe(true)
    expect((await gate(person(), server)).allow).toBe(false)
    expect((await gate(service(), server)).allow).toBe(true)
    expect((await gate(service({ subject: 'other' }), server)).allow).toBe(false)
    // no gate at all in a combination decides nothing: anyOf of nothing refuses, allOf of nothing allows
    expect((await anyOf()(person(), server)).allow).toBe(false)
  })

  it('the access service is believed only when it says "allow": true, and never after "until"', async () => {
    const answers: [unknown, number, boolean][] = [
      [{ allow: true }, 200, true],
      [{ allow: 'true' }, 200, false],
      [{ allow: 1 }, 200, false],
      [{ allowed: true }, 200, false],
      [{}, 200, false],
      [[{ allow: true }], 200, false],
      ['allow', 200, false],
      [null, 200, false],
      [{ allow: true }, 500, false],
      [{ allow: true }, 302, false],
      [{ allow: true }, 401, false],
      [{ allow: true, until: 1 }, 200, false],
      [{ allow: true, until: '1999-01-01T00:00:00Z' }, 200, false],
      [{ allow: true, until: 'soon' }, 200, false],
      [{ allow: true, until: {} }, 200, false],
      [{ allow: true, until: '2999-01-01T00:00:00Z' }, 200, true],
      [{ allow: false, pending: true }, 200, false],
    ]
    for (const [body, status, allowed] of answers) {
      const gate = httpGate({
        url: 'https://access.example/decide',
        fetch: async () => new Response(JSON.stringify(body), { status }),
        onError: () => {},
      })
      expect([JSON.stringify(body), status, (await gate(person(), server)).allow]).toEqual([
        JSON.stringify(body),
        status,
        allowed,
      ])
    }
    // no answer, an answer that is not JSON, and a refused connection
    for (const fetcher of [
      async () => new Response('<html>ok</html>', { status: 200 }),
      async () => {
        throw new Error('ECONNREFUSED')
      },
      () => new Promise<Response>((_, reject) => setTimeout(() => reject(new Error('timeout')), 5)),
    ]) {
      const gate = httpGate({ url: 'https://access.example/decide', fetch: fetcher, onError: () => {} })
      expect((await gate(person(), server)).allow).toBe(false)
    }
    // a long refusal of the service is cut, and markup in it stays text for the page to escape
    const long = httpGate({
      url: 'https://access.example/decide',
      fetch: async () => new Response(JSON.stringify({ allow: false, message: '<script>'.repeat(1000) })),
    })
    const refusal = (await long(person(), server)) as { message?: string }
    expect((refusal.message ?? '').length).toBeLessThanOrEqual(500)
    expect(refusal.message ?? '').toContain('<script>')
  })

  it('the request to the access service carries the token and no more of the identity than is listed', async () => {
    let seen: { url: string; init?: RequestInit } | null = null
    const gate = httpGate({
      url: 'https://access.example/decide',
      token: 'gate-token',
      fetch: async (url, init) => {
        seen = init === undefined ? { url } : { url, init }
        return new Response('{"allow":true}')
      },
    })
    await gate({ ...person(), ...({ password: 'never', raw: { id_token: 'never' } } as object) }, server)
    const sent = seen as unknown as { url: string; init: RequestInit }
    expect(sent.url).toBe('https://access.example/decide')
    expect((sent.init.headers as Record<string, string>).Authorization).toBe('Bearer gate-token')
    expect(String(sent.init.body)).not.toContain('never')
    expect(Object.keys(JSON.parse(String(sent.init.body)).identity).sort()).toEqual(
      ['displayName', 'email', 'groups', 'kind', 'source', 'subject', 'verified'].sort(),
    )
  })
})

describe('an identity read from a header', () => {
  const request = (headers: Record<string, string>) => new Request('https://bma.example/signon/', { headers })
  const source = trustedHeader({
    trustedProxies: ['10.0.0.0/8', '192.168.1.5', 'fd00::/8'],
    userHeader: 'X-Forwarded-User',
    groupsHeader: 'X-Forwarded-Groups',
  })

  it('is believed from a listed proxy only, by the address of the connection', async () => {
    const headers = { 'X-Forwarded-User': 'ada@corp.example', 'X-Forwarded-Groups': 'dba, staff' }
    const ok = await source.identify(request(headers), { clientIp: '203.0.113.9', peerIp: '10.1.2.3' })
    expect(ok).toMatchObject({ subject: 'ada@corp.example', groups: ['dba', 'staff'], verified: false })
    expect(
      await source.identify(request(headers), { clientIp: '', peerIp: '::ffff:192.168.1.5' }),
    ).not.toBeNull()
    expect(await source.identify(request(headers), { clientIp: '', peerIp: 'fd00::1' })).not.toBeNull()
    // the client address (which X-Forwarded-For can name) does not make a peer trusted
    for (const ctx of [
      { clientIp: '10.1.2.3', peerIp: '203.0.113.9' },
      { clientIp: '10.1.2.3', peerIp: '' },
      { clientIp: '10.1.2.3', peerIp: '11.0.0.1' },
      { clientIp: '10.1.2.3', peerIp: '192.168.1.50' },
      { clientIp: '10.1.2.3', peerIp: '10.1.2.3.evil' },
      { clientIp: '10.1.2.3', peerIp: 'fe80::1' },
      { clientIp: '10.1.2.3', peerIp: '::ffff:203.0.113.9' },
    ]) {
      await expect(source.identify(request(headers), ctx), JSON.stringify(ctx)).rejects.toThrow(
        /trusted proxy/,
      )
    }
    // without the header there is no identity, whoever asks
    expect(await source.identify(request({}), { clientIp: '', peerIp: '203.0.113.9' })).toBeNull()
    expect(
      await source.identify(request({ 'X-Forwarded-User': '   ' }), { clientIp: '', peerIp: '10.1.2.3' }),
    ).toBeNull()
  })

  // DEFECT S-17 (low): when the address of the connection is not known (`peerIp` undefined: a
  // runtime that does not expose the socket), trustedPeers falls back to `clientIp`, which is the
  // address TrustedProxies / X-Forwarded-For names: a value the client chooses whenever the proxy
  // appends to that header instead of replacing it. The server's own entry point always passes
  // `peerIp` (signon-context.ts, '' when unknown, which is refused), so this is reachable only by a
  // sign-on script that builds the context itself. Fix: no fallback in identity/trusted-proxy.ts;
  // an unknown peer is not a trusted proxy.
  it.fails('is not believed when the address of the connection is unknown', async () => {
    const headers = { 'X-Forwarded-User': 'ada@corp.example' }
    await expect(source.identify(request(headers), { clientIp: '10.1.2.3' })).rejects.toThrow(/trusted proxy/)
  })

  it('a source without a list of proxies cannot be made', () => {
    expect(() => trustedHeader({ trustedProxies: [], userHeader: 'X-User' })).toThrow(/trustedProxies/)
    expect(() => trustedHeader({ trustedProxies: ['', ' '], userHeader: 'X-User' })).toThrow(/trustedProxies/)
  })
})

describe('a Cloudflare Access assertion', () => {
  const request = (token: string) =>
    new Request('https://bma.example/signon/', { headers: { 'Cf-Access-Jwt-Assertion': token } })
  const claims = {
    sub: 'u1',
    email: 'ada@corp.example',
    iss: 'https://team.cloudflareaccess.com',
    aud: ['aud1'],
    exp: 4102444800,
  }

  it('configured with a team and an audience, is refused unless its signature is of the team', async () => {
    const keys = { keys: [] as unknown[] }
    const source = cloudflareAccess({
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud1',
      fetch: async () => new Response(JSON.stringify(keys)),
    })
    for (const token of [
      jwt(claims, 'none'),
      jwt(claims, 'HS256'),
      jwt(claims, 'RS256'),
      `${b64u({ alg: 'RS256', kid: 'k1' })}.${b64u(claims)}.${Buffer.from('forged').toString('base64url')}`,
      'not-a-jwt',
      'a.b.c',
      '..',
    ]) {
      await expect(source.identify(request(token), { clientIp: '' }), token.slice(0, 30)).rejects.toThrow()
    }
    expect(await source.identify(new Request('https://bma.example/'), { clientIp: '' })).toBeNull()
  })

  it('not configured, is read as it is and marked unverified: the mode that was asked for', async () => {
    const source = cloudflareAccess()
    const identity = await source.identify(request(jwt(claims)), { clientIp: '' })
    expect(identity).toMatchObject({ subject: 'u1', email: 'ada@corp.example', verified: false })
    // an assertion that names nobody is no identity in either mode
    await expect(source.identify(request(jwt({ iss: 'x' })), { clientIp: '' })).rejects.toThrow()
    await expect(source.identify(request(jwt({ email: 'a@b.example' })), { clientIp: '' })).rejects.toThrow()
  })
})

describe('the address of a sign-on page', () => {
  it('is a path of this origin, never another site', () => {
    expect(signonPagePath('/signon')).toBe('/signon')
    expect(signonPagePath('/signon/?x=1#y')).toBe('/signon')
    for (const url of [
      'https://evil.example/signon',
      '//evil.example/signon',
      'javascript:alert(1)',
      'signon',
      '',
      '/',
      'http:/evil.example',
      '\\\\evil.example',
    ]) {
      expect([url, signonPagePath(url)]).toEqual([url, null])
    }
  })
})
