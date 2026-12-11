import { type KeyObject, createHash, createSign, generateKeyPairSync, sign } from 'node:crypto'

/**
 * A stand-in for an identity provider in unit tests: keys, signed tokens, and a `fetch` that
 * serves discovery, the key set, the token endpoint and UserInfo. No network.
 */
export interface FakeKey {
  kid: string
  alg: 'RS256' | 'ES256' | 'PS256'
  privateKey: KeyObject
  jwk: Record<string, unknown>
}

export function makeKey(kid: string, alg: FakeKey['alg'] = 'RS256'): FakeKey {
  const { privateKey, publicKey } =
    alg === 'ES256'
      ? generateKeyPairSync('ec', { namedCurve: 'P-256' })
      : generateKeyPairSync('rsa', { modulusLength: 2048 })
  return { kid, alg, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg } }
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')

export function signJwt(
  key: FakeKey,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = {},
): string {
  const head = { alg: key.alg, typ: 'JWT', kid: key.kid, ...header }
  const body = `${b64(head)}.${b64(claims)}`
  let sig: Buffer
  if (key.alg === 'ES256')
    sig = sign('sha256', Buffer.from(body), { key: key.privateKey, dsaEncoding: 'ieee-p1363' })
  else if (key.alg === 'PS256')
    sig = sign('sha256', Buffer.from(body), { key: key.privateKey, padding: 6, saltLength: 32 })
  else sig = createSign('RSA-SHA256').update(body).sign(key.privateKey)
  return `${body}.${sig.toString('base64url')}`
}

export interface FakeIdp {
  issuer: string
  keys: FakeKey[]
  /** Requests seen, as "METHOD url". */
  calls: string[]
  /** What the next authorization code turns into. */
  codes: Map<string, { claims: Record<string, unknown>; challenge: string; key?: FakeKey }>
  /** What the UserInfo endpoint answers. */
  userInfo: Record<string, unknown>
  tokenRequests: { headers: Record<string, string>; form: URLSearchParams }[]
  fetch: (url: string, init?: RequestInit) => Promise<Response>
}

export function fakeIdp(issuer = 'https://idp.example'): FakeIdp {
  const idp: FakeIdp = {
    issuer,
    keys: [makeKey('k1')],
    calls: [],
    codes: new Map(),
    tokenRequests: [],
    userInfo: {},
    async fetch(url, init) {
      idp.calls.push(`${init?.method ?? 'GET'} ${url}`)
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
      if (url === `${issuer}/.well-known/openid-configuration`) {
        return json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/keys`,
          userinfo_endpoint: `${issuer}/userinfo`,
        })
      }
      if (url === `${issuer}/keys`) return json({ keys: idp.keys.map((k) => k.jwk) })
      if (url === `${issuer}/token`) {
        const form = new URLSearchParams(String(init?.body ?? ''))
        idp.tokenRequests.push({ headers: { ...(init?.headers as Record<string, string>) }, form })
        const grant = idp.codes.get(form.get('code') ?? '')
        if (grant === undefined)
          return json({ error: 'invalid_grant', error_description: 'unknown code' }, 400)
        const challenge = createHash('sha256')
          .update(form.get('code_verifier') ?? '')
          .digest('base64url')
        if (challenge !== grant.challenge)
          return json({ error: 'invalid_grant', error_description: 'PKCE' }, 400)
        idp.codes.delete(form.get('code') ?? '')
        return json({
          access_token: `at-${form.get('code')}`,
          token_type: 'Bearer',
          id_token: signJwt(grant.key ?? (idp.keys[0] as FakeKey), grant.claims),
        })
      }
      if (url === `${issuer}/userinfo`) return json(idp.userInfo)
      return json({ error: 'not found' }, 404)
    },
  }
  return idp
}
