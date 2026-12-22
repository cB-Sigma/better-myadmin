import type { ResolvedConfig, ServerConfig } from '@bettermyadmin/config'
import type { Executed } from '@bettermyadmin/contracts'
import type { MetaConn, QueryOutcome } from '@bettermyadmin/metadata'
import mysql, { type FieldPacket, type PoolConnection, type ResultSetHeader } from 'mysql2/promise'
import { type BudgetedPool, type ConnectionBudget, isIdle } from './budget.ts'
import { type MysqlHost, type SharedLink, configuredServer, isDriverError } from './host.ts'
import { type Credentials, UNLIMITED, connectionOptions, idleOptions } from './pool-manager.ts'
import { connecting } from './public-key.ts'
import { afterQuery } from './query-hook.ts'

/**
 * Connection parameters of the control link: control user/password, `controlhost` (else the
 * server host), the server's port/socket/SSL/compression (and its RSA public key settings) only
 * when the host is the same, then `controlport` and every `control_*` override.
 *
 * pma: src/Config.php::getConnectionParams (ConnectionType::ControlUser)
 */
export function controlServer(server: ServerConfig): { server: ServerConfig; creds: Credentials } {
  const host = server.controlhost !== '' ? server.controlhost : server.host
  const same = host === server.host
  const out: ServerConfig = {
    ...server,
    host: host === '' ? 'localhost' : host,
    port: same ? server.port : '',
    socket: same ? server.socket : '',
    compress: same ? server.compress : false,
    ssl: same ? server.ssl : false,
    ssl_key: same ? server.ssl_key : null,
    ssl_cert: same ? server.ssl_cert : null,
    ssl_ca: same ? server.ssl_ca : null,
    ssl_ca_path: same ? server.ssl_ca_path : null,
    ssl_ciphers: same ? server.ssl_ciphers : null,
    ssl_verify: same ? server.ssl_verify : true,
    server_public_key: same ? server.server_public_key : null,
    allow_public_key_retrieval: same ? server.allow_public_key_retrieval : true,
    hide_connection_errors: same ? server.hide_connection_errors : false,
  }
  if (server.controlport !== '') out.port = server.controlport
  if (server.control_socket !== null) out.socket = server.control_socket
  if (server.control_compress !== null) out.compress = server.control_compress
  if (server.control_ssl !== null) out.ssl = server.control_ssl
  if (server.control_ssl_key !== null) out.ssl_key = server.control_ssl_key
  if (server.control_ssl_cert !== null) out.ssl_cert = server.control_ssl_cert
  if (server.control_ssl_ca !== null) out.ssl_ca = server.control_ssl_ca
  if (server.control_ssl_ca_path !== null) out.ssl_ca_path = server.control_ssl_ca_path
  if (server.control_ssl_ciphers !== null) out.ssl_ciphers = server.control_ssl_ciphers
  if (server.control_ssl_verify !== null) out.ssl_verify = server.control_ssl_verify
  if (server.control_server_public_key !== null) out.server_public_key = server.control_server_public_key
  if (server.control_allow_public_key_retrieval !== null)
    out.allow_public_key_retrieval = server.control_allow_public_key_retrieval
  if (server.control_hide_connection_errors !== null)
    out.hide_connection_errors = server.control_hide_connection_errors
  return { server: out, creds: { user: server.controluser, password: server.controlpass } }
}

/**
 * One control-link connection for the duration of a request. phpMyAdmin's control link runs no
 * postConnect (no SET NAMES): the charset is negotiated in the handshake.
 */
export class ControlConn implements MetaConn {
  readonly raw: PoolConnection
  readonly log: Executed[]
  lastError = ''
  lastErrno = 0

  constructor(raw: PoolConnection, log: Executed[]) {
    this.raw = raw
    this.log = log
  }

  /** `hook`: tryQuery runs Tracker::handleQuery; select_db and multi_query do not. */
  async #exec(sql: string, hook = true): Promise<QueryOutcome> {
    const start = performance.now()
    let logged = false
    try {
      const [res, fields] = (await this.raw.query({ sql, rowsAsArray: true, typeCast: false })) as [
        unknown,
        unknown,
      ]
      this.lastError = ''
      this.lastErrno = 0
      const out = toOutcome(res, fields)
      this.log.push({ sql, ms: performance.now() - start, label: 'pmadb' })
      logged = true
      if (hook) await afterQuery(this.log, sql, null)
      return out
    } catch (e) {
      if (isDriverError(e)) {
        this.lastError = e.sqlMessage ?? e.message
        this.lastErrno = e.errno ?? 0
      } else {
        this.lastError = e instanceof Error ? e.message : String(e)
        this.lastErrno = 0
      }
      throw e
    } finally {
      if (!logged) this.log.push({ sql, ms: performance.now() - start, label: 'pmadb' })
    }
  }

  async query(sql: string): Promise<QueryOutcome> {
    return this.#exec(sql)
  }

  async tryQuery(sql: string): Promise<QueryOutcome | false> {
    try {
      return await this.#exec(sql)
    } catch {
      return false
    }
  }

  /** COM_INIT_DB equivalent (the parity harness renders phpMyAdmin's Init DB as this statement). */
  async selectDb(db: string): Promise<boolean> {
    return (await this.#try(`USE \`${db.replaceAll('`', '``')}\``, false)) !== false
  }

  async tryMultiQuery(sql: string): Promise<boolean> {
    return (await this.#try(sql, false)) !== false
  }

  async #try(sql: string, hook: boolean): Promise<QueryOutcome | false> {
    try {
      return await this.#exec(sql, hook)
    } catch {
      return false
    }
  }

  release(): void {
    this.raw.release()
  }
}

function toOutcome(res: unknown, fields: unknown): QueryOutcome {
  const isHeader = (x: unknown): x is ResultSetHeader =>
    typeof x === 'object' && x !== null && !Array.isArray(x) && 'affectedRows' in x
  if (isHeader(res)) return { fields: [], rows: [], affectedRows: res.affectedRows, insertId: res.insertId }
  // multi-statement: take the first result set
  let rows = res as unknown[]
  let fs = fields as Array<FieldPacket | FieldPacket[] | undefined> | undefined
  if (Array.isArray(fs) && Array.isArray(fs[0])) {
    const i = fs.findIndex((f) => Array.isArray(f))
    rows = (Array.isArray(rows[i]) ? rows[i] : []) as unknown[]
    fs = fs[i] as FieldPacket[]
  }
  const names = ((fs ?? []) as FieldPacket[]).map((f) => f.name)
  return {
    fields: names,
    affectedRows: 0,
    rows: (rows as Array<Array<Buffer | null>>).map((r) => {
      const o: Record<string, string | null> = {}
      names.forEach((n, i) => {
        const v = r[i]
        o[n] = v === null || v === undefined ? null : Buffer.isBuffer(v) ? v.toString('utf8') : String(v)
      })
      return o
    }),
  }
}

type ControlPool = BudgetedPool

/** control links of one pool in use at once (a request that holds one goes over it) */
const CONTROL_LIMIT = 2

export interface AcquiredControl {
  conn: ControlConn
  /** True when the link uses `controluser`; false when it fell back to the user's credentials. */
  viaControlUser: boolean
  /** The control-user connection error, when it fell back. */
  error: string | null
}

/**
 * Control-link pools. With `controluser` configured the pool is shared by every session of that
 * server; when it is not configured, or the control user cannot connect, a second link with the
 * user's own credentials is used (phpMyAdmin opens a separate connection to avoid table locks of
 * the main link), keyed by session.
 *
 * pma: src/Http/Middleware/Authentication.php::connectToDatabaseServer
 */
export class ControlConnections {
  readonly #cfg: ResolvedConfig
  readonly #budget: ConnectionBudget
  readonly #host: MysqlHost
  readonly #shared = new Map<number, ControlPool>()
  readonly #perSession = new Map<string, ControlPool>()

  constructor(cfg: ResolvedConfig, budget: ConnectionBudget, host: MysqlHost) {
    this.#cfg = cfg
    this.#budget = budget
    this.#host = host
  }

  #pool(server: ServerConfig, creds: Credentials): ControlPool {
    const entry: ControlPool = {
      pool: mysql.createPool({
        ...connectionOptions(server, creds),
        multipleStatements: true,
        connectionLimit: UNLIMITED,
        ...idleOptions(this.#cfg.ConnectionPool.idleTimeout, CONTROL_LIMIT),
      }),
      lastUsed: Date.now(),
      open: 0,
      busy: new Set(),
      ended: false,
      pending: 0,
      waiting: 0,
    }
    this.#budget.track(entry)
    return entry
  }

  async #end(entry: ControlPool): Promise<void> {
    this.#budget.untrack(entry)
    await entry.pool.end().catch(() => {})
  }

  /**
   * The request's control link: a second MetaRequest of the same request shares the one it holds
   * (phpMyAdmin: one control link per request). Each holder calls `conn.release()`.
   */
  async acquire(
    sessionId: string,
    serverIndex: number,
    user: Credentials,
    log: Executed[],
  ): Promise<AcquiredControl> {
    const scope = this.#host.requestScope()
    if (scope === undefined) return this.#acquire(sessionId, serverIndex, user, log, false)
    const linkKey = `control\u0000${sessionId}\u0000${serverIndex}\u0000${user.user}`
    const shared = scope.links.get(linkKey) as SharedLink<Promise<AcquiredControl>> | undefined
    if (shared !== undefined) {
      shared.refs++
      return shared.conn
    }
    const link: SharedLink<Promise<AcquiredControl>> = {
      conn: this.#acquire(sessionId, serverIndex, user, log, scope.held > 0).then(
        (acquired) => {
          scope.held++
          const realRelease = acquired.conn.release.bind(acquired.conn)
          acquired.conn.release = () => {
            if (--link.refs > 0) return
            scope.links.delete(linkKey)
            scope.held--
            realRelease()
          }
          return acquired
        },
        (e: unknown) => {
          scope.links.delete(linkKey)
          throw e
        },
      ),
      refs: 1,
    }
    scope.links.set(linkKey, link as SharedLink<unknown>)
    return link.conn
  }

  async #acquire(
    sessionId: string,
    serverIndex: number,
    user: Credentials,
    log: Executed[],
    holdsAny: boolean,
  ): Promise<AcquiredControl> {
    const s = configuredServer(this.#cfg, serverIndex)
    if (s === undefined) throw new Error(`Unknown server ${serverIndex}`)
    let error: string | null = null
    if (s.controluser !== '') {
      const { server, creds } = controlServer(s)
      let entry = this.#shared.get(serverIndex)
      try {
        // inside the try: a public key that cannot be read is a failed connection, not a failed request
        if (entry === undefined) {
          entry = this.#pool(server, creds)
          this.#shared.set(serverIndex, entry)
        }
        const pool = entry.pool
        const raw = await this.#budget.getConnection(entry, () => connecting(pool.getConnection()), {
          limit: CONTROL_LIMIT * 4,
          mayWait: !holdsAny,
        })
        return { conn: new ControlConn(raw, log), viaControlUser: true, error: null }
      } catch (e) {
        // pma: src/Dbal/DbiMysqli.php::connect (1045 hidden by the control link's hide_connection_errors)
        error =
          isDriverError(e) && e.errno === 1045 && server.hide_connection_errors
            ? this.#host.connectionErrorMessage(e, true)
            : isDriverError(e)
              ? (e.sqlMessage ?? e.message)
              : e instanceof Error
                ? e.message
                : String(e)
        this.#shared.delete(serverIndex)
        if (entry !== undefined) await this.#end(entry)
      }
    }
    const key = `${sessionId}\u0000${serverIndex}\u0000${user.user}`
    let entry = this.#perSession.get(key)
    if (entry === undefined) {
      entry = this.#pool(s, user)
      this.#perSession.set(key, entry)
    }
    const pool = entry.pool
    const raw = await this.#budget.getConnection(entry, () => connecting(pool.getConnection()), {
      limit: CONTROL_LIMIT,
      mayWait: !holdsAny,
    })
    return { conn: new ControlConn(raw, log), viaControlUser: false, error }
  }

  async dropSession(sessionId: string, serverIndex?: number): Promise<void> {
    for (const [key, entry] of this.#perSession) {
      if (!key.startsWith(`${sessionId}\u0000`)) continue
      if (serverIndex !== undefined && !key.startsWith(`${sessionId}\u0000${serverIndex}\u0000`)) continue
      this.#perSession.delete(key)
      await this.#end(entry)
    }
  }

  /** The sessions holding a per-session link. */
  sessionIds(): string[] {
    return [...this.#perSession.keys()].map((k) => k.slice(0, k.indexOf('\u0000')))
  }

  /** Drops the pools with no request for `maxMs` and nothing checked out. */
  async evictIdle(now: number, maxMs: number): Promise<void> {
    for (const [n, e] of this.#shared) {
      if (isIdle(e) && now - e.lastUsed > maxMs) {
        this.#shared.delete(n)
        await this.#end(e)
      }
    }
    for (const [k, e] of this.#perSession) {
      if (isIdle(e) && now - e.lastUsed > maxMs) {
        this.#perSession.delete(k)
        await this.#end(e)
      }
    }
  }

  /** The budget's reclaim of one of these pools. */
  async endPool(entry: BudgetedPool): Promise<void> {
    for (const [n, e] of this.#shared) if (e === entry) this.#shared.delete(n)
    for (const [k, e] of this.#perSession) if (e === entry) this.#perSession.delete(k)
    await this.#end(entry)
  }

  async closeAll(): Promise<void> {
    const all = [...this.#shared.values(), ...this.#perSession.values()]
    this.#shared.clear()
    this.#perSession.clear()
    await Promise.all(all.map((e) => this.#end(e)))
  }
}
