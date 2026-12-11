import { Jwks, audiences, decodeJwt, verifyJwt } from './jwt.ts'
import { type AppIdentitySource, type Fetcher, type Identity, IdentityRejected } from './types.ts'

export interface CloudflareAccessOptions {
  /** https://<team>.cloudflareaccess.com */
  teamDomain?: string
  /** The Access application's AUD tag. */
  audience?: string
  fetch?: Fetcher
  now?: () => number
}

const ID = 'cloudflare-access'
const HEADER = 'cf-access-jwt-assertion'

/**
 * Who a Cloudflare Access token is for: a person (an email; `sub` is the subject), or a service
 * token (no email, an empty `sub`, the token's Client ID in `common_name`, which is the subject).
 * Null when the claims are neither.
 */
export function cloudflareIdentity(claims: Record<string, unknown>, verified: boolean): Identity | null {
  if (typeof claims.email === 'string' && claims.email !== '') {
    if (typeof claims.sub !== 'string') return null
    const name = (claims.custom as { name?: unknown } | null | undefined)?.name
    return {
      subject: claims.sub,
      email: claims.email,
      displayName: typeof name === 'string' ? name : claims.email,
      kind: 'person',
      verified,
      source: ID,
    }
  }
  if (typeof claims.common_name === 'string' && claims.common_name !== '') {
    const id = serviceId(claims.common_name)
    if (id === '') return null
    return {
      subject: claims.common_name,
      displayName: `Service token ${id.slice(0, 8)}`,
      kind: 'service',
      verified,
      source: ID,
    }
  }
  return null
}

/** The part of a service token's Client ID (`<32 hex>.access`) that goes into its login name. */
export function serviceId(subject: string): string {
  return (subject.split('.')[0] ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 28)
}

/**
 * The `Cf-Access-Jwt-Assertion` header of Cloudflare Access.
 *
 * With `teamDomain` and `audience` both set, the token's signature (RS256, the team's keys at
 * /cdn-cgi/access/certs), issuer, audience and expiry are checked and the identity is verified.
 * Without them the claims are read as they are and the identity is unverified: the network must
 * then only let Cloudflare reach the application.
 */
export function cloudflareAccess(opts: CloudflareAccessOptions = {}): AppIdentitySource {
  const team = (opts.teamDomain ?? '').replace(/\/+$/, '')
  const aud = opts.audience ?? ''
  const now = opts.now ?? Date.now
  const checked = team !== '' && aud !== ''
  const jwks = new Jwks(`${team}/cdn-cgi/access/certs`, opts.fetch ?? fetch, now)
  const reject = (message: string) => new IdentityRejected(ID, message)

  return {
    id: ID,
    ...(team !== '' ? { logoutUrl: `${team}/cdn-cgi/access/logout` } : {}),
    async identify(request) {
      const token = request.headers.get(HEADER)
      if (token === null || token === '') return null
      const jwt = decodeJwt(token)
      if (jwt === null) throw reject('Invalid JWT')
      if (checked) {
        if (jwt.header.alg !== 'RS256') throw reject('unexpected JWT algorithm')
        const keys = typeof jwt.header.kid === 'string' ? await jwks.keys(jwt.header.kid) : []
        if (keys.length === 0) throw reject('unknown signing key')
        const { claims } = jwt
        if (
          !keys.some((key) => verifyJwt(jwt, key, ['RS256'])) ||
          claims.iss !== team ||
          !audiences(claims).includes(aud) ||
          !(typeof claims.exp === 'number' && claims.exp * 1000 > now())
        ) {
          throw reject('Invalid JWT')
        }
      }
      const identity = cloudflareIdentity(jwt.claims, checked)
      if (identity === null) throw reject('Invalid JWT')
      return identity
    },
  }
}
