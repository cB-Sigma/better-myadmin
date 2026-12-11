import { trustedPeers } from './trusted-proxy.ts'
import { type AppIdentitySource, type Identity, IdentityRejected } from './types.ts'

export interface TrustedHeaderOptions {
  id?: string
  /** The reverse proxy's addresses: the only peers the headers are believed from. Mandatory. */
  trustedProxies: readonly string[]
  /** The header with the user's stable id (often the email). */
  userHeader: string
  emailHeader?: string
  nameHeader?: string
  groupsHeader?: string
  /** Default ','. */
  groupsSeparator?: string
  /** Default 'person'. */
  kind?: Identity['kind']
  logoutUrl?: string
}

/**
 * Identity from request headers a reverse proxy sets after it authenticated the user
 * (oauth2-proxy, Authelia, Authentik, Pomerium without its JWT, …). Nothing is signed: the
 * identity is unverified, and exactly as good as the guarantee that only the proxy can connect.
 * A request that carries the user header from any other peer is refused.
 */
export function trustedHeader(opts: TrustedHeaderOptions): AppIdentitySource {
  const id = opts.id ?? 'trusted-header'
  const trusted = trustedPeers(id, opts.trustedProxies)
  const separator = opts.groupsSeparator ?? ','
  const read = (request: Request, name: string | undefined) => {
    const v = name === undefined ? null : request.headers.get(name)
    return v === null || v.trim() === '' ? undefined : v.trim()
  }
  return {
    id,
    ...(opts.logoutUrl !== undefined ? { logoutUrl: opts.logoutUrl } : {}),
    async identify(request, ctx) {
      const subject = read(request, opts.userHeader)
      if (subject === undefined) return null
      if (!trusted(ctx)) {
        throw new IdentityRejected(id, `${opts.userHeader} was sent by a peer that is not a trusted proxy`)
      }
      const email =
        read(request, opts.emailHeader) ??
        (opts.emailHeader === undefined && subject.includes('@') ? subject : undefined)
      const name = read(request, opts.nameHeader)
      const groups = read(request, opts.groupsHeader)
        ?.split(separator)
        .map((g) => g.trim())
        .filter((g) => g !== '')
      return {
        subject,
        ...(email !== undefined ? { email } : {}),
        ...(name !== undefined ? { displayName: name } : {}),
        ...(groups !== undefined ? { groups } : {}),
        kind: opts.kind ?? 'person',
        verified: false,
        source: id,
      }
    },
  }
}

/**
 * The NetBird reverse proxy: it authenticates the user against NetBird's identity provider and
 * forwards `X-NetBird-User` and `X-NetBird-Groups` (comma-separated). The headers are not signed,
 * so list the proxy's addresses (its NetBird peer address) in `trustedProxies` and make sure the
 * application is reachable only through it.
 */
export function netbirdProxy(opts: {
  trustedProxies: readonly string[]
  logoutUrl?: string
}): AppIdentitySource {
  return trustedHeader({
    id: 'netbird-proxy',
    trustedProxies: opts.trustedProxies,
    userHeader: 'X-NetBird-User',
    groupsHeader: 'X-NetBird-Groups',
    ...(opts.logoutUrl !== undefined ? { logoutUrl: opts.logoutUrl } : {}),
  })
}
