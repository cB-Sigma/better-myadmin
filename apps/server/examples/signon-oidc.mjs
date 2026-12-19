/**
 * `SignonPage` example: single sign-on with OpenID Connect, the recommended way. People log in at the
 * identity provider (Keycloak, Zitadel, Authentik, Microsoft Entra ID, Okta, Google, …);
 * BetterMyAdmin checks the signed ID token, asks the access gate, makes sure a database login exists
 * for them and signs them on. This file is configuration, read from environment variables so that
 * the Docker image can use it as it is: the steps are BetterMyAdmin's
 * (docs-site/signon_oidc.rst, docs-site/signon_entra.rst).
 *
 *   Servers: [
 *     { host: 'mysql.internal', auth_type: 'signon', SignonSession: 'SignonMysql',
 *       SignonURL: '/signon/', LogoutURL: '/signon/?logout&server=1',
 *       SignonPage: '/app/apps/server/examples/signon-oidc.mjs' },
 *     // more servers, of any engine that has accounts, behind the same page: each needs a
 *     // SignonSession name of its own
 *     { host: 'pg.internal', engine: 'postgresql', auth_type: 'signon', SignonSession: 'SignonPg',
 *       SignonURL: '/signon/', LogoutURL: '/signon/?logout&server=2',
 *       SignonPage: '/app/apps/server/examples/signon-oidc.mjs' },
 *   ]
 *
 * At the provider, register the redirect URI <PUBLIC_URL>/signon/callback.
 *
 * Environment (lists are comma-separated):
 *   OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET  the provider and this application's client
 *   PUBLIC_URL                                        https://dbadmin.example.com, without a slash at the end
 *   OIDC_CLIENT_AUTH=post                             send the secret in the form instead of HTTP Basic
 *   OIDC_SCOPES                                       default "openid email profile"
 *   OIDC_SUBJECT_CLAIM                                default sub (Entra ID: oid)
 *   OIDC_EMAIL_CLAIM, OIDC_GROUPS_CLAIM               default email, groups (Entra ID: preferred_username, roles)
 *   OIDC_LOGOUT_URL                                   the provider's log-out page, linked after logging out
 *   SIGNON_SECRET                                     32+ random bytes: database passwords derive from it
 *   SIGNON_SHORTEN_NAMES=1                            shorten names MySQL (32) or MariaDB (80) cannot store
 *   CREATOR_USERNAME, CREATOR_PASSWORD                the account that creates the logins; per server:
 *   CREATOR_USERNAME_<N>, CREATOR_PASSWORD_<N>        (N: the server's number)
 *   SIGNON_ALLOWED_DOMAINS, SIGNON_ALLOWED_GROUPS     people: one of the e-mail domains, one of the groups
 *   SIGNON_ALLOWED_CLIENTS                            machine clients (bearer tokens), by their subject;
 *                                                     none listed: no machine client signs on
 *   SIGNON_ACCESS_URL, SIGNON_ACCESS_TOKEN            a service of yours that decides (timed access)
 *   SIGNON_LANDING=choose, SIGNON_PROVIDER_NAME       a page with a "Sign in with …" button instead of a redirect
 */
const env = (name) => process.env[name] ?? ''
const list = (name) =>
  env(name)
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v !== '')

/** @param {import('../src/auth/signon-provisioning.ts').SignonHelper} signon */
function gate(signon) {
  const g = signon.gates
  const domains = list('SIGNON_ALLOWED_DOMAINS')
  const groups = list('SIGNON_ALLOWED_GROUPS')
  const parts = [
    // the lists of people leave machine clients to the list of clients, and the other way round
    ...(domains.length > 0 ? [g.allowEmailDomains(domains, { services: 'allow' })] : []),
    ...(groups.length > 0 ? [g.allowGroups(groups, { services: 'allow' })] : []),
    g.allowClients(list('SIGNON_ALLOWED_CLIENTS'), { people: 'allow' }),
    // nobody signs on while the service cannot be asked
    ...(env('SIGNON_ACCESS_URL') !== ''
      ? [g.httpGate({ url: env('SIGNON_ACCESS_URL'), token: env('SIGNON_ACCESS_TOKEN') })]
      : []),
  ]
  return g.allOf(...parts)
}

/** @param {import('../src/auth/signon-provisioning.ts').SignonHelper} signon */
function settings(signon) {
  const scopes = env('OIDC_SCOPES')
  return {
    sources: signon.sources.oidc({
      issuer: env('OIDC_ISSUER'),
      clientId: env('OIDC_CLIENT_ID'),
      clientSecret: env('OIDC_CLIENT_SECRET'),
      redirectUri: `${env('PUBLIC_URL')}/signon/callback`,
      ...(env('OIDC_CLIENT_AUTH') === 'post' ? { clientAuth: 'post' } : {}),
      ...(scopes !== '' ? { scopes: scopes.split(/[\s,]+/).filter((s) => s !== '') } : {}),
      // the subject derives the password: it must be the same in the ID token and an agent's token
      subjectClaim: env('OIDC_SUBJECT_CLAIM') || 'sub',
      emailClaim: env('OIDC_EMAIL_CLAIM') || 'email',
      // the claim with the user's groups; they arrive in identity.groups (for the access gate)
      groupsClaim: env('OIDC_GROUPS_CLAIM') || 'groups',
      ...(env('OIDC_LOGOUT_URL') !== '' ? { logoutUrl: env('OIDC_LOGOUT_URL') } : {}),
      // agents and scripts send `Authorization: Bearer <token of the same issuer>` (AgentApi)
      bearer: true,
    }),
    // name: the email; password: HMAC-SHA-256 of the subject, different on every server
    policy: signon.policies.hmac({
      secret: env('SIGNON_SECRET'),
      shortenNames: env('SIGNON_SHORTEN_NAMES') === '1',
    }),
    admin: (server) => ({
      user: env(`CREATOR_USERNAME_${server.index}`) || env('CREATOR_USERNAME'),
      password: env(`CREATOR_PASSWORD_${server.index}`) || env('CREATOR_PASSWORD'),
    }),
    gate: gate(signon),
    ...(env('SIGNON_LANDING') === 'choose'
      ? { landing: 'choose', providerName: env('SIGNON_PROVIDER_NAME') || 'single sign-on' }
      : {}),
    // An agent signs on with every request; the gate's answer is believed for this long (default 30 s):
    // gateCacheMs: 30_000,
    // A user name / password form for database logins that exist already. It asks neither the
    // provider nor the gate: leave it off when the gate is what limits access.
    // passwordForm: true,
  }
}

export default (request, { signon }) => signon.page(request, settings(signon))

/** The agent API (AgentApi): every request signs on by itself with its bearer token. */
export const agentCredentials = (request, { signon }) => signon.agentCredentials(request, settings(signon))
