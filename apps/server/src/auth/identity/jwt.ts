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
/**
 * A token that names a key the cached set does not hold makes the set be fetched again at once: a
 * provider that has just rotated its keys is believed without a wait. Tokens are free to forge, so
 * that is rationed: the same key id asks once in this window, and all key ids together
 * `FORCED_PER_WINDOW` times.
 */
const FORCED_WINDOW_MS = 10_000
const FORCED_PER_WINDOW = 2
/** Key ids remembered for the ration; forged ones must not grow it without bound. */
const MAX_REMEMBERED_KIDS = 64

/** The public keys of an issuer: cached for an hour, refetched when a token names a key not in the set. */
export class Jwks {
  readonly #url: () => Promise<string>
  readonly #fetch: Fetcher
  readonly #now: () => number
  #at = Number.NEGATIVE_INFINITY
  #keys: Jwk[] = []
  /** When each forced refetch happened (at most FORCED_PER_WINDOW, the oldest first). */
  #forced: number[] = []
  /** When a key id last asked for a refetch and still was not in the set. */
  readonly #missing = new Map<string, number>()

  constructor(url: string | (() => Promise<string>), fetcher: Fetcher, now: () => number = Date.now) {
    this.#url = typeof url === 'string' ? async () => url : url
    this.#fetch = fetcher
    this.#now = now
  }

  /** The keys a token with this `kid` may be signed with (all signing keys when it names none). */
  async keys(kid: unknown): Promise<KeyObject[]> {
    const now = this.#now()
    if (now - this.#at > TTL_MS) await this.#load()
    else if (this.#match(kid).length === 0 && this.#mayForce(kid, now)) {
      this.#forced.push(now)
      await this.#load()
      if (typeof kid === 'string' && this.#match(kid).length === 0) {
        if (this.#missing.size >= MAX_REMEMBERED_KIDS) {
          const oldest = this.#missing.keys().next().value
          if (oldest !== undefined) this.#missing.delete(oldest)
        }
        this.#missing.set(kid, now)
      }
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

  async #load(): Promise<void> {
    const url = await this.#url()
    const r = await this.#fetch(url)
    if (!r.ok) throw new Error(`Signing keys ${url}: HTTP ${r.status}`)
    const body = (await r.json()) as { keys?: unknown }
    this.#keys = Array.isArray(body.keys) ? (body.keys as Jwk[]) : []
    this.#at = this.#now()
  }

  /** Whether a key that is not in the set may fetch the set again now. */
  #mayForce(kid: unknown, now: number): boolean {
    this.#forced = this.#forced.filter((at) => now - at < FORCED_WINDOW_MS)
    if (this.#forced.length >= FORCED_PER_WINDOW) return false
    if (typeof kid !== 'string') return this.#forced.length === 0
    const asked = this.#missing.get(kid)
    if (asked !== undefined && now - asked < FORCED_WINDOW_MS) return false
    this.#missing.delete(kid)
    return true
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
