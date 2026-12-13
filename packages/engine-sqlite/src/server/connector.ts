import type { EngineError } from '@bettermyadmin/engine-api'
import type {
  Connector,
  OpenRequest,
  Person,
  ServerConfig,
  ServerIdentity,
  Session,
  SessionTarget,
} from '@bettermyadmin/engine-api/server'
import { SqliteConn } from './conn.ts'
import { SqliteEngineError, errorOfFileRule, normaliseSqliteError } from './errors.ts'
import {
  FileRuleError,
  type FileSettings,
  readFileSettings,
  resolveDatabase,
  rulesForPerson,
} from './files.ts'
import { SqliteSession } from './session.ts'

export interface SqliteConnectorOptions {
  /** Connection processes this application keeps at most, over all servers and logins. */
  maxConnections?: number
  /** Unused connections kept per login and database. */
  maxIdle?: number
  /** How long an unused connection is kept, in milliseconds. */
  idleMs?: number
}

export interface SqliteServerSettings {
  files: FileSettings
  busyTimeout: number
  foreignKeys: boolean
  doubleQuotedStrings: boolean
  showSystemObjects: boolean
}

/**
 * The settings of a server this engine reads (the descriptor's `connectionSettings`), with their
 * defaults. `files` are the rules as `person` has them (rulesForPerson): none without a person.
 */
export function sqliteServerSettings(server: ServerConfig, person: Person | undefined): SqliteServerSettings {
  let files: FileSettings
  try {
    files = rulesForPerson(readFileSettings(server), person)
  } catch (e) {
    if (e instanceof FileRuleError) throw errorOfFileRule(e)
    throw e
  }
  const flag = (name: string, fallback: boolean) =>
    typeof server[name] === 'boolean' ? (server[name] as boolean) : fallback
  const timeout = server.busy_timeout
  return {
    files,
    busyTimeout:
      typeof timeout === 'number' && Number.isInteger(timeout) && timeout >= 0
        ? Math.min(timeout, 600_000)
        : 5000,
    foreignKeys: flag('foreign_keys', true),
    doubleQuotedStrings: flag('double_quoted_strings', false),
    showSystemObjects: flag('show_system_objects', false),
  }
}

/** The SQLite this process carries; a connection process is the same program. */
export function sqliteIdentity(): ServerIdentity {
  const version = (process.versions as Record<string, string | undefined>).sqlite ?? '0.0.0'
  const [major = 0, minor = 0, patch = 0] = version.split('.').map((n) => Number.parseInt(n, 10) || 0)
  return {
    flavor: 'sqlite',
    version,
    versionInt: major * 10_000 + minor * 100 + patch,
    comment: 'node:sqlite',
  }
}

interface Idle {
  conn: SqliteConn
  timer: NodeJS.Timeout
}

/**
 * Sessions on the database files a server's rules allow. There are no accounts: who may use a
 * server is the application's to decide, and `Credentials` are not read. A session is one
 * connection process; unused ones are kept for a short while per login and database.
 */
export class SqliteConnector implements Connector {
  readonly #max: number
  readonly #maxIdle: number
  readonly #idleMs: number
  readonly #idle = new Map<string, Idle[]>()
  readonly #live = new Map<number, { conn: SqliteConn; loginKey: string }>()

  constructor(opts: SqliteConnectorOptions = {}) {
    this.#max = opts.maxConnections ?? 64
    this.#maxIdle = opts.maxIdle ?? 2
    this.#idleMs = opts.idleMs ?? 30_000
  }

  async probe(server: ServerConfig): Promise<ServerIdentity> {
    // the rules are read, so a server whose rules are malformed is refused before anyone uses it
    sqliteServerSettings(server, undefined)
    return sqliteIdentity()
  }

  #place(req: OpenRequest): { database: string | null; schema: string } {
    if (req.scope.level === 'server') return { database: null, schema: 'main' }
    const [db, schema, ...rest] = req.scope.path
    if (
      db === undefined ||
      db.kind !== 'database' ||
      rest.length > 0 ||
      (schema !== undefined && schema.kind !== 'schema')
    )
      throw new SqliteEngineError('not-found', 'Not a database of this server')
    // a new connection has the two schemas every connection has; others exist where they were attached
    const name = schema?.name.toLowerCase()
    if (name !== undefined && name !== 'main' && name !== 'temp')
      throw new SqliteEngineError('not-found', `There is no schema "${schema?.name}"`)
    return { database: db.name, schema: schema?.name ?? 'main' }
  }

  async #connect(req: OpenRequest, database: string | null): Promise<SqliteConn> {
    const settings = sqliteServerSettings(req.server, req.person)
    if (database !== null) {
      // checked here for a clear answer; the connection process checks again when it opens the file
      try {
        resolveDatabase(settings.files, database)
      } catch (e) {
        if (e instanceof FileRuleError) throw errorOfFileRule(e)
        throw e
      }
    }
    if (this.#live.size >= this.#max) {
      // an unused connection of anyone makes room
      const spare = [...this.#idle.values()].flat()[0]
      if (spare === undefined)
        throw new SqliteEngineError('connection', 'Too many SQLite connections are open; try again shortly')
      void this.#drop(spare.conn)
    }
    let conn: SqliteConn | null = null
    conn = await SqliteConn.open(
      {
        settings: settings.files,
        database,
        busyTimeout: settings.busyTimeout,
        foreignKeys: settings.foreignKeys,
        doubleQuotedStrings: settings.doubleQuotedStrings,
      },
      () => {
        if (conn !== null) this.#forget(conn)
      },
    )
    this.#live.set(conn.id, { conn, loginKey: req.loginKey })
    return conn
  }

  #forget(conn: SqliteConn): void {
    this.#live.delete(conn.id)
    for (const [key, list] of this.#idle) {
      const at = list.findIndex((i) => i.conn === conn)
      if (at < 0) continue
      clearTimeout(list[at]?.timer)
      list.splice(at, 1)
      if (list.length === 0) this.#idle.delete(key)
    }
  }

  #drop(conn: SqliteConn): Promise<void> {
    this.#forget(conn)
    return conn.close()
  }

  #session(req: OpenRequest, conn: SqliteConn, schema: string, key: string | null): SqliteSession {
    const settings = sqliteServerSettings(req.server, req.person)
    return new SqliteSession({
      conn,
      server: req.server,
      identity: sqliteIdentity(),
      scope: req.scope,
      schema,
      showSystemObjects: settings.showSystemObjects,
      files: settings.files,
      log: req.log,
      pool:
        key === null
          ? null
          : {
              release: (c) => {
                // what a statement of the user's left behind (a transaction, settings, temporary
                // tables, attachments) must not reach the next request: such a connection ends
                const list = this.#idle.get(key) ?? []
                if (c.closed || c.dirty || c.inTransaction || c.busy || list.length >= this.#maxIdle) {
                  void this.#drop(c)
                  return
                }
                const timer = setTimeout(() => void this.#drop(c), this.#idleMs)
                timer.unref()
                list.push({ conn: c, timer })
                this.#idle.set(key, list)
              },
            },
    })
  }

  async open(req: OpenRequest): Promise<Session> {
    const { database, schema } = this.#place(req)
    // the person is part of the key: a connection opened for what one person may do is not another's
    const key = JSON.stringify([req.loginKey, req.server.index, database, req.person ?? null])
    const list = this.#idle.get(key)
    while (list !== undefined && list.length > 0) {
      const idle = list.pop() as Idle
      clearTimeout(idle.timer)
      if (list.length === 0) this.#idle.delete(key)
      if (idle.conn.closed) continue
      // the file is checked against the rules each time it is used, not only when it was opened
      if (database !== null) {
        try {
          resolveDatabase(sqliteServerSettings(req.server, req.person).files, database)
        } catch (e) {
          void this.#drop(idle.conn)
          if (e instanceof FileRuleError) throw errorOfFileRule(e)
          throw e
        }
      }
      return this.#session(req, idle.conn, schema, key)
    }
    return this.#session(req, await this.#connect(req, database), schema, key)
  }

  async openDedicated(req: OpenRequest): Promise<Session> {
    const { database, schema } = this.#place(req)
    return this.#session(req, await this.#connect(req, database), schema, null)
  }

  async cancel(req: OpenRequest, target: SessionTarget): Promise<void> {
    const entry = this.#live.get(Number(target.conn))
    // a statement of another login is not this request's to stop
    if (entry === undefined || entry.loginKey !== req.loginKey) return
    entry.conn.cancel()
  }

  async dropLogin(loginKey: string): Promise<void> {
    await Promise.all(
      [...this.#live.values()].filter((x) => x.loginKey === loginKey).map((x) => this.#drop(x.conn)),
    )
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.#live.values()].map((x) => this.#drop(x.conn)))
  }

  normaliseError(e: unknown): EngineError | null {
    return normaliseSqliteError(e)
  }
}
