import type { AppIdentitySource } from './types.ts'

export {
  type CloudflareAccessOptions,
  cloudflareAccess,
  cloudflareIdentity,
  serviceId,
} from './cloudflare-access.ts'
export { type OidcOptions, groupsOf, oidc } from './oidc.ts'
export { type TrustedHeaderOptions, netbirdProxy, trustedHeader } from './trusted-header.ts'
export {
  type AppIdentitySource,
  type CallbackResult,
  type Fetcher,
  type IdentifyContext,
  IdentityRejected,
} from './types.ts'

/**
 * Several sources as one: the first identity any of them reports, in the given order, so two can
 * run side by side during a migration. A source that refuses a credential ends the search. The
 * interactive parts (the redirect to a login page, its callback, log out) are those of the first
 * source that has them.
 */
export function firstOf(...sources: AppIdentitySource[]): AppIdentitySource {
  const interactive = sources.find((s) => s.loginRedirect !== undefined)
  const logoutUrl = sources.find((s) => s.logoutUrl !== undefined)?.logoutUrl
  return {
    id: `first-of(${sources.map((s) => s.id).join(',')})`,
    ...(logoutUrl !== undefined ? { logoutUrl } : {}),
    async identify(request, ctx) {
      for (const source of sources) {
        const identity = await source.identify(request, ctx)
        if (identity !== null) return identity
      }
      return null
    },
    ...(interactive?.loginRedirect !== undefined
      ? {
          loginRedirect: (request: Request, returnTo: string) =>
            interactive.loginRedirect?.(request, returnTo) as Promise<Response>,
        }
      : {}),
    ...(interactive?.handleCallback !== undefined
      ? {
          handleCallback: (request: Request) =>
            interactive.handleCallback?.(request) as ReturnType<
              NonNullable<AppIdentitySource['handleCallback']>
            >,
        }
      : {}),
  }
}
