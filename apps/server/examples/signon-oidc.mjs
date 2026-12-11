/**
 * `SignonPage` example: single sign-on with OpenID Connect, the recommended way. People log in at
 * the identity provider (Keycloak, Zitadel, Authentik, Entra ID, Okta, Google, the one behind
 * NetBird, …); BetterMyAdmin checks the signed ID token, makes sure a database login exists for
 * them and signs them on. This file is configuration: the steps are BetterMyAdmin's
 * (docs/architecture/18-multi-engine.md, "Sign-on across engines").
 *
 *   Servers: [
 *     { host: 'mysql.internal', auth_type: 'signon', SignonSession: 'SignonMysql',
 *       SignonURL: '/signon/', LogoutURL: '/signon/?logout&server=1',
 *       SignonPage: './apps/server/examples/signon-oidc.mjs' },
 *     // a second server behind the same page; each needs a SignonSession name of its own.
 *     // (PostgreSQL servers take `engine: 'postgresql'` once the configuration accepts it:
 *     // the page and this file stay as they are, the role is made by that engine.)
 *     { host: 'mariadb.internal', auth_type: 'signon', SignonSession: 'SignonMaria',
 *       SignonURL: '/signon/', LogoutURL: '/signon/?logout&server=2',
 *       SignonPage: './apps/server/examples/signon-oidc.mjs' },
 *   ]
 *
 * At the provider, register the redirect URI https://<this host>/signon/callback.
 *
 * Environment:
 *   OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET   the provider and this application's client
 *   PUBLIC_URL                                         https://dbadmin.example.com
 *   SIGNON_SECRET                                      32+ random bytes: database passwords derive from it
 *   CREATOR_USERNAME, CREATOR_PASSWORD                 the account that creates the logins
 *                                                      (MySQL: CREATE USER; PostgreSQL: CREATEROLE)
 */
const env = (name) => process.env[name] ?? ''

/** @param {import('../src/auth/signon-provisioning.ts').SignonHelper} signon */
function settings(signon) {
  return {
    sources: signon.sources.oidc({
      issuer: env('OIDC_ISSUER'),
      clientId: env('OIDC_CLIENT_ID'),
      clientSecret: env('OIDC_CLIENT_SECRET'),
      redirectUri: `${env('PUBLIC_URL')}/signon/callback`,
      // the claim with the user's groups; they arrive in identity.groups (for an access gate)
      groupsClaim: 'groups',
      // agents and scripts send `Authorization: Bearer <token of the same issuer>`
      bearer: true,
    }),
    // name: the email; password: HMAC-SHA-256 of the subject, different on every server
    policy: signon.policies.hmac({ secret: env('SIGNON_SECRET') }),
    admin: { user: env('CREATOR_USERNAME'), password: env('CREATOR_PASSWORD') },
    // Who may sign on. Without a gate, everybody the provider identifies may.
    // A list admits its members only: people and machine clients are joined with anyOf.
    // gate: signon.gates.allOf(
    //   signon.gates.anyOf(
    //     signon.gates.allOf(
    //       signon.gates.allowEmailDomains(['example.com']),
    //       signon.gates.allowGroups(['dba', 'developers']),   // people
    //     ),
    //     signon.gates.allowClients(['reporting-job']),        // machine clients, by their subject
    //   ),
    //   // timed access and approvals live in a service of yours; nobody signs on while it is down
    //   // unless failOpen is set:
    //   signon.gates.httpGate({ url: env('ACCESS_SERVICE_URL'), token: env('ACCESS_SERVICE_TOKEN') }),
    // ),
    // An agent signs on with every request; the gate's answer is believed for this long (default 30 s):
    // gateCacheMs: 30_000,
    // Show a page with a "Sign in with …" button instead of sending the browser to the provider at once:
    // landing: 'choose', providerName: 'Example SSO',
    // A user name / password form for database logins that exist already. It asks neither the
    // provider nor the gate: leave it off when the gate is what limits access.
    // passwordForm: true,
  }
}

export default (request, { signon }) => signon.page(request, settings(signon))

/** The agent API (AgentApi): every request signs on by itself with its bearer token. */
export const agentCredentials = (request, { signon }) => signon.agentCredentials(request, settings(signon))
