import type { Executed } from '@bettermyadmin/contracts'
import type { EngineError } from '@bettermyadmin/engine-api'
import type {
  Connector,
  ServerConfig as EngineServerConfig,
  OpenRequest,
  ServerIdentity,
  Session,
  SessionTarget,
} from '@bettermyadmin/engine-api/server'
import { backquote } from '@bettermyadmin/sql-gen'
import { normaliseMysqlError } from '../errors.ts'
import { serverIdentity } from '../version.ts'
import type { Conn } from './connection.ts'
import type { Credentials, PoolManager } from './pool-manager.ts'
import { ExecutedLog, MysqlSession, connOf, mysqlErrorOf } from './session.ts'

/** What separates the session id and the server index in a login key; neither contains it. */
const SEP = '\u0000'

/** The key of a login's pools: the session id (or an agent pool id) and the server index. */
export function loginKey(sessionId: string, serverIndex: number): string {
  return `${sessionId}${SEP}${serverIndex}`
}

function parseLoginKey(key: string): { sessionId: string; serverIndex: number | undefined } {
  const at = key.lastIndexOf(SEP)
  if (at < 0) return { sessionId: key, serverIndex: undefined }
  return { sessionId: key.slice(0, at), serverIndex: Number(key.slice(at + 1)) }
}

/**
 * What the MySQL connection layer reads from an open request beyond the neutral part: the login's
 * credentials with their per-login overrides, and the connection collation.
 */
export interface MysqlOpenRequest extends OpenRequest {
  creds: Credentials
  /** DefaultConnectionCollation for this request; undefined: the login's, then the configured one. */
  collation?: string
}

/**
 * The MySQL engine's connector over the application's pools
 * (docs/architecture/18-multi-engine.md#connector-and-sessions): `open` is `PoolManager.acquire`,
 * with `USE` for a namespace scope; `cancel` is `KILL QUERY` from another connection.
 */
export class MysqlConnector implements Connector {
  readonly #pools: PoolManager

  constructor(pools: PoolManager) {
    this.#pools = pools
  }

  /** Rejects with the driver's own error: the login page reads its `errno` and network code. */
  async probe(server: EngineServerConfig, creds: Credentials): Promise<ServerIdentity> {
    const { version, versionComment } = await this.#pools.probe(server.index, creds)
    return serverIdentity(version, versionComment)
  }

  async open(req: MysqlOpenRequest): Promise<Session> {
    const { sessionId } = parseLoginKey(req.loginKey)
    const log = req.log instanceof ExecutedLog ? req.log.entries : []
    const conn = await this.#pools.acquire(
      sessionId,
      req.server.index,
      req.creds,
      log,
      req.collation,
      req.locale,
    )
    if (req.scope.level === 'namespace') {
      const db = req.scope.path[0]?.name
      if (db !== undefined) {
        // mysqli::select_db; the server's own error (unknown database, access denied) is the failure
        await conn.query(`USE ${backquote(db)}`, 'connect.use', false).catch((e: unknown) => {
          conn.release()
          throw e
        })
        // The server has no statement that takes the selection back, and the MySQL pages never
        // leave one on a pooled connection (their `USE` closes it): a later request without a
        // database must not find this one current, so the connection is not reused either.
        conn.dirty = true
      }
    }
    return new MysqlSession(conn, req.scope, req.server)
  }

  /**
   * MySQL has no session that outlives a request (the pool closes a connection whose state
   * changed), so a dedicated session is a pooled one that is discarded when released.
   */
  async openDedicated(req: MysqlOpenRequest): Promise<Session> {
    const session = await this.open(req)
    connOf(session).dirty = true
    return session
  }

  async cancel(req: MysqlOpenRequest, target: SessionTarget): Promise<void> {
    const { sessionId } = parseLoginKey(req.loginKey)
    await this.#pools.killQuery(sessionId, req.server.index, Number(target.threadId), req.creds)
  }

  async dropLogin(key: string): Promise<void> {
    const { sessionId, serverIndex } = parseLoginKey(key)
    await this.#pools.dropSession(sessionId, serverIndex)
  }

  async closeAll(): Promise<void> {
    await this.#pools.closeAll()
  }

  normaliseError(e: unknown): EngineError | null {
    return this.#pools.host.isMysqlError(e) ? mysqlErrorOf(e) : normaliseMysqlError(e)
  }
}

/**
 * The MySQL connection of a request, through the server's engine: what `pools.acquire` was to the
 * MySQL page services. `engine` is the engine of the server (`engines.of(serverIndex)`).
 */
export async function openConn(
  engine: { connector: Connector },
  server: EngineServerConfig,
  sessionId: string,
  creds: Credentials,
  log: Executed[],
  collation?: string,
  /** The request language's MySQL locale (Language::getMySQLLocale), '' sends nothing. */
  mysqlLocale?: string,
): Promise<Conn> {
  const req: MysqlOpenRequest = {
    loginKey: loginKey(sessionId, server.index),
    server,
    creds,
    scope: { level: 'server' },
    log: new ExecutedLog(log),
    ...(collation !== undefined ? { collation } : {}),
    ...(mysqlLocale !== undefined ? { locale: mysqlLocale } : {}),
  }
  return connOf(await engine.connector.open(req))
}
