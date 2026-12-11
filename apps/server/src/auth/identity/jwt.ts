import { constants, type KeyObject, createPublicKey, verify } from 'node:crypto'
import type { Fetcher } from './types.ts'

/** A compact JWS as far as sign-on needs it: decoded, and the bytes the signature covers. */
export interface Jwt {
  header: Record<string, unknown>
  claims: Record<string, unknown>
  signed: Buffer
  signature: Buffer
}

/** Null when the text is not three base64url parts with JSON objects in the first two. */
export function decodeJwt(token: string): Jwt | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const [header, claims] = [parts[0], parts[1]].map(
      (p) => JSON.parse(Buffer.from(p as string, 'base64url').toString('utf8')) as unknown,
    )
    const isObject = (v: unknown): v is Record<string, unknown> =>
      v !== null && typeof v === 'object' && !Array.isArray(v)
    if (!isObject(header) || !isObject(claims)) return null
    return {
      header,
      claims,
      signed: Buffer.from(`${parts[0]}.${parts[1]}`),
      signature: Buffer.from(parts[2] as string, 'base64url'),
    }
  } catch {
    return null
  }
}

export type JwtAlg = 'RS256' | 'PS256' | 'ES256'

/** Whether the signature is the key's, for the algorithm the header names. `none` and HMAC never are. */
export function verifyJwt(jwt: Jwt, key: KeyObject, allowed: readonly JwtAlg[]): boolean {
  const alg = jwt.header.alg
  if (typeof alg !== 'string' || !(allowed as readonly string[]).includes(alg)) return false
  try {
    switch (alg) {
      case 'RS256':
        return key.asymmetricKeyType === 'rsa' && verify('RSA-SHA256', jwt.signed, key, jwt.signature)
      case 'PS256':
        return (
          (key.asymmetricKeyType === 'rsa' || key.asymmetricKeyType === 'rsa-pss') &&
          verify(
            'sha256',
            jwt.signed,
            { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST },
            jwt.signature,
          )
        )
      case 'ES256':
        return (
          key.asymmetricKeyType === 'ec' &&
          verify('sha256', jwt.signed, { key, dsaEncoding: 'ieee-p1363' }, jwt.signature)
        )
    }
  } catch {
    // a key the algorithm cannot use
  }
  return false
}

interface Jwk {
  kid?: string
  kty?: string
  use?: string
  [k: string]: unknown
}

const TTL_MS = 3600_000
/** An unknown key id refetches the set, but not more often than this: tokens are free to forge. */
const MIN_REFETCH_MS = 10_000

/** The public keys of an issuer: cached for an hour, refetched when a token names a key not in the set. */
export class Jwks {
  readonly #url: () => Promise<string>
  readonly #fetch: Fetcher
  readonly #now: () => number
  #at = Number.NEGATIVE_INFINITY
  #keys: Jwk[] = []

  constructor(url: string | (() => Promise<string>), fetcher: Fetcher, now: () => number = Date.now) {
    this.#url = typeof url === 'string' ? async () => url : url
    this.#fetch = fetcher
    this.#now = now
  }

  /** The keys a token with this `kid` may be signed with (all signing keys when it names none). */
  async keys(kid: unknown): Promise<KeyObject[]> {
    const age = this.#now() - this.#at
    if (age > TTL_MS || (age > MIN_REFETCH_MS && this.#match(kid).length === 0)) {
      const url = await this.#url()
      const r = await this.#fetch(url)
      if (!r.ok) throw new Error(`Signing keys ${url}: HTTP ${r.status}`)
      const body = (await r.json()) as { keys?: unknown }
      this.#keys = Array.isArray(body.keys) ? (body.keys as Jwk[]) : []
      this.#at = this.#now()
    }
    const out: KeyObject[] = []
    for (const jwk of this.#match(kid)) {
      try {
        out.push(createPublicKey({ key: jwk as never, format: 'jwk' }))
      } catch {
        // a key type this Node.js cannot read
      }
    }
    return out
  }

  #match(kid: unknown): Jwk[] {
    const signing = this.#keys.filter((k) => k.use === undefined || k.use === 'sig')
    return typeof kid === 'string' ? signing.filter((k) => k.kid === kid) : signing
  }
}

/** `aud` as a list. */
export function audiences(claims: Record<string, unknown>): unknown[] {
  return Array.isArray(claims.aud) ? claims.aud : [claims.aud]
}
