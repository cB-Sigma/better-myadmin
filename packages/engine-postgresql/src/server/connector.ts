import { readFileSync } from 'node:fs'
import type { ConnectionOptions } from 'node:tls'
import type { EngineError } from '@bettermyadmin/engine-api'
import type {
  Connector,
  Credentials,
  OpenRequest,
  ServerConfig,
  ServerIdentity,
  SessionTarget,
} from '@bettermyadmin/engine-api/server'
import { quoteIdentAlways } from '@bettermyadmin/pg-sql'
import pgDriver, { type ClientConfig, type PoolClient } from 'pg'
import { PgEngineError, normalisePgError } from './errors.ts'
import { preparePassword } from './password.ts'
import { type DatabaseShared, PgSession, newShared, setUpClient, stateOf } from './session.ts'
import { MIN_VERSION, identityOf } from './version.ts'

const { Client: DriverClient, Pool } = pgDriver

/**
 * A client that prepares its password for SCRAM the way the server and libpq do (SASLprep, RFC
 * 4013). node-postgres hashes the password as it was typed, so a password that SASLprep changes
 * (a full-width letter, a soft hyphen, a non-breaking space) would not match the verifier the
 * server holds for it. Other methods (md5, clear text over TLS) take the password as it is, so it
 * is prepared only when the server asks for SASL.
 */
class Client extends DriverClient {
  constructor(config?: string | ClientConfig) {
    super(config)
    const self = this as unknown as {
      password?: unknown
      connection?: { prependListener?(event: string, fn: () => void): void }
    }
    self.connection?.prependListener?.('authenticationSASL', () => {
      if (typeof self.password === 'string') self.password = preparePassword(self.password)
    })
  }
}

/**
 * Every value arrives as the server's text: no type parser turns it into a JavaScript number,
 * Date or object. Parameters are always sent as text, so the binary format is never requested.
 */
const IDENTITY_TYPES = { getTypeParser: () => (value: string) => value }

const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')
const SSL_MODES = ['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full'] as const
type SslMode = (typeof SSL_MODES)[number]
type Ssl = false | ConnectionOptions

export interface PgConnectorOptions {
  /** Connections per login and database. Default 4. */
  poolSize?: number
  /** Close a pooled connection that was idle this long. Default 30 s. */
  idleMs?: number
}

/** `Servers[i]` as this engine reads it. */
export function serverSettings(server: ServerConfig) {
  const mode = str(server.ssl_mode)
  const socket = str(server.socket)
  return {
    // a socket is given as its directory, as libpq's host
    host: socket !== '' ? socket : str(server.host) || 'localhost',
    port: Number.parseInt(str(server.port), 10) || 5432,
    maintenanceDb: str(server.maintenance_db) || 'postgres',
    sslMode: ((SSL_MODES as readonly string[]).includes(mode) ? mode : 'prefer') as SslMode,
    applicationName: str(server.application_name) || 'BetterMyAdmin',
    showSystemSchemas: server.show_system_schemas === true,
    connectTimeoutMs: (Number.parseInt(str(server.connect_timeout), 10) || 10) * 1000,
    sslCa: str(server.ssl_ca),
    sslCert: str(server.ssl_cert),
    sslKey: str(server.ssl_key),
  }
}

/** The TLS options to try for a mode, in order (libpq's sslmode). */
function sslAttempts(server: ServerConfig): Ssl[] {
  const s = serverSettings(server)
  const files: ConnectionOptions = {}
  if (s.sslCa !== '') files.ca = readFileSync(s.sslCa)
  if (s.sslCert !== '') files.cert = readFileSync(s.sslCert)
  if (s.sslKey !== '') files.key = readFileSync(s.sslKey)
  const lax: ConnectionOptions = { ...files, rejectUnauthorized: false }
  switch (s.sslMode) {
    case 'disable':
      return [false]
    case 'allow':
      return [false, lax]
    case 'prefer':
      return [lax, false]
    case 'require':
      return [lax]
    case 'verify-ca':
      return [{ ...files, rejectUnauthorized: true, checkServerIdentity: () => undefined }]
    case 'verify-full':
      return [{ ...files, rejectUnauthorized: true }]
  }
}

/** Whether a failed attempt should move on to the next TLS option (the other one of allow / prefer). */
function isSslMismatch(e: unknown): boolean {
  const message = e instanceof Error ? e.message : ''
  return (
    /does not support SSL connections/i.test(message) ||
    /no encryption|SSL (off|on)|requires? (SSL|encryption)/i.test(message)
  )
}

interface PoolEntry {
  pool: InstanceType<typeof Pool>
  shared: DatabaseShared
  loginKey: string
}

const KEY_SEP = '\u0000'

export class PgConnector implements Connector {
  #pools = new Map<string, PoolEntry>()
  /** Every session that is out, by login: closed with the login, so no pool waits for one that was never given back. */
  #live = new Map<string, Set<PgSession>>()
  /** The TLS option that worked, by host, port and mode. */
  #ssl = new Map<string, Ssl>()
  /** The maintenance database that could be opened, by login. */
  #maintenance = new Map<string, string>()
  #identity = new Map<string, ServerIdentity>()
  #opts: Required<PgConnectorOptions>

  constructor(opts: PgConnectorOptions = {}) {
    this.#opts = { poolSize: opts.poolSize ?? 4, idleMs: opts.idleMs ?? 30_000 }
  }

  #config(server: ServerConfig, creds: Credentials, database: string, ssl: Ssl): ClientConfig {
    const s = serverSettings(server)
    return {
      host: s.host,
      port: s.port,
      user: creds.user,
      password: creds.password,
      database,
      application_name: s.applicationName,
      connectionTimeoutMillis: s.connectTimeoutMs,
      keepAlive: true,
      ssl,
      types: IDENTITY_TYPES,
    }
  }

  /** Connects once with the first TLS option that the server accepts and remembers which one that was. */
  async #connect(server: ServerConfig, creds: Credentials, database: string) {
    const s = serverSettings(server)
    const key = `${s.host}:${s.port}:${s.sslMode}`
    const known = this.#ssl.get(key)
    const attempts = known !== undefined ? [known] : sslAttempts(server)
    let last: unknown
    for (const ssl of attempts) {
      const client = new Client(this.#config(server, creds, database, ssl))
      client.on('error', () => {})
      try {
        await client.connect()
        this.#ssl.set(key, ssl)
        return client
      } catch (e) {
        last = e
        await client.end().catch(() => {})
        if (!isSslMismatch(e)) break
      }
    }
    throw last
  }

  async #sslFor(server: ServerConfig, creds: Credentials, database: string): Promise<Ssl> {
    const s = serverSettings(server)
    const key = `${s.host}:${s.port}:${s.sslMode}`
    let ssl = this.#ssl.get(key)
    if (ssl === undefined) {
      const attempts = sslAttempts(server)
      if (attempts.length === 1) ssl = attempts[0] as Ssl
      else {
        const client = await this.#connect(server, creds, database)
        await client.end().catch(() => {})
        ssl = this.#ssl.get(key) as Ssl
      }
      this.#ssl.set(key, ssl)
    }
    return ssl
  }

  async probe(server: ServerConfig, creds: Credentials): Promise<ServerIdentity> {
    const s = serverSettings(server)
    let client: InstanceType<typeof Client>
    try {
      client = await this.#connect(server, creds, s.maintenanceDb)
    } catch (e) {
      // a role may not be allowed into the maintenance database, or it may not exist
      if (normalisePgError(e)?.sqlState !== '3D000') throw e
      client = await this.#connect(server, creds, 'template1')
    }
    try {
      const identity = await readIdentity(client)
      if (identity.versionInt < MIN_VERSION) {
        throw new PgEngineError(
          'other',
          `PostgreSQL ${identity.version} is too old: version 13 or later is needed (15 or later is supported).`,
        )
      }
      return identity
    } finally {
      await client.end().catch(() => {})
    }
  }

  /** The database and schema a scope means on this server. */
  async #target(req: OpenRequest): Promise<{ database: string; schema: string | null }> {
    if (req.scope.level === 'server') {
      return {
        database: this.#maintenance.get(req.loginKey) ?? serverSettings(req.server).maintenanceDb,
        schema: null,
      }
    }
    const [db, schema, ...rest] = req.scope.path
    if (
      db === undefined ||
      db.kind !== 'database' ||
      (schema !== undefined && schema.kind !== 'schema') ||
      rest.length > 0
    ) {
      throw new PgEngineError('other', 'A PostgreSQL scope is a database, or a database and a schema')
    }
    return { database: db.name, schema: schema?.name ?? null }
  }

  async #entry(req: OpenRequest, database: string): Promise<PoolEntry> {
    const key = `${req.loginKey}${KEY_SEP}${database}`
    let entry = this.#pools.get(key)
    if (entry === undefined) {
      const ssl = await this.#sslFor(req.server, req.creds, database)
      // another request of the login may have created it while the TLS option was being found
      entry = this.#pools.get(key)
      if (entry === undefined) {
        const pool = new Pool({
          Client,
          ...this.#config(req.server, req.creds, database, ssl),
          max: this.#opts.poolSize,
          idleTimeoutMillis: this.#opts.idleMs,
          allowExitOnIdle: true,
        })
        // an idle connection the server closed: the pool drops it; nothing to report
        pool.on('error', () => {})
        // every client of the pool has its own listener from its first moment, idle or checked out
        pool.on('connect', (client) => void stateOf(client))
        entry = { pool, shared: newShared(database), loginKey: req.loginKey }
        this.#pools.set(key, entry)
      }
    }
    return entry
  }

  async #session(req: OpenRequest, pooled: boolean): Promise<PgSession> {
    let { database, schema } = await this.#target(req)
    let entry = await this.#entry(req, database)
    let client: PoolClient | InstanceType<typeof Client>
    const acquire = async (db: string, e: PoolEntry) =>
      pooled ? await e.pool.connect() : await this.#connect(req.server, req.creds, db)
    try {
      client = await acquire(database, entry)
    } catch (e) {
      // server scope: fall back to template1 when the maintenance database cannot be opened
      if (
        req.scope.level !== 'server' ||
        database === 'template1' ||
        normalisePgError(e)?.sqlState !== '3D000'
      )
        throw e
      await this.#drop(`${req.loginKey}${KEY_SEP}${database}`)
      database = 'template1'
      schema = null
      this.#maintenance.set(req.loginKey, database)
      entry = await this.#entry(req, database)
      client = await acquire(database, entry)
    }
    // from here on the client has its 'error' listener (stateOf), pooled or not
    const st = stateOf(client)
    try {
      if (!st.initialised) await setUpClient(client)
      let identity = this.#identity.get(req.loginKey)
      if (identity === undefined) {
        identity = await readIdentity(client)
        this.#identity.set(req.loginKey, identity)
      }
      const session: PgSession = new PgSession({
        client,
        pooled,
        identity,
        server: req.server,
        database,
        schema,
        scope: req.scope,
        shared: entry.shared,
        log: req.log,
        cancel: (pid) => this.cancel(req, { pid, database }),
        sibling: async (fn) => {
          const other = await this.#session(
            { ...req, scope: { level: 'namespace', path: [{ kind: 'database', name: database }] } },
            true,
          )
          try {
            return await fn(other)
          } finally {
            other.release()
          }
        },
        onClose: () => void this.#live.get(req.loginKey)?.delete(session),
        idleOut: (db) => this.#idleOut(db),
      })
      if (schema !== null) {
        // unqualified names resolve in the scope's schema first, then as the role's own path says
        // whether the role's own path already has the schema is read before the path changes
        const set = await client.query({
          text: `WITH own AS MATERIALIZED (SELECT $2::pg_catalog.name = ANY (pg_catalog.current_schemas(true)) AS has)
                 SELECT own.has, pg_catalog.set_config('search_path', $1 || ', ' || pg_catalog.current_setting('search_path'), false)
                   FROM own`,
          values: [quoteIdentAlways(schema), schema],
          rowMode: 'array',
        })
        session.pathSet = true
        const had = (set.rows[0] as unknown[] | undefined)?.[0]
        session.addedSchema = had === true || had === 't' ? null : schema
      }
      let live = this.#live.get(req.loginKey)
      if (live === undefined) {
        live = new Set()
        this.#live.set(req.loginKey, live)
      }
      live.add(session)
      return session
    } catch (e) {
      if (pooled) (client as PoolClient).release(true)
      else await (client as InstanceType<typeof Client>).end().catch(() => {})
      throw e
    }
  }

  open(req: OpenRequest): Promise<PgSession> {
    return this.#session(req, true)
  }

  openDedicated(req: OpenRequest): Promise<PgSession> {
    return this.#session(req, false)
  }

  /**
   * `pg_cancel_backend` from another connection of the same login. A role may cancel its own
   * backends; others need pg_signal_backend. The statement fails with SQLSTATE 57014.
   */
  async cancel(req: OpenRequest, target: SessionTarget): Promise<void> {
    const pid = Number(target.pid)
    if (!Number.isInteger(pid) || pid <= 0)
      throw new PgEngineError('other', 'Nothing to cancel: no backend process id')
    const s = await this.#session({ ...req, scope: { level: 'server' } }, true)
    try {
      await s.q('SELECT pg_catalog.pg_cancel_backend($1::pg_catalog.int4)', [String(pid)], 'cancel')
    } finally {
      s.release()
    }
  }

  async #idleOut(database: string): Promise<void> {
    const ends: Promise<void>[] = []
    for (const [key, entry] of [...this.#pools]) {
      if (!key.endsWith(`${KEY_SEP}${database}`)) continue
      this.#pools.delete(key)
      // the idle connections end now; one in use when it is given back, which is not waited for
      const idle = entry.pool.idleCount
      const end = entry.pool.end().catch(() => {})
      if (idle === entry.pool.totalCount) ends.push(end)
    }
    await Promise.all(ends)
  }

  async #drop(key: string): Promise<void> {
    const entry = this.#pools.get(key)
    if (entry === undefined) return
    this.#pools.delete(key)
    await entry.pool.end().catch(() => {})
  }

  async dropLogin(loginKey: string): Promise<void> {
    for (const s of [...(this.#live.get(loginKey) ?? [])]) s.destroy()
    this.#live.delete(loginKey)
    this.#maintenance.delete(loginKey)
    this.#identity.delete(loginKey)
    const keys = [...this.#pools.keys()].filter((k) => k.startsWith(`${loginKey}${KEY_SEP}`))
    await Promise.all(keys.map((k) => this.#drop(k)))
  }

  async closeAll(): Promise<void> {
    for (const set of this.#live.values()) for (const s of [...set]) s.destroy()
    this.#live.clear()
    this.#maintenance.clear()
    this.#identity.clear()
    await Promise.all([...this.#pools.keys()].map((k) => this.#drop(k)))
  }

  normaliseError(e: unknown): EngineError | null {
    return normalisePgError(e)
  }
}

async function readIdentity(client: {
  query(q: { text: string; rowMode: 'array' }): Promise<unknown>
}): Promise<ServerIdentity> {
  const res = (await client.query({
    text: `SELECT pg_catalog.current_setting('server_version'), pg_catalog.current_setting('server_version_num'), pg_catalog.version()`,
    rowMode: 'array',
  })) as { rows: string[][] }
  const row = res.rows[0] as string[]
  return identityOf(row[0] as string, row[1] as string, row[2] as string)
}
