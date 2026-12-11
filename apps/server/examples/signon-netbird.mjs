/**
 * `SignonPage` example: identity from the headers of a reverse proxy. Shown for the NetBird
 * reverse proxy (`X-NetBird-User`, `X-NetBird-Groups`); `signon.sources.trustedHeader` takes any
 * header names (oauth2-proxy, Authelia, Authentik's proxy outpost, …).
 *
 * Headers are not signed. They say who the user is only if nothing but the proxy can connect to
 * BetterMyAdmin: list the proxy's addresses in TRUSTED_PROXIES, and bind or firewall the port
 * accordingly. Where people should prove who they are to BetterMyAdmin itself, use OpenID Connect
 * (signon-oidc.mjs) and keep NetBird as the network gate.
 *
 *   Servers: [{ host: 'mysql.internal', auth_type: 'signon', SignonSession: 'SignonSession',
 *               SignonURL: '/signon/', LogoutURL: '/signon/?logout',
 *               SignonPage: './apps/server/examples/signon-netbird.mjs' }]
 *
 * Environment:
 *   TRUSTED_PROXIES                       the proxy's addresses or ranges, comma-separated (100.64.0.5,10.0.0.0/24)
 *   SIGNON_SECRET                         32+ random bytes: database passwords derive from it
 *   CREATOR_USERNAME, CREATOR_PASSWORD    the account that creates the logins
 */
const env = (name) => process.env[name] ?? ''

function settings(signon) {
  return {
    sources: signon.sources.netbirdProxy({ trustedProxies: env('TRUSTED_PROXIES').split(',') }),
    // during a move from Cloudflare Access both can be asked, in this order:
    // sources: [signon.sources.cloudflareAccess({ teamDomain: …, audience: … }), signon.sources.netbirdProxy({ … })],
    policy: signon.policies.hmac({ secret: env('SIGNON_SECRET') }),
    admin: { user: env('CREATOR_USERNAME'), password: env('CREATOR_PASSWORD') },
    // gate: signon.gates.allowGroups(['dba']),
  }
}

export default (request, { signon }) => signon.page(request, settings(signon))
export const agentCredentials = (request, { signon }) => signon.agentCredentials(request, settings(signon))
