import type { Identity, IdentitySource } from '@bettermyadmin/engine-api/server'

/**
 * Identity sources for sign-on (docs/architecture/18-multi-engine.md#identity-sources): who a
 * request is from, with nothing about databases in it.
 *
 * The rule every source follows:
 *   no credential of this source in the request → null (the next source is asked)
 *   a credential that is present but not valid  → IdentityRejected (nothing else is asked: a
 *                                                 forged token must not fall through to a weaker source)
 */
export class IdentityRejected extends Error {
  /** The id of the source that refused. */
  readonly source: string
  constructor(source: string, message: string) {
    super(message)
    this.name = 'IdentityRejected'
    this.source = source
  }
}

/** `fetch`, injected so tests need no network. */
export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>

/**
 * What a source is told about a request. `peerIp` is the address of the socket (the reverse proxy
 * when there is one), `clientIp` the address after TrustedProxies: header sources check the peer.
 */
export interface IdentifyContext {
  clientIp: string
  peerIp?: string
}

/** A source of this application: the engine-api interface, with the wider context and callback result. */
export interface AppIdentitySource extends IdentitySource {
  identify(request: Request, ctx: IdentifyContext): Promise<Identity | null>
  handleCallback?(request: Request): Promise<CallbackResult | Response>
}

export interface CallbackResult {
  identity: Identity
  returnTo: string
  /** Set-Cookie values the response must carry (the source's state cookie being cleared). */
  setCookies?: readonly string[]
}

export type { Identity, IdentitySource }
