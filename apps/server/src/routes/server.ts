import type { Credentials } from '@bettermyadmin/engine-mysql'
import { sprintf } from '@bettermyadmin/i18n'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import type { AppEnv } from '../app.ts'
import { configLogin } from '../auth/config.ts'
import { AuthMessages, LoginFailure } from '../auth/failure.ts'
import { loginCredentials } from '../auth/session-login.ts'
import { signonEntry } from '../auth/signon.ts'
import { getServer } from '../config.ts'
import type { AppConfig } from '../config.ts'
import { UnsupportedError } from '../engines/http.ts'
import { AuthExpiredError, AuthRequiredError, NotFoundError } from '../http/errors.ts'
import { pathHygiene } from '../http/path-hygiene.ts'
import { withMeta } from '../metadata/service.ts'
import { syncLanguagePreference } from '../preferences/language-sync.ts'
import type { SecretBox } from '../session/crypto.ts'
import type { ServerLogin } from '../session/store.ts'
import { enableTracker } from '../table/tracker.ts'
import { aboutRoutes } from './about.ts'
import { browseRoutes } from './browse.ts'
import { consoleRoutes } from './console.ts'
import { databaseRoutes } from './database.ts'
import { engineRoutes } from './engine.ts'
import { exportRoutes } from './export.ts'
import { importRoutes } from './import.ts'
import { insertEditRoutes } from './insert-edit.ts'
import { metadataRoutes } from './metadata.ts'
import { nameListRoutes } from './name-lists.ts'
import { navigationRoutes } from './navigation.ts'
import { preferencesRoutes } from './preferences.ts'
import { privilegesRoutes } from './privileges.ts'
import { queryRoutes } from './query.ts'
import { serverAdminRoutes } from './server-admin.ts'
import { shellRoutes, themeRoutes } from './shell.ts'
import { sqlRoutes } from './sql.ts'
import { tableLevelRoutes } from './table-level.ts'
import { tableStructureRoutes } from './table-structure.ts'
import { serverVisualizationRoutes } from './table-visualization.ts'
import { userStoreRoutes } from './user-store.ts'

export type ServerEnv = AppEnv & {
  Variables: AppEnv['Variables'] & {
    serverIndex: number
    creds: Credentials
    /**
     * Config::$baseSettings: the configuration without user preferences. `deps.cfg` of a server
     * request is Config::$settings, the user's preferences of that server applied.
     */
    baseCfg: AppConfig
  }
}

export const serverRoutes = new Hono<ServerEnv>()

/** Resolves `:s` → configured server + the session's decrypted credentials for it. */
const resolveServer: MiddlewareHandler<ServerEnv> = async (c, next) => {
  const { cfg, credBox } = c.get('deps')
  // one spelling of an index: `01`, `1e0`, `0x1`, `+1` and ` 1` are not addresses of server 1
  const param = c.req.param('s') ?? ''
  const s = /^[1-9][0-9]{0,8}$/.test(param) ? Number(param) : Number.NaN
  if (!Number.isInteger(s) || getServer(cfg, s) === undefined)
    // i18n-new: API error (phpMyAdmin has no JSON API)
    throw new NotFoundError(c.get('tr').gettext('Invalid server index!'))
  const session = c.get('session')
  let login = session.servers[String(s)]
  // AuthenticationConfig: a config server logs in with the configured credentials
  if (login === undefined && getServer(cfg, s)?.auth_type === 'config') {
    try {
      login = await configLogin(c as unknown as Context<AppEnv>, s)
    } catch (e) {
      if (!(e instanceof LoginFailure)) throw e
      session.currentServer = s
      throw new AuthRequiredError()
    }
  }
  if (login === undefined || !login.twoFactorOk) {
    if (session.expired === true) {
      throw new AuthExpiredError(
        sprintf(c.get('tr').gettext(AuthMessages.noActivity), String(cfg.LoginCookieValidity)),
      )
    }
    // A signon server the session has no login for (the user chose another server): the client
    // is told where the browser signs on to it, so that it need not ask anything.
    const signon = login === undefined ? signonEntry(cfg.Servers, s) : null
    throw new AuthRequiredError(undefined, signon !== null ? { signon } : {})
  }
  const creds = loginCredentials(credBox, login)
  if (creds === null) throw new AuthRequiredError()
  session.currentServer = s
  c.set('serverIndex', s)
  c.set('creds', creds)
  // every server has the user's preferences (a server of the engine-neutral pages keeps them in
  // the local store or the session: it has no configuration storage)
  await applyUserPreferences(c)
  // the tracker is the MySQL pages' (configuration storage); tracking of the engine-neutral pages is
  // engines/tracking.ts
  if (!c.get('deps').engines.mysqlPages(s)) return next()
  // Authentication middleware: Tracker::enable once the server is connected
  const endTracker = await enableTracker(c)
  try {
    await next()
  } finally {
    endTracker()
  }
}

/**
 * UserPreferencesHandler::loadUserPreferences for the request: every handler below reads the
 * configuration with the user's preferences (cached per session and server).
 */
async function applyUserPreferences(c: Context<ServerEnv>): Promise<void> {
  if (c.get('baseCfg') !== undefined) return
  const deps = c.get('deps')
  c.set('baseCfg', deps.cfg)
  try {
    const effective = await withMeta(c, {}, async (m) => {
      await syncLanguagePreference(c as unknown as Context<AppEnv>, m)
      return m.effectiveConfig()
    })
    if (effective !== deps.cfg) c.set('deps', { ...deps, cfg: effective })
  } catch {
    // the preferences cannot be read (storage unreachable): the configuration alone
  }
}

export { asServerRequest, loginCredentials } from '../auth/session-login.ts'

serverRoutes.use('*', pathHygiene)
serverRoutes.use('/:s', resolveServer)
serverRoutes.use('/:s/*', resolveServer)

// the engine-neutral API first: it passes the requests of a MySQL server on
serverRoutes.route('/:s', engineRoutes)
// what a person keeps on a server of any engine: bookmarks, history, preferences, the second factor,
// the console's options and the chosen theme. Without configuration storage they are kept in the
// local store or the session (MetaRequest.storage).
serverRoutes.route('/:s', userStoreRoutes)
serverRoutes.route('/:s/preferences', preferencesRoutes)
serverRoutes.route('/:s/console', consoleRoutes)
serverRoutes.route('/:s', themeRoutes)
/**
 * Everything below is the phpMyAdmin-ported MySQL page services. A server of another engine has
 * none of them: the request's shape does not match the server's engine (404).
 */
const mysqlPagesOnly: MiddlewareHandler<ServerEnv> = (c, next) => {
  if (c.get('deps').engines.mysqlPages(c.get('serverIndex'))) return next()
  // i18n-new: API error of the engine-neutral API (phpMyAdmin has one engine)
  throw new UnsupportedError(c.get('tr').gettext("This is not available for this server's database engine."))
}
serverRoutes.use('/:s', mysqlPagesOnly)
serverRoutes.use('/:s/*', mysqlPagesOnly)

serverRoutes.route('/:s/query', queryRoutes)
serverRoutes.route('/:s/browse', browseRoutes)
serverRoutes.route('/:s/navigation', navigationRoutes)
serverRoutes.route('/:s/sql', sqlRoutes)
serverRoutes.route('/:s/export', exportRoutes)
serverRoutes.route('/:s/import', importRoutes)
serverRoutes.route('/:s/visualization', serverVisualizationRoutes)
serverRoutes.route('/:s/about', aboutRoutes)
serverRoutes.route('/:s', metadataRoutes)
serverRoutes.route('/:s', shellRoutes)
serverRoutes.route('/:s/databases', tableStructureRoutes)
serverRoutes.route('/:s/databases', tableLevelRoutes)
serverRoutes.route('/:s/databases', databaseRoutes)
serverRoutes.route('/:s/databases', insertEditRoutes)
serverRoutes.route('/:s', serverAdminRoutes)
serverRoutes.route('/:s', privilegesRoutes)
serverRoutes.route('/:s', nameListRoutes)
