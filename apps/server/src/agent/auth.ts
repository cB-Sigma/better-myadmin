import { createHmac, randomBytes } from 'node:crypto'
import { type CapabilitySet, parseCapabilities } from '@bettermyadmin/engine-api'
import type { Engine, Scope, Session } from '@bettermyadmin/engine-api/server'
import type { Conn, Credentials } from '@bettermyadmin/engine-mysql'
import type { Translator } from '@bettermyadmin/i18n'
import type { Context } from 'hono'
import type { AppDeps } from '../app.ts'
import { accountlessLogin } from '../auth/cookie.ts'
import { AuthMessages, LoginFailure } from '../auth/failure.ts'
import { readBasicCredentials } from '../auth/http.ts'
import { checkRules, requestClientIp } from '../auth/login.ts'
import { loginRateLimiter } from '../auth/rate-limit.ts'
import { serverHelper } from '../auth/signon-context.ts'
import { loadAgentCredentials, signonPageFile } from '../auth/signon-page.ts'
import { provisionRefusal } from '../auth/signon-provisioning.ts'
import { type ServerConfig, getServer } from '../config.ts'
import { rethrow } from '../engines/http.ts'
import { AuthRequiredError, BmaError, NotFoundError, isMysqlError } from '../http/errors.ts'
import { neutralAgent } from './neutral.ts'
import type { AgentOps } from './ops.ts'
import { mysqlAgent } from './service.ts'

/**
 * Who an agent API request is (docs/features/16-agent-api.md): every request carries its own
 * credentials, there is no session and so no CSRF token.
 *
 *   config   the configured user
 *   cookie   HTTP Basic (the database user and password, as typed in the login form)
 *   http     HTTP Basic
 *   signon   the SignonPage module's `agentCredentials(request)` (e.g. a single sign-on proxy's
 *            header); without that export, none
 *
 * The credentials pass the login rules (AllowDeny, AllowRoot, AllowNoPassword) and the failed-login
 * limiter like a login, then connect as that account and no other: the database's own privileges
 * decide the rest, on every engine. There is no account of BetterMyAdmin's that a request could run
 * as instead.
 *
 * A server whose engine has no accounts (SQLite) asks who the person is in the same three ways:
 * the configured user, a name and password its `login_server` checks, or the person the sign-on
 * names, with the groups it vouched for. The server's own rules for that person decide the rest.
 */

/** A 401 that asks for HTTP Basic credentials (auth_type cookie / http). */
export class AgentAuthRequired extends AuthRequiredError {
  readonly basic: boolean
  constructor(message: string, basic: boolean) {
    super(message)
    this.basic = basic
  }
}

/** The agent API's paths: no session, no CSRF token (app.ts). */
export const isAgentPath = (path: string): boolean => path === '/api/agent' || path.startsWith('/api/agent/')

/**
 * The key of the pool keys: random, made when the process starts and never written anywhere. A pool
 * key only has to be the same for the same credentials within this process, so it is an HMAC under
 * this key, not a plain hash of the password: a key that leaks (a log, a heap dump) cannot be
 * tested against guessed passwords, as a fast unkeyed hash could, without the key as well.
 */
const POOL_KEY = randomBytes(32)

/**
 * The pool of a credential set: its own (session-less) pool key, never one of a login session.
 * `person`: what a sign-on vouched for beside the name, for a server that goes by it; the same name
 * with other groups is another login.
 */
export function agentPoolId(serverIndex: number, user: string, password: string, person?: unknown): string {
  const who = person === undefined ? '' : `\u0000${JSON.stringify(person)}`
  return `agent:${createHmac('sha256', POOL_KEY).update(`${serverIndex}\u0000${user}\u0000${password}${who}`).digest('hex')}`
}

const ACCESS_DENIED = new Set([1044, 1045, 1698])

/**
 * Cross-site requests are refused: a browser sends HTTP Basic credentials and a sign-on proxy's
 * cookie on its own, so a POST must be JSON (a form cannot send it without a CORS preflight, which
 * is never granted) and a request from a page of another origin is turned away.
 */
export function checkAgentRequest(c: Context): void {
  const origin = c.req.header('Origin')
  if (origin !== undefined && origin !== 'null') {
    let host = ''
    try {
      host = new URL(origin).host
    } catch {}
    if (host !== (c.req.header('Host') ?? new URL(c.req.url).host))
      throw new BmaError('FORBIDDEN', 'Cross-origin requests are not allowed.', 403)
  } else if (origin === 'null') {
    throw new BmaError('FORBIDDEN', 'Cross-origin requests are not allowed.', 403)
  }
  if (c.req.method === 'POST' && !/^application\/json\b/i.test(c.req.header('Content-Type') ?? ''))
    throw new BmaError('VALIDATION', 'The request body must be JSON (Content-Type: application/json).', 415)
}

/** What a request's credentials were found to be, kept for a minute so that a burst of requests asks once. */
class Remembered<T> {
  readonly #entries = new Map<string, { value: T; until: number }>()
  readonly #ms: number
  constructor(ms = 60_000) {
    this.#ms = ms
  }
  get(key: string): T | undefined {
    const e = this.#entries.get(key)
    if (e === undefined) return undefined
    if (e.until > Date.now()) return e.value
    this.#entries.delete(key)
    return undefined
  }
  set(key: string, value: T): void {
    // bounded: whoever sends many credential sets makes the others be asked again, nothing more
    if (this.#entries.size >= 2000) this.#entries.clear()
    this.#entries.set(key, { value, until: Date.now() + this.#ms })
  }
}

/** Per application: what its agent logins were found to be (capabilities, administrator, a checked password). */
interface AgentMemory {
  /** By pool and database: the capabilities of the login's connection there. */
  caps: Remembered<string[]>
  /** By pool: whether the account is an administrator of its server (`AllowRoot`). */
  privileged: Remembered<boolean>
  /** By pool: a name and password the `login_server` of an accountless server accepted. */
  checked: Remembered<true>
}
const MEMORY = new WeakMap<object, AgentMemory>()
function memoryOf(deps: AppDeps): AgentMemory {
  let m = MEMORY.get(deps.engines)
  if (m === undefined) {
    m = { caps: new Remembered(), privileged: new Remembered(), checked: new Remembered() }
    MEMORY.set(deps.engines, m)
  }
  return m
}

interface AgentLogin {
  creds: Credentials
  /** The 401 of this server asks for HTTP Basic. */
  basic: boolean
  ip: string | false
}

/** The credentials of the request, after the login rules and the limiter's lock. */
async function readLogin(
  c: Context,
  deps: AppDeps,
  serverIndex: number,
  server: ServerConfig,
  tr: Translator,
): Promise<AgentLogin> {
  const { cfg, engines } = deps
  const accounts = engines.authentication(serverIndex) === 'credentials'
  let creds: Credentials | null = null
  const basic = server.auth_type === 'cookie' || server.auth_type === 'http'
  if (server.auth_type === 'config') {
    creds = { user: server.user, password: server.password }
  } else if (basic) {
    creds = readBasicCredentials(c.req.header('Authorization'))
  } else if (server.auth_type === 'signon' && server.SignonPage !== '') {
    const hook = await loadAgentCredentials(signonPageFile(server))
    if (hook !== null) {
      let found: Awaited<ReturnType<typeof hook>>
      try {
        found = await hook(c.req.raw, {
          server: { index: serverIndex, config: server },
          clientIp: requestClientIp(c, cfg.TrustedProxies) || '',
          signon: serverHelper(cfg, c, serverIndex),
        })
      } catch (e) {
        // a login the engine cannot make (a name too long for it): said, as the sign-on page says it
        const cannot = provisionRefusal(e)
        if (cannot === null) throw e
        throw new BmaError(
          'FORBIDDEN',
          `A database login cannot be made for this identity on this server: ${cannot}`,
          403,
        )
      }
      if (found !== null) {
        creds = { user: found.user, password: found.password }
        if (found.person !== undefined) creds.person = found.person
      }
    }
  }
  if (creds === null || creds.user === '')
    throw new AgentAuthRequired(
      basic
        ? accounts
          ? 'Authentication required: send the database user and password with HTTP Basic.'
          : 'Authentication required: send your user name and password with HTTP Basic.'
        : server.auth_type === 'signon'
          ? 'Authentication required: the sign-on module found no credentials in this request.'
          : 'Authentication required.',
      basic,
    )

  const ip = requestClientIp(c, cfg.TrustedProxies)
  const limiter = loginRateLimiter(cfg)
  const locked = limiter.lockedMessage(ip, creds.user, tr)
  if (locked !== null) throw new BmaError('FORBIDDEN', locked, 429)
  if (accounts || !basic) {
    checkRules(
      server,
      creds.user,
      creds.password,
      ip,
      tr,
      engines.rootAccounts(serverIndex),
      engines.authentication(serverIndex),
    )
    return { creds, basic, ip }
  }
  // No accounts, and a name and password in the request: the server's `login_server` checks them
  // (its rules apply too), and the person is that user. Nothing of the password is kept.
  // the address is part of the rules that were checked
  const key = `${agentPoolId(serverIndex, creds.user, creds.password)}\u0000${ip || ''}`
  const memory = memoryOf(deps)
  if (memory.checked.get(key) === undefined) {
    try {
      await accountlessLogin(engines, serverIndex, creds.user, creds.password, ip, tr)
    } catch (e) {
      if (e instanceof LoginFailure && e.failureType === 'server-denied') {
        limiter.failed(ip, creds.user)
        throw new AgentAuthRequired('This user name and password were refused.', basic)
      }
      throw e
    }
    memory.checked.set(key, true)
  } else {
    // the rules of this server are the request's every time (its address is part of them)
    checkRules(server, creds.user, creds.password, ip, tr, [], 'none')
  }
  return { creds: { user: creds.user, password: '' }, basic, ip }
}

/**
 * Authenticates the request for server `serverIndex` and runs `fn` with the operations of that
 * server, on connections of the request's own account.
 */
export async function withAgent<T>(
  c: Context,
  deps: AppDeps,
  serverIndex: number,
  tr: Translator,
  fn: (ops: AgentOps) => Promise<T>,
): Promise<T> {
  const { cfg, engines } = deps
  if (!cfg.AgentApi) throw new NotFoundError('The agent API is not enabled (AgentApi).')
  const server = getServer(cfg, serverIndex)
  if (server === undefined) throw new NotFoundError(`Unknown server ${serverIndex}.`)
  checkAgentRequest(c)
  const login = await readLogin(c, deps, serverIndex, server, tr)
  // The one place that asks which of the two services a server has: the MySQL page services
  // (phpMyAdmin's behaviour, kept as it is), or the engine interface for every other engine.
  return engines.mysqlPages(serverIndex)
    ? withMysql(deps, serverIndex, server, tr, login, fn)
    : withEngine(c, deps, serverIndex, server, tr, login, fn)
}

async function withMysql<T>(
  deps: AppDeps,
  serverIndex: number,
  server: ServerConfig,
  tr: Translator,
  { creds, basic, ip }: AgentLogin,
  fn: (ops: AgentOps) => Promise<T>,
): Promise<T> {
  const { cfg, engines } = deps
  const limiter = loginRateLimiter(cfg)
  let conn: Conn
  try {
    conn = await engines.conn(agentPoolId(serverIndex, creds.user, creds.password), serverIndex, creds, [])
  } catch (e) {
    if (isMysqlError(e) && e.errno !== undefined && ACCESS_DENIED.has(e.errno)) {
      limiter.failed(ip, creds.user)
      throw new AgentAuthRequired('The MySQL server refused this user name and password.', basic)
    }
    throw e
  }
  limiter.succeeded(ip, creds.user)
  try {
    return await fn(mysqlAgent({ cfg, server, serverIndex, conn, tr }))
  } finally {
    conn.release()
  }
}

/** A session per operation, in the scope the operation names, of the pools of this credential set. */
async function withEngine<T>(
  c: Context,
  deps: AppDeps,
  serverIndex: number,
  server: ServerConfig,
  tr: Translator,
  { creds, basic, ip }: AgentLogin,
  fn: (ops: AgentOps) => Promise<T>,
): Promise<T> {
  const { cfg, engines } = deps
  const engine = engines.neutral(serverIndex) as Engine
  const { connector, descriptor } = engine
  const limiter = loginRateLimiter(cfg)
  const memory = memoryOf(deps)
  const poolId = agentPoolId(serverIndex, creds.user, creds.password, creds.person)
  const open = (scope: Scope): Promise<Session> =>
    connector.open(engines.openRequest(poolId, serverIndex, creds, scope))
  const capsOf = async (session: Session): Promise<CapabilitySet> => {
    // what decides is the database, not the schema
    const database = session.scope.level === 'server' ? '' : (session.scope.path[0]?.name ?? '')
    const key = `${poolId}\u0000${database}`
    const known = memory.caps.get(key)
    if (known !== undefined) return parseCapabilities(known)
    const caps = await engine.capabilities(session)
    memory.caps.set(key, caps.toJSON())
    return caps
  }

  const run = async (): Promise<T> => {
    // The login: a connection of the account, as the server-wide pages have it.
    let caps: CapabilitySet
    try {
      const session = await open({ level: 'server' })
      try {
        if (!server.AllowRoot) {
          // an administrator whatever its name (a PostgreSQL superuser), as at the login form
          let privileged = memory.privileged.get(poolId)
          if (privileged === undefined) {
            privileged = (await session.account?.())?.privileged ?? false
            memory.privileged.set(poolId, privileged)
          }
          if (privileged) throw new LoginFailure('root-denied', tr.gettext(AuthMessages.rootDenied))
        }
        caps = await capsOf(session)
      } finally {
        session.release()
      }
    } catch (e) {
      const refused = e instanceof BmaError ? null : connector.normaliseError(e)
      // nothing is kept of a login that did not come about
      if (refused !== null) await engines.dropSession(poolId, serverIndex).catch(() => {})
      if (refused?.kind === 'auth') {
        limiter.failed(ip, creds.user)
        throw new AgentAuthRequired(
          `The ${descriptor.label} server refused this user name and password.`,
          basic,
        )
      }
      throw rethrow(connector, e)
    }
    limiter.succeeded(ip, creds.user)

    // what ends a statement early: the request being closed, and ExecTimeLimit as for the console
    const closed = c.req.raw.signal
    const signal =
      cfg.ExecTimeLimit > 0
        ? AbortSignal.any([closed, AbortSignal.timeout(cfg.ExecTimeLimit * 1000)])
        : closed
    try {
      return await fn(neutralAgent({ cfg, engine, serverIndex, caps, capsOf, open, signal }))
    } catch (e) {
      throw rethrow(connector, e)
    }
  }

  const done = engines.agentInUse(poolId)
  try {
    return await run()
  } finally {
    done()
  }
}
