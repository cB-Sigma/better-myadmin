import { isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { MiddlewareHandler } from 'hono'
import { getCookie } from 'hono/cookie'
import { serialize } from 'hono/utils/cookie'
import type { AppDeps, AppEnv } from '../app.ts'
import type { AppConfig, ServerConfig } from '../config.ts'
import { isHttpsRequest } from '../http/headers.ts'
import { requestClientIp } from './login.ts'
import { pageHelper, signonPagePath } from './signon-context.ts'
import type { SignonHelper } from './signon-provisioning.ts'
import {
  SIGNON_RETURN_PARAM,
  type SignonSessionData,
  decodeSignonSession,
  encodeSignonSession,
  signonCookieOptions,
} from './signon.ts'

/**
 * `SignonPage` (BetterMyAdmin only, parity exception X54): the login application of a signon
 * server, served by BetterMyAdmin itself at the path of `SignonURL`.
 *
 * phpMyAdmin's signon login page (examples/signon.php, or a site's own script) is a PHP page that
 * the same web server runs next to phpMyAdmin: it writes the credentials into the `SignonSession`
 * and redirects to phpMyAdmin. BetterMyAdmin is one Node.js process with no PHP to run such a
 * page, so `SignonPage` names a JavaScript module that plays its part, on BetterMyAdmin's port:
 *
 *   export default async function (request: Request, ctx: SignonPageContext): Promise<Response>
 *
 * It is called for every request to SignonURL's path (and below it), before BetterMyAdmin's own
 * login checks, with the helpers to read and write the `SignonSession` cookie that
 * auth/signon.ts reads (`apps/server/examples/signon-page.mjs`).
 */
export interface SignonPageContext {
  /** the server whose SignonURL this is: its index and configuration */
  server: { index: number; config: ServerConfig }
  /** the client address, after TrustedProxies ('' when unknown) */
  clientIp: string
  /** the current SignonSession (null when there is none or it does not decrypt) */
  session: SignonSessionData | null
  /** a Set-Cookie value that stores this SignonSession (null clears it), with SignonCookieParams */
  sessionCookie: (data: SignonSessionData | null) => string
  /** the page the user asked for before being sent here (a path on this host), else '/' */
  returnTo: string
  /**
   * the sign-on pipeline (identity source → login policy → the engine's login provisioning →
   * SignonSession), so a module holds configuration and no statements: auth/signon-provisioning.ts
   */
  signon: SignonHelper
}

/** The page a signon redirect interrupted (set by the page gate, cleared by the next redirect). */
export const RETURN_COOKIE = 'bma_signon_return'

/**
 * The attributes of RETURN_COOKIE, the same when it is set and when it is removed, so a browser
 * that matches a removal on them drops the cookie (pma: Config::getCookieOptions, #18660, #20647).
 */
export function returnCookieOptions(req: { url: string; header(name: string): string | undefined }) {
  return {
    path: '/',
    httpOnly: true,
    secure: isHttpsRequest(req.header('x-forwarded-proto'), req.url),
    sameSite: 'Lax' as const,
  }
}

/** A same-host path that is not the signon page itself, else '/'. */
export function safeReturn(value: string | undefined, base: string): string {
  if (value === undefined || !value.startsWith('/') || value.startsWith('//') || value.includes('\\'))
    return '/'
  // a control character (a tab or a line break is dropped by a browser's URL parser, so "/\t/host"
  // would be read as "//host") is never part of a path the application redirected from
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  if (/[\u0000-\u001f\u007f]/.test(value)) return '/'
  const path = value.split(/[?#]/)[0] ?? ''
  return path === base || path.startsWith(`${base}/`) ? '/' : value
}

type PageHandler = (request: Request, ctx: SignonPageContext) => Response | Promise<Response>

/**
 * What `agentCredentials` answers: the database user and password the request authenticates as.
 * `person`: what the sign-on vouched for beside the name (the e-mail address, the groups), for a
 * server of an engine without accounts, whose own rules go by them; the password is not read there.
 */
export interface AgentCredentials {
  user: string
  password: string
  person?: { email?: string; groups?: readonly string[] }
}

/**
 * The agent API's credentials for a request to a signon server (optional export `agentCredentials`
 * of the SignonPage module): who the request authenticates as (e.g. from a single sign-on proxy's
 * header), or null when it carries none.
 */
export type AgentCredentialsHook = (
  request: Request,
  ctx: { server: { index: number; config: ServerConfig }; clientIp: string; signon: SignonHelper },
) => AgentCredentials | null | Promise<AgentCredentials | null>

interface SignonModule {
  default?: unknown
  signonPage?: unknown
  agentCredentials?: unknown
}

const modules = new Map<string, Promise<SignonModule>>()

function loadModule(file: string): Promise<SignonModule> {
  let m = modules.get(file)
  if (m === undefined) {
    m = import(pathToFileURL(file).href) as Promise<SignonModule>
    // a failed import is retried on the next request (the file may be fixed meanwhile)
    m.catch(() => modules.delete(file))
    modules.set(file, m)
  }
  return m
}

/** The SignonPage file of a server, resolved against the working directory. */
export function signonPageFile(srv: ServerConfig): string {
  return isAbsolute(srv.SignonPage) ? srv.SignonPage : resolve(process.cwd(), srv.SignonPage)
}

async function loadHandler(file: string): Promise<PageHandler> {
  const mod = await loadModule(file)
  const fn = mod.signonPage ?? mod.default
  if (typeof fn !== 'function') throw new Error(`SignonPage ${file} exports no function`)
  return fn as PageHandler
}

/** The SignonPage module's `agentCredentials` export, or null when it has none. */
export async function loadAgentCredentials(file: string): Promise<AgentCredentialsHook | null> {
  const fn = (await loadModule(file)).agentCredentials
  return typeof fn === 'function' ? (fn as AgentCredentialsHook) : null
}

export { signonPagePath }

/**
 * The server whose SignonPage serves this request path, if any. Several servers may share one
 * page: `?server=N` then says which one the request is about, the first of them otherwise.
 */
function pageServer(
  cfg: AppConfig,
  path: string,
  wanted?: string,
): { index: number; srv: ServerConfig; base: string } | null {
  let first: { index: number; srv: ServerConfig; base: string } | null = null
  for (const [key, srv] of Object.entries(cfg.Servers)) {
    if (srv.auth_type !== 'signon' || srv.SignonPage === '') continue
    const base = signonPagePath(srv.SignonURL)
    if (base === null || !(path === base || path.startsWith(`${base}/`))) continue
    const hit = { index: Number(key), srv, base }
    if (wanted === key && first !== null && first.base === base) return hit
    first ??= hit
  }
  return first
}

/** Serves the SignonPage modules (mounted before the page gate, so SignonURL is not redirected to itself). */
export function signonPages(deps: AppDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const { cfg } = deps
    const hit = pageServer(cfg, c.req.path, c.req.query('server'))
    if (hit === null) return next()
    const file = signonPageFile(hit.srv)
    const handler = await loadHandler(file)
    const cookie = getCookie(c, hit.srv.SignonSession)
    // The page to come back to: the one the request names (`?return=`, what a client sends that
    // was told to sign on to another server), else the one the page gate interrupted. Either is
    // a path on this host and nothing else.
    const named = c.req.query(SIGNON_RETURN_PARAM)
    const asked = named !== undefined ? safeReturn(named, hit.base) : '/'
    const returnTo = asked !== '/' ? asked : safeReturn(getCookie(c, RETURN_COOKIE), hit.base)
    const ctx: SignonPageContext = {
      server: { index: hit.index, config: hit.srv },
      clientIp: requestClientIp(c, cfg.TrustedProxies) || '',
      session: cookie === undefined ? null : decodeSignonSession(cfg.blowfish_secret, cookie),
      sessionCookie: (data) => {
        const opts = signonCookieOptions(hit.srv)
        return data === null
          ? serialize(hit.srv.SignonSession, '', { ...opts, maxAge: 0 })
          : serialize(hit.srv.SignonSession, encodeSignonSession(cfg.blowfish_secret, data), opts)
      },
      returnTo,
      signon: pageHelper(cfg, c, hit.index, hit.base, returnTo),
    }
    const res = await handler(c.req.raw, ctx)
    if (!(res instanceof Response)) throw new Error(`SignonPage ${file} did not return a Response`)
    const sentOn = res.status >= 300 && res.status < 400
    try {
      // the page sent the user on: the interrupted page is used up
      if (sentOn && getCookie(c, RETURN_COOKIE) !== undefined) {
        res.headers.append(
          'Set-Cookie',
          serialize(RETURN_COOKIE, '', { ...returnCookieOptions(c.req), maxAge: 0 }),
        )
      } else if (!sentOn && asked !== '/') {
        // the page answered with a form or went to an identity provider first: the address the
        // request named is kept for the request that completes the sign-on
        res.headers.append(
          'Set-Cookie',
          serialize(RETURN_COOKIE, asked, { ...returnCookieOptions(c.req), maxAge: 600 }),
        )
      }
    } catch {
      // immutable headers: the cookie expires on its own
    }
    c.res = res
  }
}
