import { existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Credentials } from '@bettermyadmin/engine-mysql'
import { sprintf } from '@bettermyadmin/i18n'
import type { Context } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import type { AppEnv } from '../app.ts'
import { type ServerConfig, getServer } from '../config.ts'
import { SecretBox, safeEqual } from '../session/crypto.ts'
import { logUser } from './auth-log.ts'
import { AuthMessages, LoginFailure } from './failure.ts'
import { checkRules, connectLogin, requestClientIp } from './login.ts'
import { loginCredentials, storeLogin } from './session-login.ts'

/**
 * `auth_type = 'signon'`: another application logs the user in and hands the credentials over.
 *
 * phpMyAdmin reads them from the other application's PHP session named `SignonSession`. Node
 * cannot open a PHP session, so the hand-off is a cookie of that name holding the same keys,
 * encrypted with a key derived from `blowfish_secret` (parity exception X43). The other
 * application writes it with {@link encodeSignonSession} (`apps/server/examples/signon.ts`);
 * login errors are written back into it under `PMA_single_signon_error_message`.
 *
 * `SignonScript` names a JavaScript/TypeScript module instead of a PHP file: it exports
 * `getLoginCredentials(user)` returning `[user, password]` (or a promise of it), called with the
 * configured `user` like phpMyAdmin's `get_login_credentials()` (`apps/server/examples/signon-script.ts`).
 *
 * pma: src/Plugins/Auth/AuthenticationSignon.php, examples/signon.php, examples/signon-script.php
 */

/** The keys phpMyAdmin reads from the signon session ($_SESSION['PMA_single_signon_*']). */
export interface SignonSessionData {
  PMA_single_signon_user?: string
  PMA_single_signon_password?: string
  PMA_single_signon_host?: string
  PMA_single_signon_port?: string | number
  /** server settings merged over Servers[i] for the login */
  PMA_single_signon_cfgupdate?: Record<string, unknown>
  /** written by BetterMyAdmin when the login failed, cleared when the session is read */
  PMA_single_signon_error_message?: string
  /**
   * BetterMyAdmin only, written by the sign-on pipeline when an access gate limited the sign-on:
   * when it ends, in seconds since the epoch. Absent otherwise (the cookie is then as phpMyAdmin's).
   */
  BMA_signon_expires?: number
  /**
   * BetterMyAdmin only, written by the sign-on pipeline when the page asks several identity
   * sources: the id of the one that identified the user, so that log out leads to that source's
   * page. Absent with a single source (the cookie is then as phpMyAdmin's).
   */
  BMA_signon_source?: string
  /**
   * BetterMyAdmin only: what the identity source vouched for about the person beside the login
   * name, their e-mail address and their groups or roles. Written by the sign-on pipeline for a
   * server of an engine without accounts (SQLite), whose `allow` blocks are matched against them;
   * another application may write them too. Absent otherwise.
   */
  BMA_signon_email?: string
  BMA_signon_groups?: string[]
}

/** The person a signon session vouches for beside the login name; undefined when it says nothing. */
export function signonPerson(data: SignonSessionData): Credentials['person'] {
  const email =
    typeof data.BMA_signon_email === 'string' && data.BMA_signon_email !== ''
      ? data.BMA_signon_email
      : undefined
  const groups = Array.isArray(data.BMA_signon_groups)
    ? data.BMA_signon_groups.filter((g): g is string => typeof g === 'string' && g !== '')
    : undefined
  if (email === undefined && groups === undefined) return undefined
  return { ...(email !== undefined ? { email } : {}), ...(groups !== undefined ? { groups } : {}) }
}

/** Whether a signon session carries a limit that has passed. */
export function signonExpired(data: SignonSessionData, nowMs: number = Date.now()): boolean {
  return typeof data.BMA_signon_expires === 'number' && data.BMA_signon_expires * 1000 <= nowMs
}

const box = (secret: string) => new SecretBox(secret, 'signon')

/** The `SignonSession` cookie value for these credentials (`secret`: BetterMyAdmin's blowfish_secret). */
export function encodeSignonSession(secret: string, data: SignonSessionData): string {
  return box(secret).encrypt(JSON.stringify(data))
}

/** The signon session of a cookie value; null when it was not written with this secret. */
export function decodeSignonSession(secret: string, value: string): SignonSessionData | null {
  const plain = box(secret).decrypt(value)
  if (plain === null) return null
  try {
    const data = JSON.parse(plain) as unknown
    return data !== null && typeof data === 'object' ? (data as SignonSessionData) : null
  } catch {
    return null
  }
}

/**
 * AuthenticationSignon::setCookieParams: SignonCookieParams with phpMyAdmin's defaults; a
 * samesite other than Lax / Strict is dropped.
 */
export function signonCookieOptions(server: ServerConfig) {
  const { samesite } = server.SignonCookieParams
  return {
    path: server.SignonCookieParams.path === '' ? '/' : server.SignonCookieParams.path,
    ...(server.SignonCookieParams.domain !== '' ? { domain: server.SignonCookieParams.domain } : {}),
    secure: server.SignonCookieParams.secure,
    httpOnly: server.SignonCookieParams.httponly,
    ...(server.SignonCookieParams.lifetime > 0 ? { maxAge: server.SignonCookieParams.lifetime } : {}),
    ...(samesite === 'Lax' || samesite === 'Strict' ? { sameSite: samesite } : {}),
  }
}

type ScriptFn = (user: string, ctx: unknown) => unknown
type ScriptModule = {
  getLoginCredentials?: ScriptFn
  default?: ScriptFn | { getLoginCredentials?: ScriptFn }
}

/**
 * SignonScript: `get_login_credentials($cfg['Server']['user'])` of the configured module. The
 * module also gets `{ request, signon }` as a second argument (BetterMyAdmin only): the request,
 * and the sign-on pipeline of auth/signon-provisioning.ts.
 */
async function scriptCredentials(
  script: string,
  user: string,
  ctx: () => Promise<unknown>,
): Promise<[string, string]> {
  const file = isAbsolute(script) ? script : resolve(process.cwd(), script)
  if (!existsSync(file)) throw new SignonError('missing-script')
  const mod = (await import(pathToFileURL(file).href)) as ScriptModule
  const fn =
    mod.getLoginCredentials ??
    (typeof mod.default === 'function' ? mod.default : mod.default?.getLoginCredentials)
  if (typeof fn !== 'function') throw new SignonError('missing-script')
  // a module that takes only the user never asks for the context
  const r = (await (fn.length > 1 ? fn(user, await ctx()) : fn(user, undefined))) as unknown
  const [u, p] = Array.isArray(r) ? r : []
  return [u === undefined || u === null ? '' : String(u), p === undefined || p === null ? '' : String(p)]
}

class SignonError extends Error {
  constructor(readonly kind: 'missing-script') {
    super(kind)
  }
}

export type SignonAuthResult = 'ok' | { redirect: string } | { error: string }

/**
 * The page request of a signon server: readCredentials (script or session), then the login, or
 * showLoginForm (the redirect to SignonURL, "You must set SignonURL!" without one). A failed login
 * writes AuthenticationPlugin::getErrorMessage into the signon session (showFailure).
 */
export async function signonPageAuth(c: Context<AppEnv>, server: number): Promise<SignonAuthResult> {
  const { cfg, engines, credBox } = c.get('deps')
  const srv = getServer(cfg, server)
  if (srv === undefined) return { error: 'You must set SignonURL!' }
  const tr = c.get('tr')
  const loginForm = (): SignonAuthResult =>
    srv.SignonURL === ''
      ? { error: 'You must set SignonURL!' }
      : { redirect: signonRedirect(cfg.Servers, server, srv) }

  const creds: Credentials = { user: '', password: '' }
  const cookieValue = srv.SignonScript === '' ? getCookie(c, srv.SignonSession) : undefined
  let data: SignonSessionData | null = null
  if (srv.SignonScript !== '') {
    try {
      ;[creds.user, creds.password] = await scriptCredentials(srv.SignonScript, srv.user, async () => {
        // loaded on demand: the pipeline builds on this module
        const { scriptContext } = await import('./signon-context.ts')
        return scriptContext(c, server)
      })
    } catch (e) {
      if (!(e instanceof SignonError)) throw e
      return {
        error: sprintf(
          tr.gettext('Can not find signon authentication script: %s'),
          "$cfg['Servers'][$i]['SignonScript']",
        ),
      }
    }
  } else if (cookieValue !== undefined) {
    data = decodeSignonSession(cfg.blowfish_secret, cookieValue) ?? {}
    if (signonExpired(data)) {
      // the access the sign-on was limited to has ended: the login goes with it
      delete c.get('session').servers[String(server)]
      return loginForm()
    }
    // Clear error message
    if (data.PMA_single_signon_error_message !== undefined) {
      delete data.PMA_single_signon_error_message
      writeSignonSession(c, srv, data)
    }
    creds.user = data.PMA_single_signon_user ?? ''
    creds.password = data.PMA_single_signon_password ?? ''
    if (data.PMA_single_signon_host !== undefined) creds.host = data.PMA_single_signon_host
    if (data.PMA_single_signon_port !== undefined && String(data.PMA_single_signon_port) !== '')
      creds.port = Number(data.PMA_single_signon_port)
    if (data.PMA_single_signon_cfgupdate !== undefined) creds.overrides = data.PMA_single_signon_cfgupdate
    const person = signonPerson(data)
    if (person !== undefined) creds.person = person
  }
  if (creds.user === '') return loginForm()

  const session = c.get('session')
  const current = session.servers[String(server)]
  if (current !== undefined) {
    const kept = loginCredentials(credBox, current)
    if (
      kept !== null &&
      kept.user === creds.user &&
      safeEqual(kept.password, creds.password) &&
      kept.host === creds.host &&
      kept.port === creds.port &&
      // other groups are another person as far as the rules go: the login is made again
      JSON.stringify(kept.person ?? null) === JSON.stringify(creds.person ?? null)
    )
      return 'ok'
  }
  const ip = requestClientIp(c, cfg.TrustedProxies)
  try {
    checkRules(
      srv,
      creds.user,
      creds.password,
      ip,
      tr,
      engines.rootAccounts(server),
      engines.authentication(server),
    )
    await connectLogin(engines, server, creds, tr)
    await storeLogin(c, server, creds, { secure: false })
    return 'ok'
  } catch (e) {
    if (!(e instanceof LoginFailure)) throw e
    logUser(cfg, creds.user, e.failureType, ip)
    delete session.servers[String(server)]
    if (data !== null) {
      // getErrorMessage: after a failed connect there is no connection error text
      const message = e.failureType === 'server-denied' ? tr.gettext(AuthMessages.serverDenied) : e.message
      writeSignonSession(c, srv, { ...data, PMA_single_signon_error_message: message })
    }
    return loginForm()
  }
}

/**
 * SignonURL as the browser is sent to it. When several signon servers share one SignonPage, the
 * page is told which server the user asked for (`?server=N`); a SignonURL of one server is as configured.
 */
export function signonRedirect(
  servers: Record<string, ServerConfig>,
  server: number,
  srv: ServerConfig,
): string {
  if (srv.SignonPage === '') return srv.SignonURL
  const shared = Object.values(servers).filter(
    (o) => o.auth_type === 'signon' && o.SignonPage !== '' && o.SignonURL === srv.SignonURL,
  )
  if (shared.length < 2 || /[?&]server=/.test(srv.SignonURL)) return srv.SignonURL
  const [url, hash = ''] = srv.SignonURL.split('#') as [string, string?]
  return `${url}${url.includes('?') ? '&' : '?'}server=${server}${hash === '' ? '' : `#${hash}`}`
}

/**
 * Where a client that is told "not signed on to this server" sends the browser: the sign-on URL
 * of the server. A SignonPage of this application is always told the server (`?server=N`) and
 * takes the page to come back to in the query parameter `returnParam`; another application's
 * login page gets its URL as configured and no return address (`returnParam` null). Null for a
 * server that is not a signon server or has no SignonURL.
 */
export function signonEntry(
  servers: Record<string, ServerConfig>,
  server: number,
): { url: string; returnParam: string | null } | null {
  const srv = servers[String(server)]
  if (srv === undefined || srv.auth_type !== 'signon' || srv.SignonURL === '') return null
  const own = srv.SignonPage !== '' && srv.SignonURL.startsWith('/') && !srv.SignonURL.startsWith('//')
  if (!own) return { url: signonRedirect(servers, server, srv), returnParam: null }
  if (/[?&]server=/.test(srv.SignonURL)) return { url: srv.SignonURL, returnParam: SIGNON_RETURN_PARAM }
  const [url, hash = ''] = srv.SignonURL.split('#') as [string, string?]
  return {
    url: `${url}${url.includes('?') ? '&' : '?'}server=${server}${hash === '' ? '' : `#${hash}`}`,
    returnParam: SIGNON_RETURN_PARAM,
  }
}

/** The query parameter a SignonPage reads the page to return to from (a path on this host). */
export const SIGNON_RETURN_PARAM = 'return'

function writeSignonSession(c: Context<AppEnv>, srv: ServerConfig, data: SignonSessionData): void {
  setCookie(
    c,
    srv.SignonSession,
    encodeSignonSession(c.get('deps').cfg.blowfish_secret, data),
    signonCookieOptions(srv),
  )
}
