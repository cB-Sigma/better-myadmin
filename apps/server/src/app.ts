import {
  CSRF_COOKIE,
  CSRF_HEADER,
  type Executed,
  QUERY_HEADER,
  SESSION_COOKIE,
  USER_ERRORS_HEADER,
} from '@bettermyadmin/contracts'
import { type PoolManager, statementLog } from '@bettermyadmin/engine-mysql'
import type { Language, LanguageManager, Translator } from '@bettermyadmin/i18n'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import { checkAgentRequest, isAgentPath } from './agent/auth.ts'
import { agentRoutes } from './agent/routes.ts'
import { logUser } from './auth/auth-log.ts'
import { requestClientIp } from './auth/login.ts'
import { authPageGate, isPageRequest } from './auth/page-gate.ts'
import { signonPages } from './auth/signon-page.ts'
import type { AppConfig } from './config.ts'
import { requestScope, runInRequestScope } from './db/request-scope.ts'
import type { ServerEngines } from './engines/registry.ts'
import { configPermissions } from './http/config-permissions.ts'
import { BmaError, CsrfError } from './http/errors.ts'
import { isHttpsRequest, securityHeaders } from './http/headers.ts'
import { legacyUrls } from './http/legacy-urls.ts'
import { requestProblemChecking } from './http/request-problems.ts'
import { sqlLog } from './http/sql-log.ts'
import { languageLoading, languageManager } from './i18n.ts'
import { formatSqlForDisplay } from './query/message.ts'
import { authRoutes } from './routes/auth.ts'
import { i18nRoutes } from './routes/i18n.ts'
import { metaRoutes } from './routes/meta.ts'
import { serverRoutes } from './routes/server.ts'
import { setupRoutes } from './routes/setup.ts'
import { telemetryRoutes } from './routes/telemetry.ts'
import { type SecretBox, safeEqual } from './session/crypto.ts'
import { newSession, nowSeconds } from './session/manager.ts'
import { mergeChanges } from './session/merge.ts'
import type { SessionData, SessionStore } from './session/store.ts'

export interface AppDeps {
  cfg: AppConfig
  store: SessionStore
  pools: PoolManager
  /** The engine of each configured server: the one place that selects by `Servers[i].engine`. */
  engines: ServerEngines
  /** Encrypts credentials kept in the session store. */
  credBox: SecretBox
  /** Encrypts the recalled-username cookie (LoginCookieRecall). */
  userBox: SecretBox
  /** blowfish_secret as configured, before main.ts generated one (home page key-length warnings). */
  configuredSecret?: string
  /** True when blowfish_secret was generated into DataDir because the configuration had none. */
  secretGenerated?: boolean
  /** The configuration file that was loaded (none: defaults and environment only). */
  configFile?: string
}

export interface AppEnv {
  Variables: {
    deps: AppDeps
    session: SessionData
    /** True when the session did not exist before this request. */
    sessionIsNew: boolean
    /** The idle check reports the user's activity itself: the request does not count as activity. */
    keepLastSeen?: boolean
    executed: Executed[]
    isHttps: boolean
    /** The request's language (LanguageManager::selectLanguage) and its catalogue. */
    languageManager: LanguageManager
    language: Language
    tr: Translator
    languageWarning: boolean
    /** What the engine-neutral API refused before the request went on to the MySQL page services. */
    neutralRefusal?: BmaError
  }
}

export function createApp(deps: AppDeps) {
  const app = new Hono<AppEnv>()

  app.onError((err, c) => {
    if (err instanceof BmaError) {
      const env = err.toEnvelope()
      // Generator::mysqlDie shows formatSql($sqlQuery, true): a statement with a large literal
      // (an uploaded BLOB) is not sent back whole
      if (typeof env.error.sql === 'string') env.error.sql = formatSqlForDisplay(env.error.sql, deps.cfg)
      return c.json(env, err.status as 400)
    }
    console.error(err)
    // `environment` = development shows the exception and where it was raised
    // pma: src/Error/ErrorHandler.php::handleException (hideLocation)
    if (deps.cfg.environment === 'development') {
      const where = err.stack?.split('\n')[1]?.trim().replace(/^at /, '') ?? ''
      const message = `${err.name}: ${err.message}${where === '' ? '' : ` (${where})`}`
      return c.json({ error: { code: 'INTERNAL', message } }, 500)
    }
    return c.json({ error: { code: 'INTERNAL', message: 'Internal error.' } }, 500)
  })

  app.use('*', securityHeaders(deps.cfg))

  const session = sessionMiddleware(deps)
  const language = languageLoading(languageManager(deps.cfg))
  const permissions = configPermissions()
  // one user link and one control link per request (db/request-scope.ts)
  app.use('/api/*', (c, next) =>
    runInRequestScope(async () => {
      await next()
      // ErrorHandler::addUserError of the connection set-up (DatabaseInterface::postConnect)
      const errors = requestScope()?.userErrors ?? []
      if (errors.length > 0) {
        const unique = [...new Map(errors.map((e) => [JSON.stringify(e), e])).values()]
        try {
          c.res.headers.set(USER_ERRORS_HEADER, encodeURIComponent(JSON.stringify(unique)))
        } catch {
          // a response with immutable headers (a stream): nothing to add
        }
      }
      const query = requestScope()?.query
      if (query !== undefined) {
        const value = encodeURIComponent(JSON.stringify(query))
        // a statement too long for a header is not shown (pma: MaxCharactersInDisplayedSQL)
        if (value.length <= 16_384) {
          try {
            c.res.headers.set(QUERY_HEADER, value)
          } catch {
            // immutable headers: nothing to add
          }
        }
      }
    }),
  )
  // the agent API (/api/agent/…) has no session: every request authenticates itself
  const sessionOnly =
    (mw: MiddlewareHandler<AppEnv>): MiddlewareHandler<AppEnv> =>
    (c, next) =>
      isAgentPath(c.req.path) ? next() : mw(c, next)
  app.use('/api/*', sessionOnly(session))
  app.use('/api/*', sessionOnly(sqlLog()))
  app.use('/api/*', sessionOnly(language))
  app.use('/api/*', sessionOnly(permissions))
  app.use('/api/*', sessionOnly(requestProblemChecking()))

  // phpMyAdmin's index.php?route=… and *.php addresses: to the page they name
  app.use('*', legacyUrls(deps))
  // a signon server's own login page (SignonPage), before the gate would redirect it to itself
  app.use('*', signonPages(deps))

  // page loads authenticate the http / signon servers (the SPA itself is served by main.ts)
  const gate = authPageGate()
  app.use('*', async (c, next) => {
    if (!isPageRequest(c.req.method, c.req.path)) return next()
    await session(c, async () => {
      await language(c, async () => {
        const r = await permissions(c, async () => {
          const g = await gate(c, next)
          if (g instanceof Response) c.res = g
        })
        if (r instanceof Response) c.res = r
      })
    })
  })

  // CSRF: double submit on every non-GET request (pma: TokenRequestParamChecking)
  app.use('/api/*', async (c, next) => {
    // the agent API carries its credentials in every request, never in a cookie: no token to
    // compare, but no cross-site request either (agent/auth.ts)
    if (isAgentPath(c.req.path)) {
      checkAgentRequest(c)
      return next()
    }
    const m = c.req.method
    if (m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS') {
      const header = c.req.header(CSRF_HEADER) ?? ''
      if (c.get('sessionIsNew') || header === '' || !safeEqual(header, c.get('session').csrfToken)) {
        // the login form's session (set_session) did not come back: its cookie was not stored
        if (c.get('sessionIsNew') && c.req.path === '/api/auth/login') {
          throw new CsrfError(
            c
              .get('tr')
              .gettext(
                'Failed to set session cookie. Maybe you are using HTTP instead of HTTPS to access phpMyAdmin.',
              ),
          )
        }
        throw new CsrfError(c.get('tr').gettext('Error: Token mismatch'))
      }
    }
    await next()
  })

  app.route('/api/agent', agentRoutes(deps))
  app.route('/api/auth', authRoutes)
  app.route('/api/meta', metaRoutes)
  app.route('/api/i18n', i18nRoutes)
  app.route('/api/servers', serverRoutes)
  app.route('/api/telemetry', telemetryRoutes)
  app.route('/api/setup', setupRoutes)

  app.all('/api/*', (c) => {
    // a path the engine-neutral API has and refused, which no page service has either
    const refused = c.get('neutralRefusal')
    if (refused !== undefined) throw refused
    return c.json({ error: { code: 'NOT_FOUND', message: 'Not found.' } }, 404)
  })

  return app
}

export type App = ReturnType<typeof createApp>

/** The session: loaded or created, the cookie carries only the id; inactivity drops the logins. */
function sessionMiddleware(deps: AppDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    c.set('deps', deps)
    c.set('executed', statementLog(deps.cfg.DBG.sql))
    c.set('isHttps', isHttpsRequest(c.req.header('x-forwarded-proto'), c.req.url))
    const id = getCookie(c, SESSION_COOKIE)
    let session = id !== undefined ? await deps.store.get(id) : null
    c.set('sessionIsNew', session === null)
    // the session as stored when the request started: what this request changes (including the
    // inactivity logout below) is merged over what a concurrent request stored meanwhile
    // (PHP serialises a session's requests with the session lock)
    const loaded: unknown = session === null ? null : JSON.parse(JSON.stringify(session))
    if (session === null) session = newSession(deps.cfg.ServerDefault > 0 ? deps.cfg.ServerDefault : 1)
    else if (
      Object.keys(session.servers).length > 0 &&
      nowSeconds() - lastActivity(session) > deps.cfg.LoginCookieValidity
    ) {
      // inactivity logout (pma: AuthenticationFailure::NO_ACTIVITY, logged by logFailure)
      const ip = requestClientIp(c, deps.cfg.TrustedProxies)
      for (const login of Object.values(session.servers)) logUser(deps.cfg, login.user, 'no-activity', ip)
      session.servers = {}
      session.expired = true
      void deps.engines.dropSession(session.id)
    }
    c.set('session', session)
    await next()
    let s = c.get('session')
    if (loaded !== null && s.id === session.id) {
      const latest = await deps.store.get(s.id)
      // deleted meanwhile (logout, Session::secure() in another request): never bring it back
      if (latest === null) return
      s = mergeChanges(latest, loaded, s)
    }
    if (c.get('keepLastSeen') !== true) s.lastSeenAt = nowSeconds()
    await deps.store.set(s)
    writeSessionCookies(c, s)
  }
}

/**
 * The latest activity of the session: its last request or a window's reported activity.
 * pma: AuthenticationCookie::readCredentials (browser_access_time entries older than
 *      LoginCookieValidity are dropped; none left → logged out for inactivity)
 */
export function lastActivity(s: SessionData): number {
  return Math.max(s.lastSeenAt, ...Object.values(s.browserAccess ?? {}))
}

// biome-ignore lint/suspicious/noExplicitAny: any route path/input
export function writeSessionCookies(c: Context<AppEnv, any, any>, s: SessionData) {
  const { cfg } = c.get('deps')
  const secure = c.get('isHttps') || cfg.ForceSSL
  const sameSite = (['Lax', 'Strict', 'None'].includes(cfg.CookieSameSite) ? cfg.CookieSameSite : 'Strict') as
    | 'Lax'
    | 'Strict'
    | 'None'
  const path = cfg.Listen?.basePath !== undefined && cfg.Listen.basePath !== '' ? cfg.Listen.basePath : '/'
  // LoginCookieStore = 0 → browser-session cookie, otherwise kept that many seconds
  const maxAge = cfg.LoginCookieStore > 0 ? { maxAge: cfg.LoginCookieStore } : {}
  setCookie(c, SESSION_COOKIE, s.id, { path, httpOnly: true, secure, sameSite, ...maxAge })
  setCookie(c, CSRF_COOKIE, s.csrfToken, { path, httpOnly: false, secure, sameSite, ...maxAge })
}
