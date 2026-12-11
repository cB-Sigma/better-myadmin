/**
 * `SignonPage` example: Cloudflare Access in front of BetterMyAdmin. Access authenticates the user
 * and adds `Cf-Access-Jwt-Assertion`; this page signs them on to the database with a login made
 * for them. People sign on with their email, service tokens as `svc-<Client ID>`.
 *
 *   Servers: [{ host: 'mysql.internal', auth_type: 'signon', SignonSession: 'SignonSession',
 *               SignonURL: '/signon/', LogoutURL: '/signon/?logout',
 *               SignonPage: './apps/server/examples/signon-cloudflare.mjs' }]
 *
 * Environment (the names of the phpMyAdmin signon script this replaces):
 *   CF_ACCESS_TEAM_DOMAIN, CF_ACCESS_AUD    https://<team>.cloudflareaccess.com and the application's
 *                                           AUD tag. Set both: without them the token is not
 *                                           verified and the network must only let Cloudflare in
 *   SSO_SALT, PASSWORD_STATIC_SUFFIX        the password derivation in use since then, so existing
 *                                           accounts keep their passwords (see signon-oidc.mjs for
 *                                           the stronger one)
 *   SSO_USER_HOST ('%')                     the host part of the MySQL accounts
 *   CREATOR_USERNAME, CREATOR_PASSWORD      the account that creates the logins
 */
const env = (name, fallback = '') => process.env[name] ?? fallback

function settings(signon) {
  return {
    sources: signon.sources.cloudflareAccess({
      teamDomain: env('CF_ACCESS_TEAM_DOMAIN'),
      audience: env('CF_ACCESS_AUD'),
    }),
    policy: signon.policies.legacy({
      salt: env('SSO_SALT'),
      suffix: env('PASSWORD_STATIC_SUFFIX'),
      host: env('SSO_USER_HOST', '%'),
    }),
    // service tokens of this list only (people pass this gate):
    // gate: signon.gates.allowClients(['reporting-job']),
    admin: { user: env('CREATOR_USERNAME'), password: env('CREATOR_PASSWORD') },
  }
}

export default (request, { signon }) => signon.page(request, settings(signon))
export const agentCredentials = (request, { signon }) => signon.agentCredentials(request, settings(signon))
