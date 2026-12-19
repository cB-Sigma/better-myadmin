import type { Context } from 'hono'
import { type AppConfig, getServer } from '../config.ts'
import { requestClientIp } from './login.ts'
import {
  type SignonHelper,
  SignonState,
  createSignonHelper,
  mssqlProvisioning,
  mysqlProvisioning,
  postgresqlProvisioning,
  signonServers,
} from './signon-provisioning.ts'

/**
 * The sign-on pipeline of a request (auth/signon-provisioning.ts), as the three places that hand
 * it to a site's module build it: the SignonPage, the agent-credentials hook and a SignonScript.
 */

// biome-ignore lint/suspicious/noExplicitAny: any route context
type AnyContext = Context<any, any, any>

const ENGINES = {
  mysql: mysqlProvisioning(),
  postgresql: postgresqlProvisioning(),
  mssql: mssqlProvisioning(),
}
/** One per process: which logins it already made for agent requests. */
const STATE = new SignonState()

/** The path a SignonURL names when it is on this host ('/signon/' → '/signon'), else null. */
export function signonPagePath(url: string): string | null {
  if (!url.startsWith('/') || url.startsWith('//')) return null
  const path = url.split(/[?#]/)[0] ?? ''
  return path.length > 1 ? path.replace(/\/+$/, '') : null
}

/** The address of the socket: the reverse proxy when there is one ('' when unknown). */
export function requestPeerIp(c: AnyContext): string {
  const remote = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming
    ?.socket?.remoteAddress
  return remote?.replace(/^::ffff:/, '') ?? ''
}

/** For a SignonPage: every signon server that shares the page's path. */
export function pageHelper(
  cfg: AppConfig,
  c: AnyContext,
  server: number,
  base: string,
  returnTo: string,
): SignonHelper {
  return createSignonHelper(
    { cfg, engines: ENGINES },
    signonServers(cfg, base, signonPagePath, ENGINES, accountless(c)),
    {
      clientIp: requestClientIp(c, cfg.TrustedProxies) || '',
      peerIp: requestPeerIp(c),
      defaultServer: server,
      base,
      returnTo,
    },
    STATE,
  )
}

/** For a request about one server (the agent API, a SignonScript): its page's servers when it has a page. */
export function serverHelper(cfg: AppConfig, c: AnyContext, server: number): SignonHelper {
  const srv = getServer(cfg, server)
  const base = srv === undefined ? null : signonPagePath(srv.SignonURL)
  if (base !== null) return pageHelper(cfg, c, server, base, '/')
  const only =
    srv === undefined
      ? []
      : [
          {
            index: server,
            name: srv.verbose !== '' ? srv.verbose : srv.host,
            engine: srv.engine,
            canProvision: srv.engine in ENGINES,
            config: srv,
            ...(accountless(c)(server) ? { accounts: false } : {}),
          },
        ]
  return createSignonHelper(
    { cfg, engines: ENGINES },
    only,
    {
      clientIp: requestClientIp(c, cfg.TrustedProxies) || '',
      peerIp: requestPeerIp(c),
      defaultServer: server,
      base: '',
      returnTo: '/',
    },
    STATE,
  )
}

/** The second argument of a SignonScript's function. */
export function scriptContext(c: AnyContext, server: number): { request: Request; signon: SignonHelper } {
  return { request: c.req.raw, signon: serverHelper(cfg(c), c, server) }
}
const cfg = (c: AnyContext): AppConfig => (c.get('deps') as { cfg: AppConfig }).cfg

/** Whether a server's engine has no accounts of its own (the registry's descriptor says so). */
function accountless(c: AnyContext): (index: number) => boolean {
  const deps = c.get('deps') as
    | { engines?: { authentication(i: number): 'credentials' | 'none' } }
    | undefined
  const engines = deps?.engines
  return (index) => {
    try {
      return engines?.authentication(index) === 'none'
    } catch {
      return false
    }
  }
}
