import type { Executed } from '@bettermyadmin/contracts'
import type { Cell, ColumnMeta, EngineDescriptor, ObjectRef, RecordId } from '@bettermyadmin/engine-api'
import type {
  Connector,
  Engine,
  ServerConfig as EngineServerConfig,
  OpenRequest,
  Scope,
  Session,
  StatementLog,
} from '@bettermyadmin/engine-api/server'
import {
  type Conn,
  type Credentials,
  MysqlConnector,
  type MysqlEngineCore,
  type MysqlOpenRequest,
  type PoolManager,
  loginKey,
  mysqlEngineCore,
  openConn,
} from '@bettermyadmin/engine-mysql'
import {
  createPostgresqlEngine,
  currentRole,
  definition,
  identifyRows,
  isSuperuser,
} from '@bettermyadmin/engine-postgresql'
import { type AppConfig, type ServerConfig, getServer } from '../config.ts'
import { ConsoleSessions } from './console-sessions.ts'

/**
 * The engine of a MySQL-family server as far as phase 1 has built it: identity, connections and
 * capabilities (docs/architecture/18-multi-engine.md#phases). It becomes the whole `Engine` of
 * packages/engine-api when the catalogue, the data port and the type catalogue exist.
 */
export type ServerEngine = MysqlEngineCore

/**
 * What the application asks of an engine beside the ports of packages/engine-api. Each member is a
 * request for a revision of those interfaces (docs/architecture/18-multi-engine.md, phase 3
 * progress); until then the registry, the one place that knows the engines, supplies them.
 */
export interface EngineExtras {
  /** The account names `AllowRoot = false` refuses before connecting. */
  readonly rootNames: readonly string[]
  /** Whether the connection's account is an administrator `AllowRoot = false` refuses. */
  isPrivileged?(session: Session): Promise<boolean>
  /** The account the connection runs as. */
  currentUser?(session: Session): Promise<string>
  /** The statements that recreate a relation, a schema or a database. */
  definition?(
    session: Session,
    ref: ObjectRef,
    options: Record<string, boolean | undefined>,
  ): Promise<{ sql: string; warnings: string[] }>
  /** The identities of a query result's rows as records of the container they come from. */
  identifyRows?(
    session: Session,
    container: ObjectRef,
    columns: readonly ColumnMeta[],
    rows: readonly (readonly Cell[])[],
  ): Promise<(RecordId | null)[]>
}

interface Entry {
  descriptor: EngineDescriptor
  connector: Connector
  /** The whole engine, for the engine-neutral pages; null while the engine's pages are its own. */
  neutral: Engine | null
  extras: EngineExtras
}

/** libpq's sslmode from the shared `ssl` directives, when `ssl_mode` is not set. */
function sslMode(s: ServerConfig): string {
  if (s.ssl_mode !== '') return s.ssl_mode
  if (!s.ssl) return 'prefer'
  return s.ssl_verify ? 'verify-full' : 'require'
}

/** Servers[i] as an engine with settings of its own reads it (`ssl_mode` derived when unset). */
export function neutralServerConfig(s: ServerConfig, index: number): EngineServerConfig {
  return { ...s, ssl_mode: sslMode(s), index, engine: s.engine }
}

/**
 * The one selection point: `Servers[i].engine` → engine object. Nothing else in the server decides
 * by engine id.
 */
export class ServerEngines {
  readonly #cfg: AppConfig
  readonly #pools: PoolManager
  readonly #mysql: ServerEngine
  readonly #byId: ReadonlyMap<string, Entry>
  /** The logins that opened a connection of an engine with its own pools, by login key. */
  readonly #logins = new Map<string, { sessionId: string; serverIndex: number }>()
  /** The sticky sessions of console tabs (capability `query.session`). */
  readonly consoles: ConsoleSessions

  constructor(cfg: AppConfig, pools: PoolManager) {
    this.#cfg = cfg
    this.#pools = pools
    this.#mysql = mysqlEngineCore(new MysqlConnector(pools))
    const postgresql = createPostgresqlEngine()
    this.#byId = new Map<string, Entry>([
      [
        'mysql',
        {
          descriptor: this.#mysql.descriptor,
          connector: this.#mysql.connector,
          neutral: null,
          extras: { rootNames: ['root'] },
        },
      ],
      [
        'postgresql',
        {
          descriptor: postgresql.descriptor,
          connector: postgresql.connector,
          neutral: postgresql,
          extras: {
            rootNames: ['postgres'],
            isPrivileged: isSuperuser,
            currentUser: currentRole,
            definition,
            identifyRows,
          },
        },
      ],
    ])
    this.consoles = new ConsoleSessions()
  }

  /** the configuration the engines were made for */
  get config(): AppConfig {
    return this.#cfg
  }

  /** Servers[i] as configured. */
  configured(serverIndex: number): ServerConfig {
    const s = getServer(this.#cfg, serverIndex)
    if (s === undefined) throw new Error(`Unknown server ${serverIndex}`)
    return s
  }

  #entry(serverIndex: number): Entry {
    const id = this.configured(serverIndex).engine
    const entry = this.#byId.get(id)
    if (entry === undefined) throw new Error(`Servers[${serverIndex}].engine: no engine "${id}"`)
    return entry
  }

  /**
   * Servers[i] as an engine reads it: its settings by name, with its index and engine id. With the
   * login's credentials: the server the login named (AllowArbitraryServer) and the settings its
   * sign-on changed, for an engine that does not read them from the credentials itself.
   */
  server(serverIndex: number, creds?: Credentials): EngineServerConfig {
    const s = this.configured(serverIndex)
    const base: EngineServerConfig = { ...s, index: serverIndex, engine: s.engine }
    if (this.#entry(serverIndex).neutral === null) return base
    return {
      ...base,
      ...(creds?.overrides ?? {}),
      ...(creds?.host !== undefined ? { host: creds.host } : {}),
      ...(creds?.port !== undefined ? { port: String(creds.port) } : {}),
      ssl_mode: sslMode(s),
      index: serverIndex,
      engine: s.engine,
    }
  }

  /** The MySQL-family engine of a configured server; throws for a server of another engine. */
  of(serverIndex: number): ServerEngine {
    if (this.#entry(serverIndex).neutral !== null)
      throw new Error(`Servers[${serverIndex}] is not served by the MySQL page services`)
    return this.#mysql
  }

  /** The browser-safe description of a server's engine. */
  descriptor(serverIndex: number): EngineDescriptor {
    return this.#entry(serverIndex).descriptor
  }

  /** The connector of a server's engine, whichever it is: the login's probe. */
  connector(serverIndex: number): Connector {
    return this.#entry(serverIndex).connector
  }

  /**
   * The whole engine of a server whose pages are the engine-neutral ones; null for a server whose
   * pages are the phpMyAdmin-ported MySQL services (every request of those goes through `conn`).
   */
  neutral(serverIndex: number): Engine | null {
    return this.#entry(serverIndex).neutral
  }

  extras(serverIndex: number): EngineExtras {
    return this.#entry(serverIndex).extras
  }

  /**
   * The request's MySQL connection on a server (what `pools.acquire` was): for the MySQL page
   * services, which run their own statements on it.
   */
  conn(
    sessionId: string,
    serverIndex: number,
    creds: Credentials,
    log: Executed[],
    collation?: string,
    mysqlLocale?: string,
  ): Promise<Conn> {
    return openConn(
      this.of(serverIndex),
      this.server(serverIndex),
      sessionId,
      creds,
      log,
      collation,
      mysqlLocale,
    )
  }

  /** What a connector needs to reach a login's connections without opening one (cancel). */
  request(sessionId: string, serverIndex: number, creds: Credentials): MysqlOpenRequest {
    return {
      loginKey: loginKey(sessionId, serverIndex),
      server: this.server(serverIndex),
      creds,
      scope: { level: 'server' },
      log: { record: () => {} },
    }
  }

  /** What `Connector.open` of a neutral engine takes for a login of a session. */
  openRequest(
    sessionId: string,
    serverIndex: number,
    creds: Credentials,
    scope: Scope,
    log: StatementLog = { record: () => {} },
  ): OpenRequest {
    const key = loginKey(sessionId, serverIndex)
    this.#logins.set(key, { sessionId, serverIndex })
    return {
      loginKey: key,
      server: this.server(serverIndex, creds),
      creds: { user: creds.user, password: creds.password },
      scope,
      log,
    }
  }

  /**
   * Ends the connections of a session (of one server, or of all): the logout, a new session id, a
   * changed password. `PoolManager.dropSession` for MySQL, and the same for every other engine.
   */
  async dropSession(sessionId: string, serverIndex?: number): Promise<void> {
    await this.#pools.dropSession(sessionId, serverIndex)
    for (const [key, login] of [...this.#logins]) {
      if (login.sessionId !== sessionId) continue
      if (serverIndex !== undefined && login.serverIndex !== serverIndex) continue
      this.#logins.delete(key)
      this.consoles.dropLogin(key)
      await this.#entry(login.serverIndex)
        .connector.dropLogin(key)
        .catch(() => {})
    }
  }

  /** Drops the connections of sessions that are gone (the session sweep). */
  async dropSessionsExcept(alive: (sessionId: string) => boolean | Promise<boolean>): Promise<void> {
    await this.#pools.dropSessionsExcept(alive)
    const ids = new Set([...this.#logins.values()].map((l) => l.sessionId))
    for (const id of ids) if (!id.startsWith('agent:') && !(await alive(id))) await this.dropSession(id)
    this.consoles.evictIdle()
  }

  async closeAll(): Promise<void> {
    this.consoles.closeAll()
    this.#logins.clear()
    for (const entry of this.#byId.values()) {
      // the MySQL pools are the PoolManager's, closed by its owner
      if (entry.neutral !== null) await entry.connector.closeAll().catch(() => {})
    }
  }
}
