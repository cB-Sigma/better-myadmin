import { createHash, randomUUID } from 'node:crypto'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { type FakeKey, makeKey, signJwt } from '../unit/fixtures/fake-idp.ts'

/**
 * A stand-in for Microsoft Entra ID on a local port, for the whole sign-on through the
 * application: discovery, keys and the token endpoint of a tenant's v2.0 issuer
 * (`http://127.0.0.1:<port>/<tenant>/v2.0`), and tokens shaped as Entra ID issues them: no email
 * unless asked for, the UPN in `preferred_username`, groups as object ids, the overage reference,
 * and application tokens of the client credentials grant.
 */
export const TENANT = '72f988bf-86f1-41af-91ab-2d7cd011db47'
export const CLIENT_ID = '3f2b8c1e-5a7d-4e60-9b1c-2d4e6f8a0b1c'
export const CLIENT_SECRET = 'entra~client~secret'

export interface EntraPerson {
  /** The pairwise subject. */
  sub: string
  oid: string
  upn: string
  name?: string
  /** The optional email claim. */
  email?: string
  groups?: string[]
  roles?: string[]
  /** More groups than fit: `_claim_names` instead of `groups`. */
  overage?: boolean
}

export interface EntraIdp {
  issuer: string
  /** The `code` the next callback should carry, for this person and the redirect BetterMyAdmin made. */
  authorize(location: string, person: EntraPerson): { code: string; state: string }
  /** A delegated access token for this application's API (scp), as an agent signed in as a person sends. */
  personToken(person: EntraPerson): string
  /** An application token of the client credentials grant; `idtyp` is the optional claim. */
  appToken(app: { appId: string; spObjectId: string; roles?: string[]; idtyp?: boolean }): string
  tokenRequests: URLSearchParams[]
  close(): Promise<void>
}

const now = () => Math.floor(Date.now() / 1000)

export async function startEntraIdp(): Promise<EntraIdp> {
  const key: FakeKey = makeKey(`kid-${randomUUID()}`)
  const codes = new Map<string, { claims: Record<string, unknown>; challenge: string }>()
  const tokenRequests: URLSearchParams[] = []
  let issuer = ''
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', issuer)
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const base = `/${TENANT}/v2.0`
    if (url.pathname === `${base}/.well-known/openid-configuration`) {
      return json({
        issuer,
        authorization_endpoint: `${issuer.replace('/v2.0', '')}/oauth2/v2.0/authorize`,
        token_endpoint: `${issuer.replace('/v2.0', '')}/oauth2/v2.0/token`,
        jwks_uri: `${issuer.replace(`/${TENANT}/v2.0`, '')}/${TENANT}/discovery/v2.0/keys`,
      })
    }
    if (url.pathname === `/${TENANT}/discovery/v2.0/keys`) return json({ keys: [key.jwk] })
    if (url.pathname === `/${TENANT}/oauth2/v2.0/token` && req.method === 'POST') {
      let body = ''
      req.on('data', (c) => {
        body += c
      })
      req.on('end', () => {
        const form = new URLSearchParams(body)
        tokenRequests.push(form)
        // client_secret_post, or client_secret_basic with both parts form-encoded (RFC 6749 2.3.1)
        const auth = req.headers.authorization ?? ''
        const basic = Buffer.from(auth.replace(/^Basic /, ''), 'base64')
          .toString()
          .split(':')
        const decode = (v: string | undefined) => new URLSearchParams(`v=${v ?? ''}`).get('v')
        const client = auth === '' ? form.get('client_id') : decode(basic[0])
        const secret = auth === '' ? form.get('client_secret') : decode(basic[1])
        if (client !== CLIENT_ID || secret !== CLIENT_SECRET)
          return json(
            {
              error: 'invalid_client',
              error_description: 'AADSTS7000215: Invalid client secret provided.',
            },
            401,
          )
        const grant = codes.get(form.get('code') ?? '')
        if (grant === undefined)
          return json({ error: 'invalid_grant', error_description: 'AADSTS70008: expired code' }, 400)
        const challenge = createHash('sha256')
          .update(form.get('code_verifier') ?? '')
          .digest('base64url')
        if (challenge !== grant.challenge) return json({ error: 'invalid_grant' }, 400)
        codes.delete(form.get('code') ?? '')
        return json({ token_type: 'Bearer', access_token: 'opaque', id_token: signJwt(key, grant.claims) })
      })
      return
    }
    json({ error: 'not found' }, 404)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  issuer = `http://127.0.0.1:${port}/${TENANT}/v2.0`

  const personClaims = (p: EntraPerson): Record<string, unknown> => ({
    sub: p.sub,
    oid: p.oid,
    tid: TENANT,
    preferred_username: p.upn,
    ...(p.name !== undefined ? { name: p.name } : {}),
    ...(p.email !== undefined ? { email: p.email } : {}),
    ...(p.overage === true
      ? {
          _claim_names: { groups: 'src1' },
          _claim_sources: {
            src1: { endpoint: `https://graph.microsoft.com/v1.0/users/${p.oid}/getMemberObjects` },
          },
        }
      : p.groups !== undefined
        ? { groups: p.groups }
        : {}),
    ...(p.roles !== undefined ? { roles: p.roles } : {}),
  })

  return {
    issuer,
    tokenRequests,
    authorize(location, person) {
      const q = new URL(location).searchParams
      const code = randomUUID()
      codes.set(code, {
        challenge: q.get('code_challenge') ?? '',
        claims: {
          iss: issuer,
          aud: q.get('client_id'),
          iat: now(),
          nbf: now(),
          exp: now() + 3600,
          nonce: q.get('nonce'),
          ver: '2.0',
          ...personClaims(person),
        },
      })
      return { code, state: q.get('state') ?? '' }
    },
    personToken(person) {
      return signJwt(key, {
        iss: issuer,
        aud: CLIENT_ID,
        azp: '9c1b0a2d-agent-cli',
        scp: 'Database.Use',
        iat: now(),
        exp: now() + 3600,
        ver: '2.0',
        ...personClaims(person),
        // sub is pairwise: the agent's client is another application, and gets another one
        sub: `${person.sub.slice(0, 20)}AGENT${person.sub.slice(25)}`,
      })
    },
    appToken(app) {
      return signJwt(key, {
        iss: issuer,
        aud: CLIENT_ID,
        azp: app.appId,
        azpacr: '1',
        sub: app.spObjectId,
        oid: app.spObjectId,
        tid: TENANT,
        ...(app.roles !== undefined ? { roles: app.roles } : {}),
        ...(app.idtyp === true ? { idtyp: 'app' } : {}),
        iat: now(),
        exp: now() + 3600,
        ver: '2.0',
      })
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

/** The part of the in-process app (support/app.ts) the flows below use. */
interface AppClient {
  app: { request(path: string, init?: RequestInit): Response | Promise<Response> }
  req(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<{ status: number; res: Response; text: string }>
}

/** The browser's way through the sign-on page of `server`: the provider's login as `person`, the callback. */
export async function signOnAs(t: AppClient, idp: EntraIdp, person: EntraPerson, server = 1) {
  const page = await t.req('GET', `/signon/?server=${server}`)
  if (page.status !== 302) throw new Error(`the sign-on page answered ${page.status}: ${page.text}`)
  const { code, state } = idp.authorize(page.res.headers.get('location') ?? '', person)
  return t.req('GET', `/signon/callback?code=${code}&state=${state}&session_state=x`)
}

/** An agent API request with a bearer token. */
export const agentRequest = (t: AppClient, token: string, server = 1, path = '/databases') =>
  Promise.resolve(
    t.app.request(`/api/agent/v1/servers/${server}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
  )

/** The environment of apps/server/examples/signon-oidc.mjs for this stand-in. */
export function moduleEnv(idp: EntraIdp, extra: Record<string, string | undefined> = {}) {
  return {
    OIDC_ISSUER: idp.issuer,
    OIDC_CLIENT_ID: CLIENT_ID,
    OIDC_CLIENT_SECRET: CLIENT_SECRET,
    OIDC_CLIENT_AUTH: 'post',
    OIDC_SUBJECT_CLAIM: 'oid',
    OIDC_EMAIL_CLAIM: 'preferred_username',
    OIDC_GROUPS_CLAIM: undefined,
    PUBLIC_URL: 'https://db.example',
    SIGNON_SHORTEN_NAMES: undefined,
    ...extra,
  }
}

/** Sets environment variables (undefined: unset) and gives back what restores them. */
export function withEnv(vars: Record<string, string | undefined>): () => void {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]))
  const apply = (v: Record<string, string | undefined>) => {
    for (const [k, value] of Object.entries(v)) {
      if (value === undefined) delete process.env[k]
      else process.env[k] = value
    }
  }
  apply(vars)
  return () => apply(before)
}

/** The example module the guides use, as the tests load it. */
export const EXAMPLE_MODULE = new URL('../../examples/signon-oidc.mjs', import.meta.url).pathname
