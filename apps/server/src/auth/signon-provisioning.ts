import type {
  Identity,
  LoginPolicy,
  LoginProvisioner,
  ProvisionLogin,
  Session,
  SignonProvisioning,
} from '@bettermyadmin/engine-api/server'
import { MYSQL_SQL, createMysqlLoginProvisioner, serverIdentity } from '@bettermyadmin/engine-mysql'
import { serialize } from 'hono/utils/cookie'
import type { AppConfig, ServerConfig } from '../config.ts'
import { MysqlSession } from '../db/session.ts'
import { openStandalone } from '../db/standalone.ts'
import { SecretBox } from '../session/crypto.ts'
import {
  type AppIdentitySource,
  type CloudflareAccessOptions,
  type IdentifyContext,
  IdentityRejected,
  type OidcOptions,
  type TrustedHeaderOptions,
  cloudflareAccess,
  firstOf,
  netbirdProxy,
  oidc,
  trustedHeader,
} from './identity/index.ts'
import {
  type HmacLoginPolicyOptions,
  type LegacyLoginPolicyOptions,
  hmacLoginPolicy,
  legacyLoginPolicy,
} from './login-policy.ts'
import {
  type SignonSessionData,
  decodeSignonSession,
  encodeSignonSession,
  signonCookieOptions,
  signonExpired,
} from './signon.ts'

/**
 * The sign-on pipeline (docs/architecture/18-multi-engine.md#sign-on-across-engines), handed to
 * SignonPage and SignonScript modules and to the agent-credentials hook as `ctx.signon`:
 *
 *   IdentitySource → AccessGate → LoginPolicy → the engine's LoginProvisioner → SignonSession
 *
 * A module configures the steps and contains no statements, no token checks and no cookie code of
 * its own. Modules written before it existed keep working: the helper is one more field.
 */

// ── the engine's part ──────────────────────────────────────────────────────────────────────────

/** A provisioner that can also close and reopen a login (timed access). */
export interface ManagedLoginProvisioner extends LoginProvisioner {
  lockLogin?(
    admin: Session,
    name: string,
    host?: string,
  ): Promise<{ changed: boolean; terminated: number | null }>
  unlockLogin?(admin: Session, name: string, host?: string): Promise<{ changed: boolean }>
}

/** How sign-on reaches one engine: its provisioner, and a session as the creator account. */
export interface EngineProvisioning {
  provisioner: ManagedLoginProvisioner
  /** Connects to the server as `admin`. Nothing of the session is logged: its statements carry passwords. */
  open(
    server: ServerConfig,
    index: number,
    admin: { user: string; password: string },
  ): Promise<{ session: Session; close(): Promise<void> }>
}

const SERVER_SCOPE = { level: 'server' } as const

/** MySQL, MariaDB and Percona Server, over a connection outside the logins' pools. */
export function mysqlProvisioning(): EngineProvisioning {
  return {
    provisioner: createMysqlLoginProvisioner(),
    async open(server, index, admin) {
      // a list nobody reads: the request's statement log must not see these statements
      const { conn, end } = await openStandalone(server, { user: admin.user, password: admin.password }, [])
      const inner = new MysqlSession(conn, SERVER_SCOPE, index)
      let identity = inner.identity
      try {
        // no post-connect set-up ran, so the flavour (and with it the name limit) is asked for here
        for await (const item of inner.execute({
          language: MYSQL_SQL,
          text: 'SELECT VERSION(), @@version_comment',
        })) {
          if (item.kind === 'rows' && item.rows[0] !== undefined) {
            identity = serverIdentity(String(item.rows[0][0] ?? ''), String(item.rows[0][1] ?? ''))
          }
        }
      } catch {
        // the provisioner then applies MySQL's limits
      }
      const session: Session = {
        identity,
        scope: inner.scope,
        target: inner.target,
        execute: (query, opts) => inner.execute(query, opts),
        release: () => inner.release(),
        destroy: () => inner.destroy(),
      }
      return {
        session,
        async close() {
          inner.release()
          await end().catch(() => {})
        },
      }
    },
  }
}

// ── the access gate ────────────────────────────────────────────────────────────────────────────

/**
 * Whether an identity may sign on to a server now. `until` caps the sign-on: the SignonSession
 * does not outlive it. Not allowed is either a refusal or a request that waits for an approval.
 */
export type AccessDecision =
  | { allow: true; until?: Date }
  | { allow: false; pending?: boolean; message?: string }

/** The gate between identity and login. Where the grants live (built in, an external system) is its business. */
export type AccessGate = (
  identity: Identity,
  server: { index: number; name: string; engine: string },
) => AccessDecision | Promise<AccessDecision>

const allowAll: AccessGate = () => ({ allow: true })

// ── the helper ─────────────────────────────────────────────────────────────────────────────────

export type AdminCredentials =
  | { user: string; password: string }
  | ((server: { index: number; name: string; engine: string }) => { user: string; password: string })

export interface SignOnOptions {
  /** The server to sign on to. Default: `?server=N` of the request, then the page's server. */
  server?: number
  /** One source, or several asked in order. */
  sources: AppIdentitySource | readonly AppIdentitySource[]
  policy: LoginPolicy
  /** The account that creates logins, per server when they differ. */
  admin: AdminCredentials
  /** Default: everybody a source identifies is let in. */
  gate?: AccessGate
  /** Skip identities no signature vouches for (header sources, Cloudflare Access without its keys). */
  requireVerified?: boolean
  /** An identity already established (the callback of an interactive source). */
  identity?: Identity
  /**
   * Skip the provisioning when this process already made the login with this password. What the
   * agent API does, which signs on with every request; a page signs on once and always provisions.
   */
  reuse?: boolean
}

export type SignOnResult =
  | {
      status: 'ok'
      identity: Identity
      server: number
      credentials: { user: string; password: string }
      /** What the SignonSession cookie holds. */
      data: SignonSessionData
      /** The Set-Cookie value that stores it, with the server's SignonCookieParams. */
      cookie: string
      /** When the access gate's grant ends; null without a limit. */
      expiresAt: Date | null
      provisioned: { created: boolean; passwordChanged: boolean } | 'cached'
    }
  | { status: 'denied' | 'pending'; identity: Identity; server: number; message: string }

export interface PageOptions extends SignOnOptions {
  /** The page title and heading. */
  title?: string
}

/** Per request: what the sources and the cookies need to know about it. */
export interface SignonRequestContext extends IdentifyContext {
  /** The server whose SignonURL was requested. */
  defaultServer: number
  /** The path of the sign-on page ('/signon'). */
  base: string
  /** The page the user asked for before being sent here, else '/'. */
  returnTo: string
}

export interface SignonHelper extends SignonProvisioning {
  /**
   * The whole pipeline for a request: null when no source knows who it is from. Throws
   * `IdentityRejected` for a credential that is present and not valid, and the provisioner's or the
   * server's error when the login cannot be made.
   */
  signOn(request: Request, opts: SignOnOptions): Promise<SignOnResult | null>
  /**
   * A complete sign-on page over `signOn`: log out, the callback of an interactive source, the
   * redirect to its login page, error pages. What most modules export as their default.
   */
  page(request: Request, opts: PageOptions): Promise<Response>
  /** `signOn` for the agent API: the credentials, or null (also for a refused or gated identity). */
  agentCredentials(request: Request, opts: SignOnOptions): Promise<{ user: string; password: string } | null>
  lockLogin(req: {
    server?: number
    admin: { user: string; password: string }
    name: string
    host?: string
  }): Promise<{ changed: boolean; terminated: number | null }>
  unlockLogin(req: {
    server?: number
    admin: { user: string; password: string }
    name: string
    host?: string
  }): Promise<{ changed: boolean }>
  /** The Set-Cookie value of a server's SignonSession (null clears it); `expiresAt` caps its lifetime. */
  sessionCookie(data: SignonSessionData | null, opts?: { server?: number; expiresAt?: Date | null }): string
  /** Identity sources, ready to configure. `oidc` seals its state cookie with the application's secret. */
  sources: {
    oidc(
      opts: Omit<OidcOptions, 'seal' | 'unseal'> & Partial<Pick<OidcOptions, 'seal' | 'unseal'>>,
    ): AppIdentitySource
    cloudflareAccess(opts?: CloudflareAccessOptions): AppIdentitySource
    netbirdProxy(opts: { trustedProxies: readonly string[]; logoutUrl?: string }): AppIdentitySource
    trustedHeader(opts: TrustedHeaderOptions): AppIdentitySource
    firstOf(...sources: AppIdentitySource[]): AppIdentitySource
  }
  /** Login policies; names go through the engine's `loginName` of the server signed on to. */
  policies: {
    legacy(opts: Omit<LegacyLoginPolicyOptions, 'loginName'>): LoginPolicy
    hmac(opts: Omit<HmacLoginPolicyOptions, 'loginName'>): LoginPolicy
  }
  IdentityRejected: typeof IdentityRejected
}

export interface SignonEnvironment {
  cfg: AppConfig
  /** The engines sign-on can provision on, by `Servers[i].engine`. Default: MySQL. */
  engines?: Readonly<Record<string, EngineProvisioning>>
  now?: () => number
}

export interface PageServer {
  index: number
  name: string
  engine: string
  canProvision: boolean
  config: ServerConfig
}

/** The servers one sign-on page serves: the signon servers whose SignonURL has this path. */
export function signonServers(
  cfg: AppConfig,
  base: string,
  pathOf: (url: string) => string | null,
  engines: Readonly<Record<string, EngineProvisioning>>,
): PageServer[] {
  const out: PageServer[] = []
  for (const [key, srv] of Object.entries(cfg.Servers)) {
    if (srv.auth_type !== 'signon' || pathOf(srv.SignonURL) !== base) continue
    out.push({
      index: Number(key),
      name: srv.verbose !== '' ? srv.verbose : srv.host,
      engine: srv.engine,
      canProvision: engines[srv.engine] !== undefined,
      config: srv,
    })
  }
  return out
}

const DEFAULT_ENGINES: Readonly<Record<string, EngineProvisioning>> = { mysql: mysqlProvisioning() }

/**
 * The state that outlives a request: which logins this process already made (agent requests sign
 * on each time; the login is made once per identity and password, then reused).
 */
export class SignonState {
  readonly provisioned = new Map<string, string>()
}

export function createSignonHelper(
  env: SignonEnvironment,
  servers: readonly PageServer[],
  req: SignonRequestContext,
  state: SignonState = new SignonState(),
): SignonHelper {
  const { cfg } = env
  const engines = env.engines ?? DEFAULT_ENGINES
  const now = env.now ?? Date.now

  function pick(index: number | undefined): PageServer {
    const wanted = index ?? req.defaultServer
    const found = servers.find((s) => s.index === wanted)
    if (found === undefined) throw new Error(`Server ${wanted} is not a sign-on server of this page`)
    return found
  }
  function provisioning(server: PageServer): EngineProvisioning {
    const p = engines[server.engine]
    if (p === undefined)
      throw new Error(`The engine "${server.engine}" of server ${server.index} cannot create logins`)
    return p
  }
  async function asAdmin<T>(
    server: PageServer,
    admin: { user: string; password: string },
    fn: (p: ManagedLoginProvisioner, s: Session) => Promise<T>,
  ): Promise<T> {
    const p = provisioning(server)
    const { session, close } = await p.open(server.config, server.index, admin)
    try {
      return await fn(p.provisioner, session)
    } finally {
      await close().catch(() => {})
    }
  }
  const loginName = (identity: string, server?: number): string => {
    const res = provisioning(pick(server)).provisioner.loginName(identity)
    if ('error' in res) throw new Error(res.error)
    return res.name
  }
  const namer = (name: string, server: { index: number }) => loginName(name, server.index)

  /** `?server=N` of the request, when it names one. */
  function requested(request: Request): number | undefined {
    const v = new URL(request.url).searchParams.get('server')
    return v !== null && /^\d+$/.test(v) ? Number(v) : undefined
  }

  function sessionCookie(
    data: SignonSessionData | null,
    opts: { server?: number; expiresAt?: Date | null } = {},
  ): string {
    const srv = pick(opts.server).config
    const cookie = signonCookieOptions(srv)
    if (data === null) return serialize(srv.SignonSession, '', { ...cookie, maxAge: 0 })
    let maxAge = cookie.maxAge
    if (opts.expiresAt !== undefined && opts.expiresAt !== null) {
      const left = Math.max(0, Math.floor((opts.expiresAt.getTime() - now()) / 1000))
      maxAge = maxAge === undefined ? left : Math.min(maxAge, left)
    }
    return serialize(srv.SignonSession, encodeSignonSession(cfg.blowfish_secret, data), {
      ...cookie,
      ...(maxAge !== undefined ? { maxAge } : {}),
    })
  }

  async function signOn(request: Request, opts: SignOnOptions): Promise<SignOnResult | null> {
    const server = pick(opts.server ?? requested(request))
    const source = Array.isArray(opts.sources)
      ? firstOf(...(opts.sources as readonly AppIdentitySource[]))
      : (opts.sources as AppIdentitySource)
    let identity = opts.identity ?? (await source.identify(request, req))
    if (identity !== null && opts.requireVerified === true && !identity.verified) identity = null
    if (identity === null) return null

    const about = { index: server.index, name: server.name, engine: server.engine }
    const decision = await (opts.gate ?? allowAll)(identity, about)
    if (!decision.allow) {
      return {
        status: decision.pending === true ? 'pending' : 'denied',
        identity,
        server: server.index,
        message:
          decision.message ??
          (decision.pending === true
            ? 'Your access to this server is waiting for approval.'
            : 'You have no access to this server.'),
      }
    }
    const expiresAt = decision.until ?? null
    if (expiresAt !== null && expiresAt.getTime() <= now()) {
      return {
        status: 'denied',
        identity,
        server: server.index,
        message: 'Your access to this server has ended.',
      }
    }

    const login = opts.policy.credentials(identity, about)
    const key = `${server.index}\0${login.host ?? ''}\0${login.name}`
    let provisioned: { created: boolean; passwordChanged: boolean } | 'cached' = 'cached'
    if (opts.reuse !== true || state.provisioned.get(key) !== login.password) {
      const admin = typeof opts.admin === 'function' ? opts.admin(about) : opts.admin
      const res = await asAdmin(server, admin, (p, s) => p.ensureLogin(s, login))
      provisioned = { created: res.created, passwordChanged: res.passwordChanged }
      state.provisioned.set(key, login.password)
    }

    const data: SignonSessionData = {
      PMA_single_signon_user: login.name,
      PMA_single_signon_password: login.password,
      PMA_single_signon_cfgupdate: { verbose: identity.displayName ?? identity.email ?? login.name },
      ...(expiresAt !== null ? { BMA_signon_expires: Math.floor(expiresAt.getTime() / 1000) } : {}),
    }
    return {
      status: 'ok',
      identity,
      server: server.index,
      credentials: { user: login.name, password: login.password },
      data,
      cookie: sessionCookie(data, { server: server.index, expiresAt }),
      expiresAt,
      provisioned,
    }
  }

  // ── the ready-made page ──────────────────────────────────────────────────────────────────────

  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
  function message(
    status: number,
    title: string,
    text: string,
    link?: { href: string; label: string },
    cookies: string[] = [],
  ) {
    const headers = new Headers({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    for (const c of cookies) headers.append('Set-Cookie', c)
    return new Response(
      `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 34rem; margin: 15vh auto; padding: 0 1rem">
<h1 style="font-size: 1.25rem">${esc(title)}</h1><p>${esc(text)}</p>${
        link === undefined ? '' : `<p><a href="${esc(link.href)}">${esc(link.label)}</a></p>`
      }</body></html>`,
      { status, headers },
    )
  }
  const redirect = (location: string, cookies: string[] = []) => {
    const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' })
    for (const c of cookies) headers.append('Set-Cookie', c)
    return new Response(null, { status: 302, headers })
  }
  /** The SignonSession the request carries for a server. */
  function currentSession(request: Request, server: PageServer): SignonSessionData | null {
    const name = server.config.SignonSession
    for (const part of (request.headers.get('cookie') ?? '').split(';')) {
      const eq = part.indexOf('=')
      if (eq < 0 || part.slice(0, eq).trim() !== name) continue
      try {
        return decodeSignonSession(cfg.blowfish_secret, decodeURIComponent(part.slice(eq + 1).trim()))
      } catch {
        return null
      }
    }
    return null
  }
  /** The interrupted page travels through an interactive source together with the server. */
  const packReturn = (server: number, returnTo: string) => `${server}|${returnTo}`
  function unpackReturn(value: string): { server: number | undefined; returnTo: string } {
    const m = /^(\d+)\|(\/(?!\/)[^\\]*)$/.exec(value)
    return m === null
      ? { server: undefined, returnTo: '/' }
      : { server: Number(m[1]), returnTo: m[2] as string }
  }

  async function page(request: Request, opts: PageOptions): Promise<Response> {
    const title = opts.title ?? 'Sign on'
    const url = new URL(request.url)
    const source = Array.isArray(opts.sources)
      ? firstOf(...(opts.sources as readonly AppIdentitySource[]))
      : (opts.sources as AppIdentitySource)
    const retry = (server: number) => ({
      href: servers.length > 1 ? `${req.base}/?server=${server}` : `${req.base}/`,
      label: 'Sign on again',
    })
    let serverIndex = req.defaultServer
    try {
      const server = pick(opts.server ?? requested(request))
      serverIndex = server.index

      if (url.searchParams.has('logout')) {
        return message(
          200,
          title,
          'You are signed out of the database server.',
          source.logoutUrl !== undefined
            ? { href: source.logoutUrl, label: 'Also sign out at the identity provider' }
            : retry(server.index),
          [sessionCookie(null, { server: server.index })],
        )
      }

      let finished: { result: SignOnResult | null; returnTo: string; cookies: string[] } | null = null
      if (url.pathname === `${req.base}/callback` && source.handleCallback !== undefined) {
        const cb = await source.handleCallback(request)
        if (cb instanceof Response) return cb
        const back = unpackReturn(cb.returnTo)
        const cookies = 'setCookies' in cb && cb.setCookies !== undefined ? [...cb.setCookies] : []
        finished = {
          result: await signOn(request, {
            ...opts,
            server: back.server ?? server.index,
            identity: cb.identity,
          }),
          returnTo: back.returnTo,
          cookies,
        }
      } else {
        const session = currentSession(request, server)
        const failed = session?.PMA_single_signon_error_message
        if (failed !== undefined && failed !== '') {
          // the login the sign-on made was refused by the server: say so instead of signing on in a loop
          return message(403, title, failed, retry(server.index), [
            sessionCookie(null, { server: server.index }),
          ])
        }
        if (
          session?.PMA_single_signon_user !== undefined &&
          session.PMA_single_signon_user !== '' &&
          !signonExpired(session, now())
        ) {
          return redirect(req.returnTo)
        }
        finished = {
          result: await signOn(request, { ...opts, server: server.index }),
          returnTo: req.returnTo,
          cookies: [],
        }
        if (finished.result === null) {
          if (source.loginRedirect !== undefined) {
            return await source.loginRedirect(request, packReturn(server.index, req.returnTo))
          }
          return message(
            401,
            title,
            "This request carries no identity. Open this page through your organisation's sign-on.",
          )
        }
      }

      const { result, returnTo, cookies } = finished
      if (result === null)
        return message(
          401,
          title,
          'The identity provider did not say who you are.',
          retry(serverIndex),
          cookies,
        )
      if (result.status !== 'ok') return message(403, title, result.message, undefined, cookies)
      return redirect(returnTo, [...cookies, result.cookie])
    } catch (e) {
      if (e instanceof IdentityRejected) return message(403, title, e.message, retry(serverIndex))
      console.error('[signon]', e)
      return message(
        502,
        title,
        'The database login could not be prepared. The server log has the details.',
        retry(serverIndex),
      )
    }
  }

  return {
    servers: servers.map(({ index, name, engine, canProvision }) => ({ index, name, engine, canProvision })),
    ensureLogin: ({
      server,
      admin,
      login,
    }: { server?: number; admin: { user: string; password: string }; login: ProvisionLogin }) =>
      asAdmin(pick(server), admin, (p, s) => p.ensureLogin(s, login)),
    loginName,
    signOn,
    page,
    async agentCredentials(request, opts) {
      try {
        const r = await signOn(request, { reuse: true, ...opts })
        return r !== null && r.status === 'ok' ? r.credentials : null
      } catch (e) {
        if (e instanceof IdentityRejected) return null
        throw e
      }
    },
    lockLogin: ({ server, admin, name, host }) =>
      asAdmin(pick(server), admin, async (p, s) => {
        if (p.lockLogin === undefined) throw new Error('This engine cannot lock a login')
        const res = await p.lockLogin(s, name, host)
        // the next sign-on must not take the login for made
        for (const key of state.provisioned.keys())
          if (key.endsWith(`\0${name}`)) state.provisioned.delete(key)
        return res
      }),
    unlockLogin: ({ server, admin, name, host }) =>
      asAdmin(pick(server), admin, async (p, s) => {
        if (p.unlockLogin === undefined) throw new Error('This engine cannot unlock a login')
        return p.unlockLogin(s, name, host)
      }),
    sessionCookie,
    sources: {
      oidc: (o) => {
        const box = new SecretBox(cfg.blowfish_secret, 'signon-oidc')
        return oidc({ seal: (plain) => box.encrypt(plain), unseal: (sealed) => box.decrypt(sealed), ...o })
      },
      cloudflareAccess,
      netbirdProxy,
      trustedHeader,
      firstOf,
    },
    policies: {
      legacy: (o) => legacyLoginPolicy({ ...o, loginName: namer }),
      hmac: (o) => hmacLoginPolicy({ ...o, loginName: namer }),
    },
    IdentityRejected,
  }
}
