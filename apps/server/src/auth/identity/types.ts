import type {
  CallbackResult,
  IdentifyContext,
  Identity,
  IdentitySource,
} from '@bettermyadmin/engine-api/server'

/**
 * Identity sources for sign-on (docs/architecture/18-multi-engine.md#identity-sources): who a
 * request is from, with nothing about databases in it. The interface, the context, the callback
 * result and `IdentityRejected` are engine-api's; the rule every source follows:
 *
 *   no credential of this source in the request → null (the next source is asked)
 *   a credential that is present but not valid  → IdentityRejected (nothing else is asked: a
 *                                                 forged token must not fall through to a weaker source)
 */

/** `fetch`, injected so tests need no network. */
export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>

/** A source of this application. */
export interface AppIdentitySource extends IdentitySource {
  /**
   * Several sources as one (`firstOf`): where "log out" ends the session of the source with this
   * id, the one an identity names in `source`. Undefined: that source has no such page.
   */
  logoutUrlOf?(sourceId: string): string | undefined
  /**
   * Several sources as one: the id of the source whose login page `loginRedirect` leads to, the
   * one its identities name in `source`.
   */
  interactiveId?: string
}

export type { CallbackResult, IdentifyContext, Identity, IdentitySource }
export { IdentityRejected } from '@bettermyadmin/engine-api/server'
