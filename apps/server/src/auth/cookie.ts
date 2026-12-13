import type { Credentials } from '@bettermyadmin/engine-mysql'
import { type Gettext, englishTranslator } from '@bettermyadmin/i18n'
import type { AppConfig } from '../config.ts'
import type { ServerEngines } from '../engines/registry.ts'
import { phpRegex } from '../util/php-regex.ts'
import { AuthMessages, LoginFailure, sanitizeMySQLHost, sanitizeMySQLUser } from './failure.ts'
import { checkRules, connectLogin } from './login.ts'

export {
  AuthMessages,
  LoginFailure,
  connectionErrorMessage,
  sanitizeMySQLHost,
  sanitizeMySQLUser,
} from './failure.ts'

const english = englishTranslator()

export interface LoginInput {
  serverIndex: number
  username: string
  password: string
  arbitraryServer?: string | undefined
  remoteIp: string | false
  /** The request language (messages are translated like phpMyAdmin's). */
  tr?: Gettext | undefined
}

/**
 * Cookie auth login: readCredentials → storeCredentials → checkRules → connect.
 * pma: src/Plugins/Auth/AuthenticationCookie.php::readCredentials/storeCredentials,
 *      src/Plugins/AuthenticationPlugin.php::checkRules, src/Http/Middleware/Authentication.php
 */
export async function cookieLogin(
  cfg: AppConfig,
  engines: ServerEngines,
  input: LoginInput,
): Promise<Credentials> {
  const server = engines.configured(input.serverIndex)
  const tr = input.tr ?? english
  const user = sanitizeMySQLUser(input.username)
  if (Buffer.byteLength(input.password, 'utf8') >= 2000) {
    throw new LoginFailure('form', tr.gettext(AuthMessages.passwordTooLong))
  }

  // an engine without accounts would take any name and password: the login form of such a server
  // is checked by the accounts of its login_server, and refused without one (whatever it posts)
  if (engines.authentication(input.serverIndex) === 'none')
    return accountlessLogin(engines, input.serverIndex, user, input.password, input.remoteIp, tr)

  const creds: Credentials = { user, password: input.password }

  if (cfg.AllowArbitraryServer && input.arbitraryServer !== undefined) {
    if (cfg.ArbitraryServerRegexp !== '') {
      const parts = input.arbitraryServer.split(' ')
      const tmpHost = parts.length === 2 ? parts[0]! : input.arbitraryServer
      const re = phpRegex(cfg.ArbitraryServerRegexp)
      if (re === null || !re.test(tmpHost))
        throw new LoginFailure('form', tr.gettext(AuthMessages.arbitraryNotAllowed))
    }
    const authServer = sanitizeMySQLHost(input.arbitraryServer)
    if (authServer !== '') {
      const parts = authServer.split(' ')
      const [tmpHost, tmpPort] = parts.length === 2 ? [parts[0]!, parts[1]!] : [authServer, '']
      if (server.host !== authServer) {
        creds.host = tmpHost
        if (tmpPort !== '') creds.port = Number(tmpPort)
      }
    }
  }

  checkRules(server, user, creds.password, input.remoteIp, tr, engines.rootAccounts(input.serverIndex))
  await connectLogin(engines, input.serverIndex, creds, tr)
  return creds
}

/**
 * The login of a server without accounts (SQLite) whose `login_server` checks the password: the
 * name and password must log in to that server, and the person is that user. Nothing of the
 * password is kept for the server itself, which reads only who the person is.
 */
export async function accountlessLogin(
  engines: ServerEngines,
  serverIndex: number,
  user: string,
  password: string,
  remoteIp: string | false,
  tr: Gettext,
): Promise<Credentials> {
  const server = engines.configured(serverIndex)
  const checker = server.login_server
  if (checker === 0 || checker === serverIndex || engines.authentication(checker) === 'none')
    throw new LoginFailure('form', tr.gettext(AuthMessages.noAccounts))
  checkRules(server, user, password, remoteIp, tr, engines.rootAccounts(checker))
  // and the rules of the server whose account it is
  checkRules(engines.configured(checker), user, password, remoteIp, tr, engines.rootAccounts(checker))
  await connectLogin(engines, checker, { user, password }, tr)
  return { user, password: '' }
}
