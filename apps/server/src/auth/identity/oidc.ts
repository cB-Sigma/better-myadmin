import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { serialize } from 'hono/utils/cookie'
import { Jwks, type Jwt, type JwtAlg, audiences, decodeJwt, verifyJwt } from './jwt.ts'
import {
  type AppIdentitySource,
  type CallbackResult,
  type Fetcher,
  type Identity,
  IdentityRejected,
} from './types.ts'

/**
 * OpenID Connect, authorization code flow with PKCE (OpenID Connect Core 1.0, RFC 7636): the
 * sign-on page sends the browser to the identity provider and gets a signed ID token back. Works
 * with any conforming provider (Keycloak, Zitadel, Authentik, Entra ID, Okta, Google, Dex, the
 * identity provider behind NetBird, …).
 *
 * Nothing is stored on the server between the redirect and the callback: state, nonce, the PKCE
 * verifier and the page to return to travel in a short-lived cookie sealed with the application's
 * secret.
 */
export interface OidcOptions {
  id?: string
  /** The issuer URL; its /.well-known/openid-configuration is read once an hour. */
  issuer: string
  clientId: string
  /** Absent for a public client (PKCE alone). */
  clientSecret?: string
  /** The absolute URL of the callback, as registered at the provider (…/signon/callback). */
  redirectUri: string
  /** Default: openid email profile. Add the provider's scope for groups when it needs one. */
  scopes?: readonly string[]
  /** How the client secret is sent to the token endpoint. Default 'basic'. */
  clientAuth?: 'basic' | 'post'
  /** The claim with the user's groups, a name or a dotted path (realm_access.roles). Default 'groups'. */
  groupsClaim?: string
  /**
   * What a token whose groups claim is only a reference is taken for: a distributed claim
   * (OpenID Connect Core 5.6.2: `_claim_names` names the groups claim and `_claim_sources` says
   * where to fetch it), which Entra ID sends for a person in more groups than fit in a token, or
   * Entra ID's `hasgroups`. The reference is not followed. 'refuse' (default): the sign-on is
   * refused with a message that says so, since the person's groups are unknown. 'none': the person
   * has no groups, which an allow-list of groups then refuses; for a site whose gate does not go
   * by groups.
   */
  groupsOverage?: 'refuse' | 'none'
  /** Default 'sub'. */
  subjectClaim?: string
  /** Default 'email'. */
  emailClaim?: string
  /** Default 'name', then 'preferred_username'. */
  nameClaim?: string
  /** Also read the UserInfo endpoint: for providers that put groups or email only there. */
  userInfo?: boolean
  /**
   * Accept `Authorization: Bearer <JWT>` signed by the issuer on requests without a browser (the
   * agent API): an ID token, or a JWT access token whose audience is `audience` (default: the
   * client id). The token is a person's unless it is one the provider issued to a client for
   * itself (the client credentials grant), which makes a service identity. `service` says how
   * that is told: 'detect' (default) knows the markers of RFC 9068 and the common providers
   * (`sub` equal to `client_id`, `azp` or `cid`; `gty: client-credentials`; `idtyp: app`;
   * `sub` of the form `<client>@clients`), 'never' takes every token for a person's, and a
   * function decides from the verified claims (Keycloak: `(c) => typeof c.client_id === 'string'`
   * with the service-account mapper). A missing email never makes a service.
   */
  bearer?:
    | boolean
    | { audience?: string; service?: 'detect' | 'never' | ((claims: Record<string, unknown>) => boolean) }
  /** The provider's end-session URL, for "log out". */
  logoutUrl?: string
  /** Encrypts and authenticates the state cookie (SecretBox of the application's secret). */
  seal: (plain: string) => string
  unseal: (sealed: string) => string | null
  /** Default 'bma_oidc'. */
  stateCookie?: string
  fetch?: Fetcher
  now?: () => number
}

interface Discovery {
  issuer: string
  authorization_endpoint: string
  token_endpoint: string
  jwks_uri: string
  userinfo_endpoint?: string
}

interface FlowState {
  state: string
  nonce: string
  verifier: string
  returnTo: string
  /** ms since the epoch */
  exp: number
}

const ALGS: readonly JwtAlg[] = ['RS256', 'PS256', 'ES256']
const STATE_TTL_S = 600
/** Clock difference tolerated between the provider and this host. */
const SKEW_MS = 60_000
const DISCOVERY_TTL_MS = 3600_000

const b64u = (bytes: Buffer) => bytes.toString('base64url')
const stripSlash = (s: string) => s.replace(/\/+$/, '')
const same = (a: string, b: string) => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)]
  return x.length === y.length && timingSafeEqual(x, y)
}

/**
 * Whether the verified claims are of a token a client was issued for itself (the client
 * credentials grant), by the markers providers put on such a token.
 */
export function clientCredentialsToken(claims: Record<string, unknown>): boolean {
  const sub = claims.sub
  if (typeof sub !== 'string' || sub === '') return false
  if (claims.gty === 'client-credentials') return true // Auth0
  if (claims.idtyp === 'app') return true // Microsoft Entra ID
  for (const name of ['client_id', 'azp', 'cid']) {
    const client = claims[name]
    // RFC 9068: without a resource owner the subject is the client itself (Okta: cid)
    if (typeof client === 'string' && client !== '' && (sub === client || sub === `${client}@clients`))
      return true
  }
  return false
}

function claimAt(claims: Record<string, unknown>, path: string): unknown {
  if (path in claims) return claims[path]
  let v: unknown = claims
  for (const part of path.split('.')) {
    if (v === null || typeof v !== 'object') return undefined
    v = (v as Record<string, unknown>)[part]
  }
  return v
}

/**
 * Whether the claims say that the groups claim exists but was left out of the token: a distributed
 * or aggregated claim of that name (OpenID Connect Core 5.6.2), or Entra ID's `hasgroups`.
 */
export function groupsByReference(claims: Record<string, unknown>, groupsClaim: string): boolean {
  if (claimAt(claims, groupsClaim) !== undefined) return false
  const names = claims._claim_names
  if (names !== null && typeof names === 'object' && !Array.isArray(names) && groupsClaim in names)
    return true
  return groupsClaim === 'groups' && claims.hasgroups === true
}

/** The groups claim as a list of names: an array of strings, or one string. */
export function groupsOf(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.filter((g): g is string => typeof g === 'string' && g !== '')
  if (typeof value === 'string' && value !== '') return [value]
  return undefined
}

export function oidc(opts: OidcOptions): AppIdentitySource {
  const id = opts.id ?? 'oidc'
  const issuer = stripSlash(opts.issuer)
  const fetcher = opts.fetch ?? fetch
  const now = opts.now ?? Date.now
  const cookieName = opts.stateCookie ?? 'bma_oidc'
  const redirect = new URL(opts.redirectUri)
  const cookieOptions = {
    path: redirect.pathname.replace(/\/[^/]*$/, '') || '/',
    httpOnly: true,
    secure: redirect.protocol === 'https:',
    // the callback is a top-level navigation from the provider: Lax lets the cookie through
    sameSite: 'Lax' as const,
  }
  const reject = (message: string) => new IdentityRejected(id, message)

  let discovery: { at: number; doc: Discovery } | null = null
  async function discover(): Promise<Discovery> {
    if (discovery !== null && now() - discovery.at < DISCOVERY_TTL_MS) return discovery.doc
    const url = `${issuer}/.well-known/openid-configuration`
    const r = await fetcher(url)
    if (!r.ok) throw new Error(`OpenID discovery ${url}: HTTP ${r.status}`)
    const doc = (await r.json()) as Partial<Discovery>
    for (const key of ['issuer', 'authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
      if (typeof doc[key] !== 'string' || doc[key] === '')
        throw new Error(`OpenID discovery ${url}: no ${key}`)
    }
    if (stripSlash(doc.issuer as string) !== issuer) {
      throw new Error(`OpenID discovery ${url}: the issuer is ${doc.issuer}, not ${opts.issuer}`)
    }
    discovery = { at: now(), doc: doc as Discovery }
    return discovery.doc
  }
  const jwks = new Jwks(async () => (await discover()).jwks_uri, fetcher, now)

  /** Signature, issuer, audience and time of a token of this issuer. */
  async function checked(token: string, audience: string, what: string): Promise<Jwt> {
    const jwt = decodeJwt(token)
    if (jwt === null) throw reject(`The ${what} is not a JWT`)
    const doc = await discover()
    const keys = await jwks.keys(jwt.header.kid)
    if (!keys.some((key) => verifyJwt(jwt, key, ALGS)))
      throw reject(`The signature of the ${what} is not valid`)
    const { claims } = jwt
    if (typeof claims.iss !== 'string' || claims.iss !== doc.issuer)
      throw reject(`The ${what} is from another issuer`)
    const aud = audiences(claims)
    if (!aud.includes(audience)) throw reject(`The ${what} is for another audience`)
    if (aud.length > 1 && claims.azp !== undefined && claims.azp !== opts.clientId) {
      throw reject(`The ${what} is for another client`)
    }
    if (!(typeof claims.exp === 'number' && claims.exp * 1000 + SKEW_MS > now()))
      throw reject(`The ${what} has expired`)
    if (typeof claims.nbf === 'number' && claims.nbf * 1000 - SKEW_MS > now())
      throw reject(`The ${what} is not valid yet`)
    return jwt
  }

  function identityOf(claims: Record<string, unknown>, service: boolean): Identity {
    const subject = claimAt(claims, opts.subjectClaim ?? 'sub')
    if (typeof subject !== 'string' || subject === '') throw reject('The token names no subject')
    const email = claimAt(claims, opts.emailClaim ?? 'email')
    if (typeof email === 'string' && email !== '' && claims.email_verified === false) {
      throw reject('The identity provider has not verified this email address')
    }
    const name =
      opts.nameClaim !== undefined
        ? claimAt(claims, opts.nameClaim)
        : (claims.name ?? claims.preferred_username)
    const groupsClaim = opts.groupsClaim ?? 'groups'
    if (groupsByReference(claims, groupsClaim) && (opts.groupsOverage ?? 'refuse') === 'refuse') {
      throw reject(
        'The identity provider sent a reference to your groups instead of the groups themselves (you are in more groups than fit in a token), and BetterMyAdmin does not follow it. Ask an administrator to send only the groups assigned to the application, or app roles.',
      )
    }
    const groups = groupsOf(claimAt(claims, groupsClaim))
    return {
      subject,
      ...(typeof email === 'string' && email !== '' ? { email } : {}),
      ...(typeof name === 'string' && name !== '' ? { displayName: name } : {}),
      ...(groups !== undefined ? { groups } : {}),
      kind: service ? 'service' : 'person',
      verified: true,
      source: id,
    }
  }

  const clearState = () => serialize(cookieName, '', { ...cookieOptions, maxAge: 0 })

  function readState(request: Request): FlowState | null {
    const header = request.headers.get('cookie') ?? ''
    for (const part of header.split(';')) {
      const eq = part.indexOf('=')
      if (eq < 0 || part.slice(0, eq).trim() !== cookieName) continue
      let value = part.slice(eq + 1).trim()
      try {
        value = decodeURIComponent(value)
      } catch {
        return null
      }
      const plain = opts.unseal(value)
      if (plain === null) return null
      try {
        const s = JSON.parse(plain) as FlowState
        return typeof s.state === 'string' && typeof s.exp === 'number' && s.exp > now() ? s : null
      } catch {
        return null
      }
    }
    return null
  }

  return {
    id,
    ...(opts.logoutUrl !== undefined ? { logoutUrl: opts.logoutUrl } : {}),

    async identify(request) {
      if (opts.bearer === undefined || opts.bearer === false) return null
      const m = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')
      // only a JWT is ours: an opaque bearer token belongs to something else
      if (m === null || (m[1] as string).split('.').length !== 3) return null
      const audience = (typeof opts.bearer === 'object' ? opts.bearer.audience : undefined) ?? opts.clientId
      const { claims } = await checked(m[1] as string, audience, 'bearer token')
      const how = (typeof opts.bearer === 'object' ? opts.bearer.service : undefined) ?? 'detect'
      // a token without an email is not thereby a client's: a person's access token often has none
      const service =
        how === 'never' ? false : how === 'detect' ? clientCredentialsToken(claims) : how(claims) === true
      return identityOf(claims, service)
    },

    async loginRedirect(_request, returnTo) {
      const doc = await discover()
      const flow: FlowState = {
        state: b64u(randomBytes(24)),
        nonce: b64u(randomBytes(24)),
        verifier: b64u(randomBytes(32)),
        returnTo,
        exp: now() + STATE_TTL_S * 1000,
      }
      const url = new URL(doc.authorization_endpoint)
      const q = url.searchParams
      q.set('response_type', 'code')
      q.set('client_id', opts.clientId)
      q.set('redirect_uri', opts.redirectUri)
      q.set('scope', (opts.scopes ?? ['openid', 'email', 'profile']).join(' '))
      q.set('state', flow.state)
      q.set('nonce', flow.nonce)
      q.set('code_challenge', b64u(createHash('sha256').update(flow.verifier).digest()))
      q.set('code_challenge_method', 'S256')
      return new Response(null, {
        status: 302,
        headers: {
          Location: url.href,
          'Set-Cookie': serialize(cookieName, opts.seal(JSON.stringify(flow)), {
            ...cookieOptions,
            maxAge: STATE_TTL_S,
          }),
          'Cache-Control': 'no-store',
        },
      })
    },

    async handleCallback(request): Promise<CallbackResult> {
      const params = new URL(request.url).searchParams
      const flow = readState(request)
      if (flow === null)
        throw reject('The sign-on was not started in this browser, or it took too long. Start again.')
      if (!same(params.get('state') ?? '', flow.state))
        throw reject('The sign-on response does not belong to this browser')
      const error = params.get('error')
      if (error !== null) {
        const description = params.get('error_description')
        throw reject(`The identity provider refused the sign-on: ${description ?? error}`)
      }
      const code = params.get('code')
      if (code === null || code === '') throw reject('The identity provider sent no authorization code')

      const doc = await discover()
      const form = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: opts.redirectUri,
        client_id: opts.clientId,
        code_verifier: flow.verifier,
      })
      const headers: Record<string, string> = {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      }
      if (opts.clientSecret !== undefined && opts.clientSecret !== '') {
        if (opts.clientAuth === 'post') form.set('client_secret', opts.clientSecret)
        else {
          // RFC 6749 2.3.1: both parts form-encoded before base64
          const enc = (s: string) => new URLSearchParams({ v: s }).toString().slice(2)
          headers.Authorization = `Basic ${Buffer.from(`${enc(opts.clientId)}:${enc(opts.clientSecret)}`).toString('base64')}`
        }
      }
      const r = await fetcher(doc.token_endpoint, { method: 'POST', headers, body: form.toString() })
      const body = (await r.json().catch(() => ({}))) as Record<string, unknown>
      if (!r.ok || typeof body.id_token !== 'string') {
        const why = typeof body.error_description === 'string' ? body.error_description : body.error
        throw reject(
          `The identity provider issued no ID token${typeof why === 'string' ? `: ${why}` : ` (HTTP ${r.status})`}`,
        )
      }
      const jwt = await checked(body.id_token, opts.clientId, 'ID token')
      if (typeof jwt.claims.nonce !== 'string' || !same(jwt.claims.nonce, flow.nonce)) {
        throw reject('The ID token does not belong to this sign-on')
      }
      let claims = jwt.claims
      if (
        opts.userInfo === true &&
        doc.userinfo_endpoint !== undefined &&
        typeof body.access_token === 'string'
      ) {
        const u = await fetcher(doc.userinfo_endpoint, {
          headers: { Authorization: `Bearer ${body.access_token}`, Accept: 'application/json' },
        })
        if (!u.ok) throw new Error(`OpenID UserInfo: HTTP ${u.status}`)
        const info = (await u.json()) as Record<string, unknown>
        // OpenID Connect Core 5.3.2: the sub of the UserInfo response must be the ID token's
        if (info.sub !== jwt.claims.sub) throw reject('The UserInfo response is for another subject')
        // the signed ID token wins; UserInfo only adds what it lacks
        claims = { ...info, ...jwt.claims }
      }
      return { identity: identityOf(claims, false), returnTo: flow.returnTo, setCookies: [clearState()] }
    },
  }
}
