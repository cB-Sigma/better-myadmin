import type { EngineError } from '@bettermyadmin/engine-api'
import type { Connector, OpenRequest, ServerIdentity, SessionTarget } from '@bettermyadmin/engine-api/server'
import { MssqlConn, liveConn, mssqlServerSettings } from './conn.ts'
import { MssqlEngineError, normaliseMssqlError } from './errors.ts'
import { MssqlSession } from './session.ts'
import { IDENTITY_QUERY, MIN_VERSION, mssqlIdentityOf } from './version.ts'

export interface MssqlConnectorOptions {
  /** Connections per login and database. Default 4. */
  poolSize?: number
  /** Close a pooled connection that was idle this long. Default 30 s. */
  idleMs?: number
}

const KEY_SEP = '\u0000'

/**
 * The connections of one login in one database. A connection is never moved to another database
 * (`USE`): what a borrower leaves behind is cleared by a reset of the connection, which also
 * returns it to the database it was opened in.
 */
class Pool {
  readonly idle: { conn: MssqlConn; timer: ReturnType<typeof setTimeout> }[] = []
  /** Connections that exist: idle, lent, or being opened or reset. */
  size = 0
  readonly waiting: { resolve: (c: MssqlConn | null) => void }[] = []
  closed = false

  constructor(
    private readonly open: () => Promise<MssqlConn>,
    private readonly max: number,
    private readonly idleMs: number,
  ) {}

  async acquire(): Promise<MssqlConn> {
    for (;;) {
      if (this.closed) throw new MssqlEngineError('connection', 'The sign-in has ended')
      const entry = this.idle.pop()
      if (entry !== undefined) {
        clearTimeout(entry.timer)
        if (!entry.conn.closed) return entry.conn
        this.size--
        continue
      }
      if (this.size < this.max) {
        this.size++
        try {
          return await this.open()
        } catch (e) {
          this.size--
          this.next()
          throw e
        }
      }
      const conn = await new Promise<MssqlConn | null>((resolve) => this.waiting.push({ resolve }))
      if (conn !== null && !conn.closed) return conn
      if (conn !== null) this.size--
    }
  }

  /** Lets one waiter try again: a connection came back or a place became free. */
  private next(conn: MssqlConn | null = null): void {
    const waiter = this.waiting.shift()
    if (waiter !== undefined) waiter.resolve(conn)
    else if (conn !== null) this.park(conn)
  }

  private park(conn: MssqlConn): void {
    const timer = setTimeout(() => {
      const i = this.idle.findIndex((e) => e.conn === conn)
      if (i >= 0) {
        this.idle.splice(i, 1)
        this.size--
        conn.close()
      }
    }, this.idleMs)
    timer.unref?.()
    this.idle.push({ conn, timer })
  }

  /** Takes a lent connection back: it is reset before the next borrower sees it. */
  release(conn: MssqlConn): void {
    const drop = () => {
      conn.close()
      this.size--
      this.next()
    }
    if (conn.closed || this.closed) {
      drop()
      return
    }
    // a statement still running (its reader was abandoned) is cancelled by the reset's wait
    const undo = conn.inTransaction ? conn.exec('IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION') : Promise.resolve()
    undo
      .then(() => conn.reset())
      .then(
        () => (this.closed ? drop() : this.next(conn)),
        () => drop(),
      )
  }

  /** Closes the connections nobody is using: a database is renamed or dropped only without them. */
  dropIdle(): void {
    for (const e of this.idle.splice(0)) {
      clearTimeout(e.timer)
      this.size--
      e.conn.close()
    }
  }

  /** A lent connection was closed instead of returned. */
  forget(): void {
    this.size--
    this.next()
  }

  end(): void {
    this.closed = true
    for (const e of this.idle.splice(0)) {
      clearTimeout(e.timer)
      e.conn.close()
    }
    for (const w of this.waiting.splice(0)) w.resolve(null)
  }
}

export class MssqlConnector implements Connector {
  #pools = new Map<string, Pool>()
  /** Every session that is out, by login: closed with the login. */
  #live = new Map<string, Set<MssqlSession>>()
  #identity = new Map<string, ServerIdentity>()
  #opts: Required<MssqlConnectorOptions>

  constructor(opts: MssqlConnectorOptions = {}) {
    this.#opts = { poolSize: opts.poolSize ?? 4, idleMs: opts.idleMs ?? 30_000 }
  }

  async probe(server: OpenRequest['server'], creds: OpenRequest['creds']): Promise<ServerIdentity> {
    const conn = await MssqlConn.open(server, creds, mssqlServerSettings(server).defaultDatabase)
    try {
      return checked(mssqlIdentityOf((await conn.rows(IDENTITY_QUERY))[0]))
    } finally {
      conn.close()
    }
  }

  /** The database and schema a scope means on this server. */
  #target(req: OpenRequest): { database: string; schema: string | null } {
    if (req.scope.level === 'server')
      return { database: mssqlServerSettings(req.server).defaultDatabase, schema: null }
    const [db, schema, ...rest] = req.scope.path
    if (
      db === undefined ||
      db.kind !== 'database' ||
      (schema !== undefined && schema.kind !== 'schema') ||
      rest.length > 0
    ) {
      throw new MssqlEngineError('other', 'A SQL Server scope is a database, or a database and a schema')
    }
    return { database: db.name, schema: schema?.name ?? null }
  }

  #pool(req: OpenRequest, database: string): Pool {
    const key = `${req.loginKey}${KEY_SEP}${database}`
    let pool = this.#pools.get(key)
    if (pool === undefined) {
      pool = new Pool(
        () => MssqlConn.open(req.server, req.creds, database),
        this.#opts.poolSize,
        this.#opts.idleMs,
      )
      this.#pools.set(key, pool)
    }
    return pool
  }

  async #session(req: OpenRequest, pooled: boolean): Promise<MssqlSession> {
    const { database, schema } = this.#target(req)
    const pool = pooled ? this.#pool(req, database) : null
    const conn = pool !== null ? await pool.acquire() : await MssqlConn.open(req.server, req.creds, database)
    const giveUp = () => {
      conn.close()
      pool?.forget()
    }
    try {
      let identity = this.#identity.get(req.loginKey)
      if (identity === undefined) {
        identity = checked(mssqlIdentityOf((await conn.rows(IDENTITY_QUERY))[0]))
        this.#identity.set(req.loginKey, identity)
      }
      if (schema !== null) {
        const [r] = await conn.rows('SELECT SCHEMA_ID(@p0)', [schema])
        if (r?.[0] == null) throw new MssqlEngineError('not-found', `There is no schema "${schema}"`)
      }
      const session: MssqlSession = new MssqlSession({
        conn,
        server: req.server,
        identity,
        scope: req.scope,
        schema,
        log: req.log,
        pool,
        idleOut: (name) => {
          const suffix = `${KEY_SEP}${name}`.toLowerCase()
          for (const [key, other] of this.#pools) if (key.toLowerCase().endsWith(suffix)) other.dropIdle()
        },
        onClose: () => void this.#live.get(req.loginKey)?.delete(session),
      })
      let live = this.#live.get(req.loginKey)
      if (live === undefined) {
        live = new Set()
        this.#live.set(req.loginKey, live)
      }
      live.add(session)
      return session
    } catch (e) {
      giveUp()
      throw e
    }
  }

  open(req: OpenRequest): Promise<MssqlSession> {
    return this.#session(req, true)
  }

  openDedicated(req: OpenRequest): Promise<MssqlSession> {
    return this.#session(req, false)
  }

  /**
   * An attention on the connection that runs the statement: TDS has no way to stop a request from
   * another connection short of KILL, which ends the whole session. The target names a connection
   * of this process; the statement fails with a cancelled error and the connection stays usable.
   */
  async cancel(_req: OpenRequest, target: SessionTarget): Promise<void> {
    const id = Number(target.conn)
    if (!Number.isInteger(id) || id <= 0)
      throw new MssqlEngineError('other', 'Nothing to cancel: no connection id')
    liveConn(id)?.cancel()
  }

  async dropLogin(loginKey: string): Promise<void> {
    for (const s of [...(this.#live.get(loginKey) ?? [])]) s.destroy()
    this.#live.delete(loginKey)
    this.#identity.delete(loginKey)
    for (const [key, pool] of [...this.#pools]) {
      if (!key.startsWith(`${loginKey}${KEY_SEP}`)) continue
      pool.end()
      this.#pools.delete(key)
    }
  }

  async closeAll(): Promise<void> {
    for (const set of this.#live.values()) for (const s of [...set]) s.destroy()
    this.#live.clear()
    this.#identity.clear()
    for (const pool of this.#pools.values()) pool.end()
    this.#pools.clear()
  }

  normaliseError(e: unknown): EngineError | null {
    return normaliseMssqlError(e)
  }
}

function checked(identity: ServerIdentity): ServerIdentity {
  if (identity.versionInt < MIN_VERSION) {
    throw new MssqlEngineError(
      'other',
      `SQL Server ${identity.version} is too old: SQL Server 2012 or later is needed (2017 or later is supported).`,
    )
  }
  return identity
}
