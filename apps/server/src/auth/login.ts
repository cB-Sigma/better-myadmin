import { randomUUID } from 'node:crypto'
import { type Credentials, versionInt } from '@bettermyadmin/engine-mysql'
import { type Gettext, sprintf } from '@bettermyadmin/i18n'
import type { Context } from 'hono'
import type { ServerConfig } from '../config.ts'
import type { ServerEngines } from '../engines/registry.ts'
import { BmaError, isMysqlError } from '../http/errors.ts'
import { AuthMessages, LoginFailure, connectionErrorMessage } from './failure.ts'
import { getClientIp, isForbiddenByRules } from './ip-allow-deny.ts'

/**
 * The steps every auth type shares once it has read credentials: the configured rules, then the
 * connection to the server.
 * pma: src/Plugins/AuthenticationPlugin.php::authenticate, ::checkRules,
 *      src/Http/Middleware/Authentication.php (connect → showFailure(deniedByDatabaseServer))
 */

/** pma: AuthenticationPlugin::checkRules (AllowDeny, AllowRoot, AllowNoPassword) */
export function checkRules(
  server: ServerConfig,
  user: string,
  password: string,
  remoteIp: string | false,
  tr: Gettext,
  /** The administrator names `AllowRoot = false` refuses: the engine's (MySQL: root). */
  rootNames: readonly string[] = ['root'],
  /**
   * The engine's `authentication`. With `'none'` the password is never read, so `AllowNoPassword`
   * has nothing to refuse; AllowDeny (the name and the address) still applies.
   */
  authentication: 'credentials' | 'none' = 'credentials',
): void {
  if (server.AllowDeny.order !== '') {
    const forbidden = isForbiddenByRules(server.AllowDeny.order, {
      remoteIp,
      username: user,
      rules: server.AllowDeny.rules,
      serverAddr: process.env.SERVER_ADDR ?? '',
    })
    if (forbidden) throw new LoginFailure('allow-denied', tr.gettext(AuthMessages.allowDenied))
  }
  if (!server.AllowRoot && rootNames.includes(user))
    throw new LoginFailure('root-denied', tr.gettext(AuthMessages.rootDenied))
  if (authentication === 'credentials' && !server.AllowNoPassword && password === '')
    throw new LoginFailure('empty-denied', tr.gettext(AuthMessages.emptyDenied))
}

/** DatabaseInterface::connect for the login: the connection error becomes a server-denied failure. */
export async function connectLogin(
  engines: ServerEngines,
  serverIndex: number,
  creds: Credentials,
  tr: Gettext,
): Promise<void> {
  const server = engines.configured(serverIndex)
  if (!engines.mysqlPages(serverIndex)) return connectNeutralLogin(engines, serverIndex, creds, tr)
  let version: string
  try {
    version = (await engines.of(serverIndex).connector.probe(engines.server(serverIndex), creds)).version
  } catch (e) {
    const errno = isMysqlError(e) ? e.errno : connectionErrno(e)
    throw new LoginFailure(
      'server-denied',
      connectionErrorMessage(e, server.hide_connection_errors, tr),
      errno,
    )
  }
  // DatabaseServerVersionChecking: MysqlMinVersion
  const { MysqlMinVersion } = engines.config
  if (versionInt(version) < MysqlMinVersion.internal)
    throw new BmaError(
      'UNSUPPORTED_SERVER',
      sprintf(tr.gettext('You should upgrade to %s %s or later.'), 'MySQL', MysqlMinVersion.human),
      500,
    )
}

/**
 * The login of a server of an engine-neutral engine: the engine's probe checks the credentials and
 * its own minimum version, and its error is shown in the engine's words. `AllowRoot = false` also
 * refuses an account the engine calls an administrator whatever its name (a PostgreSQL superuser).
 */
async function connectNeutralLogin(
  engines: ServerEngines,
  serverIndex: number,
  creds: Credentials,
  tr: Gettext,
): Promise<void> {
  const server = engines.configured(serverIndex)
  const connector = engines.connector(serverIndex)
  const target = engines.server(serverIndex, creds)
  const login = { user: creds.user, password: creds.password }
  const denied = (e: unknown): LoginFailure => {
    const ee = connector.normaliseError(e)
    const network = connectionErrno(e) !== undefined || ee?.kind === 'connection' || ee?.kind === 'timeout'
    let message: string
    if (ee === null) message = network ? ((e as Error).message ?? '') : ''
    else if (ee.kind === 'auth' && server.hide_connection_errors) message = ''
    else message = ee.code !== null && ee.code !== '' ? `${ee.code}: ${ee.message}` : ee.message
    if (message === '') message = tr.gettext(AuthMessages.serverDenied)
    // the parts of the server's answer on their own, unless the configuration hides it
    const hidden = ee === null || (ee.kind === 'auth' && server.hide_connection_errors)
    const parts = hidden
      ? {}
      : {
          engine: ee.engine,
          kind: ee.kind,
          serverMessage: ee.message,
          ...(ee.sqlState !== null ? { sqlstate: ee.sqlState } : {}),
          ...(ee.detail !== null ? { detail: ee.detail } : {}),
          ...(ee.hint !== null ? { hint: ee.hint } : {}),
        }
    return new LoginFailure('server-denied', message, undefined, network ? 'unreachable' : 'rejected', parts)
  }
  try {
    await connector.probe(target, login)
  } catch (e) {
    throw denied(e)
  }
  if (server.AllowRoot) return
  // a connection of its own, gone with the check: the login has no session yet
  const key = `login-check:${randomUUID()}`
  let privileged: boolean
  try {
    const session = await connector.open({
      loginKey: key,
      server: target,
      creds: login,
      scope: { level: 'server' },
      log: { record: () => {} },
    })
    try {
      privileged = (await session.account?.())?.privileged ?? false
    } finally {
      session.release()
    }
  } catch (e) {
    throw denied(e)
  } finally {
    await connector.dropLogin(key).catch(() => {})
  }
  if (privileged) throw new LoginFailure('root-denied', tr.gettext(AuthMessages.rootDenied))
}

/** The mysqli error number of a network failure (2003 refused/unreachable, 2002 host/socket). */
function connectionErrno(e: unknown): number | undefined {
  const code = (e as { code?: string }).code
  if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'EHOSTUNREACH') return 2003
  if (code === 'ENOTFOUND' || code === 'ENOENT' || code === 'EAI_AGAIN') return 2002
  return undefined
}

/** Core::getIp: Node's socket address, a forwarded header only from TrustedProxies. */
export function requestClientIp(
  // biome-ignore lint/suspicious/noExplicitAny: any route context
  c: Context<any, any, any>,
  trustedProxies: Record<string, string>,
): string | false {
  const remote = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming
    ?.socket?.remoteAddress
  return getClientIp(remote?.replace(/^::ffff:/, ''), trustedProxies, (n) => c.req.header(n))
}
