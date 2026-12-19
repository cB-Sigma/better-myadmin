import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type {
  AccessDecision,
  AccessGate,
  EnsureLoginResult,
  Identity,
  LockLoginResult,
  LoginNameOptions,
  LoginPolicy,
  LoginProvisioner,
  ProvisionLogin,
  Session,
  SignonPipeline,
  SignonProvisioning,
} from '@bettermyadmin/engine-api/server'
import { MssqlConnector, createMssqlLoginProvisioner } from '@bettermyadmin/engine-mssql'
import {
  MYSQL_SQL,
  MysqlSession,
  createMysqlLoginProvisioner,
  openStandalone,
  serverIdentity,
} from '@bettermyadmin/engine-mysql'
import { PgConnector, createLoginProvisioner } from '@bettermyadmin/engine-postgresql'
import { serialize } from 'hono/utils/cookie'
import type { AppConfig, ServerConfig } from '../config.ts'
import { mysqlHost } from '../engines/mysql-host.ts'
import { neutralServerConfig } from '../engines/registry.ts'
import { SecretBox } from '../session/crypto.ts'
import { type Gates, gates } from './gates.ts'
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
  signonPerson,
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

/** How sign-on reaches one engine: its provisioner, and a session as the creator account. */
export interface EngineProvisioning {
  provisioner: LoginProvisioner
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
      const { conn, end } = await openStandalone(
        server,
        { user: admin.user, password: admin.password },
        [],
        mysqlHost,
      )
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
        server: inner.server,
        scope: inner.scope,
        target: inner.target,
        // no post-connect set-up ran: the provisioner asks the server for what it needs
        settings: {},
        transaction: null,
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

/**
 * PostgreSQL, over connections of its own: the creator account's sessions are not in a login's
 * pools, and none of their statements reach a statement log.
 */
export function postgresqlProvisioning(): EngineProvisioning {
  const connector = new PgConnector({ poolSize: 1 })
  return {
    provisioner: createLoginProvisioner(),
    async open(server, index, admin) {
      const loginKey = `provision:${randomUUID()}`
      const session = await connector.open({
        loginKey,
        server: neutralServerConfig(server, index),
        creds: { user: admin.user, password: admin.password },
        scope: SERVER_SCOPE,
        log: { record: () => {} },
      })
      return {
        session,
        async close() {
          session.release()
          await connector.dropLogin(loginKey).catch(() => {})
        },
      }
    },
  }
}

/**
 * SQL Server, over connections of its own like PostgreSQL. The session is in the server's
 * configured database, where a new login gets a user without roles.
 */
export function mssqlProvisioning(): EngineProvisioning {
  const connector = new MssqlConnector({ poolSize: 1 })
  return {
    provisioner: createMssqlLoginProvisioner(),
    async open(server, index, admin) {
      const loginKey = `provision:${randomUUID()}`
      const session = await connector.open({
        loginKey,
        server: neutralServerConfig(server, index),
        creds: { user: admin.user, password: admin.password },
        scope: SERVER_SCOPE,
        log: { record: () => {} },
      })
      return {
        session,
        async close() {
          session.release()
          await connector.dropLogin(loginKey).catch(() => {})
        },
      }
    },
  }
}

/**
 * The engine's `loginName` found no name it can store for an identity: too long, or a character
 * the engine refuses. Named as the engines' refusals are, so that the page tells the person why.
 */
export class LoginNameRefused extends Error {
  readonly reason = 'invalid-name' as const
  constructor(message: string) {
    super(message)
    this.name = 'LoginProvisionError'
  }
}

/**
 * The reason an engine's provisioner gave for not acting, when it is one that can be shown: a name
 * or a password it does not take (nothing was sent to the server, and nothing about it is secret).
 * Told by shape, the engines' classes are theirs.
 */
export function provisionRefusal(e: unknown): string | null {
  if (!(e instanceof Error) || !/LoginProvisionError$/.test(e.name)) return null
  const reason = (e as { reason?: unknown }).reason
  if (reason !== 'invalid-name' && reason !== 'invalid-password') return null
  const text = e.message.trim().slice(0, 300)
  return /[.!?]$/.test(text) ? text : `${text}.`
}

// ── the access gate ────────────────────────────────────────────────────────────────────────────

export type { AccessDecision, AccessGate }

const allowAll: AccessGate = () => ({ allow: true })

// ── the helper ─────────────────────────────────────────────────────────────────────────────────

export type AdminCredentials =
  | { user: string; password: string }
  | ((server: { index: number; name: string; engine: string }) => { user: string; password: string })

/** The pipeline's steps (`sources`, `gate`, `policy`, `requireVerified`), and what this application adds. */
export interface SignOnOptions extends SignonPipeline {
  /** The server to sign on to. Default: `?server=N` of the request, then the page's server. */
  server?: number
  /** The account that creates logins, per server when they differ. */
  admin: AdminCredentials
  /** An identity already established (the callback of an interactive source). */
  identity?: Identity
  /**
   * Skip the provisioning when this process already made the login with this password. What the
   * agent API does, which signs on with every request; a page signs on once and always provisions.
   */
  reuse?: boolean
  /**
   * With `reuse`: how long the access gate's answer for an identity and a server is believed, in
   * milliseconds, so that an agent which signs on with every request does not make the gate (an
   * HTTP service, usually) answer every request. Default 30 000; 0 asks every time. A grant is
   * never believed beyond its `until`, and a refusal or a pending approval never longer than
   * 3 seconds. Without `reuse` (a page) the gate is always asked.
   */
  gateCacheMs?: number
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
      provisioned: EnsureLoginResult | 'cached'
    }
  | { status: 'denied' | 'pending'; identity: Identity; server: number; message: string }

export interface PageOptions extends SignOnOptions {
  /** The page title and heading. */
  title?: string
  /** The heading of the page for an approval that is waited for. Default 'Waiting for approval'. */
  pendingTitle?: string
  /** The heading of the page for a refusal of the gate. Default 'No access'. */
  deniedTitle?: string
  /**
   * What a browser gets that carries no identity. 'redirect' (default): it is sent to the login
   * page of the interactive source at once. 'choose': a page with a button that leads there (and
   * the password form, when that is on), so nobody is sent to the provider without asking.
   */
  landing?: 'redirect' | 'choose'
  /**
   * A user name and password form for database logins that exist already, as phpMyAdmin's
   * examples/signon.php has it. What is typed becomes the SignonSession as it is: no login is
   * made or changed, and neither the identity sources nor the access gate are asked. Off by
   * default; leave it off when the gate is what limits who may sign on.
   */
  passwordForm?: boolean
  /** The provider's name on the button ("Sign in with Example"). Default "single sign-on". */
  providerName?: string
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
  /** What is known about where the request comes from. */
  readonly request: {
    /** The client address after TrustedProxies ('' when unknown). */
    clientIp: string
    /** The address of the socket: the reverse proxy when there is one ('' when unknown). */
    peerIp: string
  }
  /**
   * Who the request is from, and nothing else: no gate is asked and no login is made. Null when
   * no source knows; with `requireVerified`, also for an identity no signature vouches for. Throws
   * `IdentityRejected` for a credential that is present and not valid. For a page that wants to
   * greet or route the user before signing on; pass the result to `signOn` as `identity`.
   */
  identify(
    request: Request,
    opts: Pick<SignonPipeline, 'sources' | 'requireVerified'>,
  ): Promise<Identity | null>
  /**
   * Makes the access gate be asked again at the next sign-on: for one identity (on every server),
   * or for everybody. For a module that learns that a grant was withdrawn.
   */
  forgetAccess(identity?: Pick<Identity, 'source' | 'subject'>): void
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
  agentCredentials(
    request: Request,
    opts: SignOnOptions,
  ): Promise<{
    user: string
    password: string
    /** For a server without accounts: the e-mail address and groups the source vouched for. */
    person?: { email?: string; groups?: readonly string[] }
  } | null>
  lockLogin(req: {
    server?: number
    admin: { user: string; password: string }
    name: string
    host?: string
  }): Promise<LockLoginResult>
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
  /** Access gates to compose: allow-lists, `allOf` / `anyOf`, and a gate that asks an HTTP service. */
  gates: Gates
  IdentityRejected: typeof IdentityRejected
  /**
   * What this helper can do, for a module that also runs on older versions:
   * `ctx.signon.features?.includes('gates.sources')`. Names are only ever added.
   */
  readonly features: readonly string[]
}

/** The names of {@link SignonHelper.features}. */
export const SIGNON_FEATURES: readonly string[] = [
  // list gates refuse the other kind of identity and take `services` / `people`
  'gates.closed-lists',
  // list gates take `sources`
  'gates.sources',
  // oidc: `bearer.service` decides what a machine client's token is
  'oidc.bearer-service',
  // page(): with landing 'choose', a person already signed on through the provider on another
  // server of the page is sent to the provider without the page in between
  'page.silent-switch',
  // page(): a pending approval and a refusal are different pages (X-Signon-Status)
  'page.pending',
  // page(): a login the engine cannot make is explained instead of reported as an outage
  'page.provision-errors',
]

export interface SignonEnvironment {
  cfg: AppConfig
  /** The engines sign-on can provision on, by `Servers[i].engine`. Default: MySQL, PostgreSQL and SQL Server. */
  engines?: Readonly<Record<string, EngineProvisioning>>
  now?: () => number
}

export interface PageServer {
  index: number
  name: string
  engine: string
  canProvision: boolean
  config: ServerConfig
  /**
   * false for a server of an engine without accounts (SQLite): nothing is provisioned, the login is
   * the person (their e-mail address, else the source's subject), and the session carries their
   * address and groups for the server's own rules. Absent: true.
   */
  accounts?: boolean
}

/** The servers one sign-on page serves: the signon servers whose SignonURL has this path. */
export function signonServers(
  cfg: AppConfig,
  base: string,
  pathOf: (url: string) => string | null,
  engines: Readonly<Record<string, EngineProvisioning>>,
  accountless: (index: number) => boolean = () => false,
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
      ...(accountless(Number(key)) ? { accounts: false } : {}),
    })
  }
  return out
}

const DEFAULT_ENGINES: Readonly<Record<string, EngineProvisioning>> = {
  mysql: mysqlProvisioning(),
  postgresql: postgresqlProvisioning(),
  mssql: mssqlProvisioning(),
}

/**
 * The state that outlives a request: which logins this process already made (agent requests sign
 * on each time; the login is made once per identity and password, then reused).
 */
export class SignonState {
  readonly provisioned = new Map<string, string>()
  /** The flavour of each server a creator account has connected to, by server index. */
  readonly flavors = new Map<number, string>()
  /** What the access gate last said about an identity on a server (agent requests only). */
  readonly decisions = new Map<string, CachedDecision>()
}

interface CachedDecision {
  decision: AccessDecision
  /** Believed until then (milliseconds since the epoch). */
  expires: number
  server: number
  source: string
  subject: string
  /** The login the identity signed on as, once known: log out and lock find the entry by it. */
  login?: string
}

/** How many gate decisions are remembered; the oldest go first. */
const MAX_DECISIONS = 2000
const DEFAULT_GATE_CACHE_MS = 30_000
/** A refusal or a pending approval is asked for again after this, whatever the configured time. */
const MAX_REFUSAL_CACHE_MS = 3000

/** Everything a gate may go by: the same person with other groups is another question. */
function decisionKey(server: number, identity: Identity): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        server,
        identity.source,
        identity.kind,
        identity.subject,
        identity.verified,
        identity.email ?? null,
        [...(identity.groups ?? [])].sort(),
      ]),
    )
    .digest('base64url')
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
    fn: (p: LoginProvisioner, s: Session) => Promise<T>,
  ): Promise<T> {
    const p = provisioning(server)
    const { session, close } = await p.open(server.config, server.index, admin)
    // what loginName goes by from now on: MariaDB stores longer names than MySQL
    state.flavors.set(server.index, session.identity.flavor)
    try {
      return await fn(p.provisioner, session)
    } finally {
      await close().catch(() => {})
    }
  }
  const loginName = (identity: string, server?: number, opts?: LoginNameOptions): string => {
    const srv = pick(server)
    const flavor = state.flavors.get(srv.index)
    const res = provisioning(srv).provisioner.loginName(
      identity,
      flavor !== undefined ? { flavor } : undefined,
      opts,
    )
    // a name the engine cannot store is explained on the page, not reported as an outage
    if ('error' in res) throw new LoginNameRefused(res.error)
    return res.name
  }
  const namer = (name: string, server: { index: number }, opts?: LoginNameOptions) =>
    loginName(name, server.index, opts)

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

  /** One source, or several as one. A single source in a list is that source. */
  function sourceOf(opts: Pick<SignonPipeline, 'sources'>): AppIdentitySource {
    if (!Array.isArray(opts.sources)) return opts.sources as AppIdentitySource
    const list = opts.sources as readonly AppIdentitySource[]
    return list.length === 1 ? (list[0] as AppIdentitySource) : firstOf(...list)
  }

  async function identify(
    request: Request,
    opts: Pick<SignonPipeline, 'sources' | 'requireVerified'>,
  ): Promise<Identity | null> {
    const identity = await sourceOf(opts).identify(request, req)
    return identity !== null && opts.requireVerified === true && !identity.verified ? null : identity
  }

  /**
   * The gate's answer. An agent request (`reuse`) believes the last one for a short while; the
   * entry it is kept in is returned so that the login can be noted on it.
   */
  async function decide(
    identity: Identity,
    about: { index: number; name: string; engine: string },
    opts: SignOnOptions,
  ): Promise<{ decision: AccessDecision; remembered: CachedDecision | null }> {
    const gate = opts.gate ?? allowAll
    const ttl = opts.gateCacheMs ?? DEFAULT_GATE_CACHE_MS
    if (opts.reuse !== true || opts.gate === undefined || !(ttl > 0)) {
      return { decision: await gate(identity, about), remembered: null }
    }
    const key = decisionKey(about.index, identity)
    const at = now()
    const known = state.decisions.get(key)
    if (known !== undefined) {
      if (known.expires > at) return { decision: known.decision, remembered: known }
      state.decisions.delete(key)
    }
    const decision = await gate(identity, about)
    let life = decision.allow ? ttl : Math.min(ttl, MAX_REFUSAL_CACHE_MS)
    if (decision.allow && decision.until !== undefined) life = Math.min(life, decision.until.getTime() - at)
    if (!(life > 0)) return { decision, remembered: null }
    while (state.decisions.size >= MAX_DECISIONS) {
      const oldest = state.decisions.keys().next().value
      if (oldest === undefined) break
      state.decisions.delete(oldest)
    }
    const remembered: CachedDecision = {
      decision,
      expires: at + life,
      server: about.index,
      source: identity.source,
      subject: identity.subject,
    }
    state.decisions.set(key, remembered)
    return { decision, remembered }
  }
  function forgetDecisions(match: (entry: CachedDecision) => boolean): void {
    for (const [key, entry] of state.decisions) if (match(entry)) state.decisions.delete(key)
  }

  async function signOn(request: Request, opts: SignOnOptions): Promise<SignOnResult | null> {
    const server = pick(opts.server ?? requested(request))
    const source = sourceOf(opts)
    const identity = opts.identity ?? (await identify(request, opts))
    if (identity === null) return null

    const about = { index: server.index, name: server.name, engine: server.engine }
    const { decision, remembered } = await decide(identity, about, opts)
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

    if (server.accounts === false) {
      // no database login to make: the person is who the server's own rules are matched against
      const name = identity.email ?? identity.subject
      if (remembered !== null) remembered.login = name
      const data: SignonSessionData = {
        PMA_single_signon_user: name,
        PMA_single_signon_password: '',
        PMA_single_signon_cfgupdate: { verbose: identity.displayName ?? identity.email ?? name },
        ...(identity.email !== undefined ? { BMA_signon_email: identity.email } : {}),
        BMA_signon_groups: [...(identity.groups ?? [])],
        ...(expiresAt !== null ? { BMA_signon_expires: Math.floor(expiresAt.getTime() / 1000) } : {}),
        ...(source.logoutUrlOf !== undefined || source.loginRedirect !== undefined
          ? { BMA_signon_source: identity.source }
          : {}),
      }
      return {
        status: 'ok',
        identity,
        server: server.index,
        credentials: { user: name, password: '' },
        data,
        cookie: sessionCookie(data, { server: server.index, expiresAt }),
        expiresAt,
        provisioned: 'cached',
      }
    }

    const admin = typeof opts.admin === 'function' ? opts.admin(about) : opts.admin
    const keyOf = (l: ProvisionLogin) => `${server.index}\0${l.host ?? ''}\0${l.name}`
    let login: ProvisionLogin
    let provisioned: EnsureLoginResult | 'cached' = 'cached'
    if (state.flavors.has(server.index)) {
      login = opts.policy.credentials(identity, about)
      if (opts.reuse !== true || state.provisioned.get(keyOf(login)) !== login.password) {
        const wanted = login
        provisioned = await asAdmin(server, admin, (p, s) => p.ensureLogin(s, wanted))
      }
    } else {
      // The policy names the login through the engine's loginName, whose limits depend on the
      // flavour. The first sign-on to a server learns it from the creator's session, and names
      // the login there.
      const made = await asAdmin(server, admin, async (p, s) => {
        const wanted = opts.policy.credentials(identity, about)
        return { wanted, res: await p.ensureLogin(s, wanted) }
      })
      login = made.wanted
      provisioned = made.res
    }
    if (provisioned !== 'cached') {
      const key = keyOf(login)
      state.provisioned.set(key, login.password)
    }
    if (remembered !== null) remembered.login = login.name

    const data: SignonSessionData = {
      PMA_single_signon_user: login.name,
      PMA_single_signon_password: login.password,
      PMA_single_signon_cfgupdate: { verbose: identity.displayName ?? identity.email ?? login.name },
      ...(expiresAt !== null ? { BMA_signon_expires: Math.floor(expiresAt.getTime() / 1000) } : {}),
      // several sources: log out must find the page of the one that was used
      // which source it was: for the log-out page of several sources, and so that the page knows
      // a session that came through the provider's login
      ...(source.logoutUrlOf !== undefined || source.loginRedirect !== undefined
        ? { BMA_signon_source: identity.source }
        : {}),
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
    more: Record<string, string> = {},
  ) {
    const headers = new Headers({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      ...more,
    })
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

  // ── the password form ────────────────────────────────────────────────────────────────────────

  /** Holds the form's token: a POST counts only from a browser this page gave the form to. */
  const FORM_COOKIE = 'bma_signon_form'
  const formBox = () => new SecretBox(cfg.blowfish_secret, 'signon-form')
  const cookieOf = (request: Request, name: string): string | undefined => {
    for (const part of (request.headers.get('cookie') ?? '').split(';')) {
      const eq = part.indexOf('=')
      if (eq < 0 || part.slice(0, eq).trim() !== name) continue
      try {
        return decodeURIComponent(part.slice(eq + 1).trim())
      } catch {
        return undefined
      }
    }
    return undefined
  }
  function formCookie(server: PageServer, token: string | null): string {
    const base = {
      path: req.base === '' ? '/' : req.base,
      httpOnly: true,
      secure: server.config.SignonCookieParams.secure,
      sameSite: 'Strict' as const,
    }
    return token === null
      ? serialize(FORM_COOKIE, '', { ...base, maxAge: 0 })
      : serialize(FORM_COOKIE, formBox().encrypt(token), base)
  }
  /** The token of the form this browser holds, or a new one (with the cookie that stores it). */
  function formToken(request: Request, server: PageServer): { token: string; cookies: string[] } {
    const sealed = cookieOf(request, FORM_COOKIE)
    const known = sealed === undefined ? null : formBox().decrypt(sealed)
    if (known !== null && /^[0-9a-f]{64}$/.test(known)) return { token: known, cookies: [] }
    const token = randomBytes(32).toString('hex')
    return { token, cookies: [formCookie(server, token)] }
  }
  function formTokenValid(request: Request, sent: string): boolean {
    const sealed = cookieOf(request, FORM_COOKIE)
    const known = sealed === undefined ? null : formBox().decrypt(sealed)
    if (known === null || known.length !== sent.length) return false
    return timingSafeEqual(Buffer.from(known), Buffer.from(sent))
  }
  /** A form post from a page of another origin is not this page's form. */
  function sameOrigin(request: Request): boolean {
    const origin = request.headers.get('origin')
    if (origin === null) return true
    if (origin === 'null') return false
    try {
      return new URL(origin).host === (request.headers.get('host') ?? new URL(request.url).host)
    } catch {
      return false
    }
  }

  /**
   * The page a browser without an identity gets when it is not sent on at once: the button to
   * the provider, and the user name and password form when that is on.
   */
  function entryPage(
    request: Request,
    status: number,
    title: string,
    server: PageServer,
    opts: PageOptions,
    interactive: boolean,
    extra: {
      error?: string
      notice?: string
      link?: { href: string; label: string }
      cookies?: string[]
    } = {},
  ): Response {
    const headers = new Headers({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    for (const c of extra.cookies ?? []) headers.append('Set-Cookie', c)
    const action = `${req.base}/`
    let form = ''
    if (opts.passwordForm === true) {
      const { token, cookies } = formToken(request, server)
      for (const c of cookies) headers.append('Set-Cookie', c)
      const choice =
        servers.length > 1
          ? `<p><label for="select_server">Server</label><br><select name="server" id="select_server">${servers
              .map(
                (s) =>
                  `<option value="${s.index}"${s.index === server.index ? ' selected' : ''}>${esc(s.name)}</option>`,
              )
              .join('')}</select></p>`
          : `<input type="hidden" name="server" value="${server.index}">`
      form = `<form method="post" action="${esc(action)}" autocomplete="off">
<input type="hidden" name="token" value="${token}">${choice}
<p><label for="input_username">Username</label><br><input type="text" name="pma_username" id="input_username" autocomplete="username" required></p>
<p><label for="input_password">Password</label><br><input type="password" name="pma_password" id="input_password" autocomplete="current-password"></p>
<p><input type="submit" id="input_go" value="Log in"></p></form>`
    }
    const sso = interactive
      ? `<p><a id="signon_sso" href="${esc(`${action}?server=${server.index}&sso`)}">Sign in with ${esc(
          opts.providerName ?? 'single sign-on',
        )}</a></p>`
      : ''
    return new Response(
      `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 34rem; margin: 15vh auto; padding: 0 1rem">
<h1 style="font-size: 1.25rem">${esc(title)}</h1>${
        extra.error === undefined ? '' : `<p role="alert" id="signon_error">${esc(extra.error)}</p>`
      }${extra.notice === undefined ? '' : `<p>${esc(extra.notice)}</p>`}${sso}${form}${
        extra.link === undefined
          ? ''
          : `<p><a href="${esc(extra.link.href)}">${esc(extra.link.label)}</a></p>`
      }</body></html>`,
      { status, headers },
    )
  }

  async function page(request: Request, opts: PageOptions): Promise<Response> {
    const title = opts.title ?? 'Sign on'
    const url = new URL(request.url)
    const source = sourceOf(opts)
    const interactive = source.loginRedirect !== undefined
    const withForm = opts.passwordForm === true
    const retry = (server: number) => ({
      href: servers.length > 1 ? `${req.base}/?server=${server}` : `${req.base}/`,
      label: 'Sign on again',
    })
    let serverIndex = req.defaultServer
    try {
      let server = pick(opts.server ?? requested(request))
      serverIndex = server.index

      if (withForm && request.method === 'POST' && url.pathname !== `${req.base}/callback`) {
        let fields: FormData
        try {
          fields = await request.formData()
        } catch {
          return entryPage(request, 400, title, server, opts, interactive, {
            error: 'The form could not be read.',
          })
        }
        const text = (name: string) => {
          const v = fields.get(name)
          return typeof v === 'string' ? v : ''
        }
        if (opts.server === undefined && /^\d+$/.test(text('server'))) {
          server = pick(Number(text('server')))
          serverIndex = server.index
        }
        if (!sameOrigin(request) || !formTokenValid(request, text('token'))) {
          return entryPage(request, 403, title, server, opts, interactive, {
            error: 'The form has expired. Please try again.',
            cookies: [formCookie(server, null)],
          })
        }
        const user = text('pma_username')
        if (user === '') return entryPage(request, 200, title, server, opts, interactive)
        // as examples/signon.php: what was typed is the login; the server decides whether it is one
        return redirect(req.returnTo, [
          formCookie(server, null),
          sessionCookie(
            { PMA_single_signon_user: user, PMA_single_signon_password: text('pma_password') },
            { server: server.index },
          ),
        ])
      }

      if (url.searchParams.has('logout')) {
        const session = currentSession(request, server)
        const login = session?.PMA_single_signon_user
        if (login !== undefined && login !== '')
          forgetDecisions((d) => d.server === server.index && d.login === login)
        // the page of the source that identified this user; of the first that has one when unknown
        const used = session?.BMA_signon_source
        const out =
          used !== undefined && source.logoutUrlOf !== undefined ? source.logoutUrlOf(used) : source.logoutUrl
        const link =
          out !== undefined
            ? { href: out, label: 'Also sign out at the identity provider' }
            : retry(server.index)
        const cookies = [sessionCookie(null, { server: server.index })]
        if (withForm)
          return entryPage(request, 200, title, server, opts, interactive, {
            notice: 'You are signed out of the database server.',
            ...(out !== undefined ? { link } : {}),
            cookies,
          })
        return message(200, title, 'You are signed out of the database server.', link, cookies)
      }

      let finished: { result: SignOnResult | null; returnTo: string; cookies: string[] } | null = null
      if (url.pathname === `${req.base}/callback` && source.handleCallback !== undefined) {
        const cb = await source.handleCallback(request)
        if (cb instanceof Response) return cb
        const back = unpackReturn(cb.returnTo)
        const cookies = cb.setCookies !== undefined ? [...cb.setCookies] : []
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
          const cookies = [sessionCookie(null, { server: server.index })]
          if (withForm)
            return entryPage(request, 403, title, server, opts, interactive, { error: failed, cookies })
          return message(403, title, failed, retry(server.index), cookies)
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
          const asked = url.searchParams.has('sso')
          // with the choice page, someone who came through the provider to another server of this
          // page has made the choice already: switching servers does not ask again
          const chosen =
            !url.searchParams.has('form') &&
            servers.some((other) => {
              if (other.index === server.index) return false
              const theirs = currentSession(request, other)
              return (
                theirs !== null &&
                theirs.BMA_signon_source === (source.interactiveId ?? source.id) &&
                theirs.PMA_single_signon_user !== undefined &&
                theirs.PMA_single_signon_user !== '' &&
                !signonExpired(theirs, now())
              )
            })
          if (
            interactive &&
            (asked || chosen || (opts.landing !== 'choose' && !url.searchParams.has('form')))
          ) {
            return await (source.loginRedirect as NonNullable<AppIdentitySource['loginRedirect']>)(
              request,
              packReturn(server.index, req.returnTo),
            )
          }
          if (interactive || withForm) return entryPage(request, 200, title, server, opts, interactive)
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
      if (result.status === 'pending') {
        // not a refusal: the same request is worth making again
        return message(
          403,
          opts.pendingTitle ?? 'Waiting for approval',
          result.message,
          { href: retry(result.server).href, label: 'Check again' },
          cookies,
          { 'X-Signon-Status': 'pending', 'Retry-After': '30' },
        )
      }
      if (result.status !== 'ok') {
        return message(403, opts.deniedTitle ?? 'No access', result.message, undefined, cookies, {
          'X-Signon-Status': 'denied',
        })
      }
      return redirect(returnTo, [...cookies, result.cookie])
    } catch (e) {
      if (e instanceof IdentityRejected) return message(403, title, e.message, retry(serverIndex))
      const cannot = provisionRefusal(e)
      if (cannot !== null) {
        // nothing was sent to the server and nothing is secret about why: the name or the
        // password the policy derives is one this engine does not take
        console.error('[signon]', e)
        return message(
          403,
          title,
          `A database login cannot be made for you on this server: ${cannot} Ask an administrator.`,
          undefined,
          [],
          { 'X-Signon-Status': 'unprovisionable' },
        )
      }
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
    features: SIGNON_FEATURES,
    request: { clientIp: req.clientIp, peerIp: req.peerIp ?? '' },
    identify,
    forgetAccess(identity) {
      if (identity === undefined) state.decisions.clear()
      else forgetDecisions((d) => d.source === identity.source && d.subject === identity.subject)
    },
    signOn,
    page,
    async agentCredentials(request, opts) {
      try {
        const r = await signOn(request, { reuse: true, ...opts })
        if (r === null || r.status !== 'ok') return null
        // a server without accounts goes by who the person is: what the session would carry
        const person = signonPerson(r.data)
        return person === undefined ? r.credentials : { ...r.credentials, person }
      } catch (e) {
        if (e instanceof IdentityRejected) return null
        throw e
      }
    },
    lockLogin: ({ server, admin, name, host }) =>
      asAdmin(pick(server), admin, async (p, s) => {
        const res = await p.lockLogin(s, name, host)
        // the next sign-on must not take the login for made
        for (const key of state.provisioned.keys())
          if (key.endsWith(`\0${name}`)) state.provisioned.delete(key)
        // and the gate is asked again: whoever locked the login may have withdrawn the grant too
        const index = pick(server).index
        forgetDecisions((d) => d.server === index && d.login === name)
        return res
      }),
    unlockLogin: ({ server, admin, name, host }) =>
      asAdmin(pick(server), admin, (p, s) => p.unlockLogin(s, name, host)),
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
    gates,
    IdentityRejected,
  }
}
