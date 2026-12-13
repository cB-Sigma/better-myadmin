import type { Executed } from '@bettermyadmin/contracts'
import type { EngineDescriptor } from '@bettermyadmin/engine-api'
import type {
  Connector,
  Engine,
  ServerConfig as EngineServerConfig,
  OpenRequest,
  Scope,
  Session,
  StatementLog,
} from '@bettermyadmin/engine-api/server'
import { createMssqlEngine } from '@bettermyadmin/engine-mssql'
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
import { createPostgresqlEngine } from '@bettermyadmin/engine-postgresql'
import { createSqliteEngine } from '@bettermyadmin/engine-sqlite'
import { type AppConfig, type ServerConfig, getServer } from '../config.ts'
import { ConsoleSessions } from './console-sessions.ts'
import { mysqlNeutralEngine } from './mysql-neutral.ts'
import { TransferSlots } from './transfer-slots.ts'

/**
 * The engine of a MySQL-family server as far as phase 1 has built it: identity, connections and
 * capabilities (docs/architecture/18-multi-engine.md#phases). It becomes the whole `Engine` of
 * packages/engine-api when the catalogue, the data port and the type catalogue exist.
 */
export type ServerEngine = MysqlEngineCore

interface Entry {
  descriptor: EngineDescriptor
  connector: Connector
  /** The phpMyAdmin-ported MySQL page services serve this engine's servers (their login, pools and routes). */
  mysqlPages: boolean
  /**
   * The whole engine behind the engine-neutral API. With `mysqlPages` it answers only for the
   * servers that ask for it (`Servers[i].neutral_api`).
   */
  neutral: Engine
}

/** How long the pools of an agent login are kept after its last request. */
const AGENT_IDLE_MS = 10 * 60_000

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
 * A sign-on's settings for the login (`PMA_single_signon_cfgupdate`) without the files a SQLite
 * server offers: which files may be opened is the configuration's alone, never a login's.
 */
function withoutFileRules(overrides: Record<string, unknown>): Record<string, unknown> {
  const { sqlite_files: _f, sqlite_directories: _d, ...rest } = overrides
  return rest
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
  /**
   * The agent API's logins on those engines (`agent:…`): no session ends them, so each is dropped
   * once no request has used it for a while. `active`: the requests using it right now.
   */
  readonly #agents = new Map<string, { active: number; used: number }>()
  /** The sticky sessions of console tabs (capability `query.session`). */
  readonly consoles: ConsoleSessions
  /** The connections of downloads and imports, bounded per login and for the process. */
  readonly transfers = new TransferSlots()

  constructor(cfg: AppConfig, pools: PoolManager) {
    this.#cfg = cfg
    this.#pools = pools
    this.#mysql = mysqlEngineCore(new MysqlConnector(pools))
    const postgresql = createPostgresqlEngine()
    const mssql = createMssqlEngine()
    const sqlite = createSqliteEngine()
    this.#byId = new Map<string, Entry>([
      [
        'mysql',
        {
          descriptor: this.#mysql.descriptor,
          connector: this.#mysql.connector,
          mysqlPages: true,
          // the same connector: one set of pools per login, whichever API a request calls
          neutral: mysqlNeutralEngine(this.#mysql.connector, pools.host),
        },
      ],
      [
        'postgresql',
        {
          descriptor: postgresql.descriptor,
          connector: postgresql.connector,
          mysqlPages: false,
          neutral: postgresql,
        },
      ],
      [
        'mssql',
        {
          descriptor: mssql.descriptor,
          connector: mssql.connector,
          mysqlPages: false,
          neutral: mssql,
        },
      ],
      [
        'sqlite',
        {
          descriptor: sqlite.descriptor,
          connector: sqlite.connector,
          mysqlPages: false,
          neutral: sqlite,
        },
      ],
    ])
    this.consoles = new ConsoleSessions({
      idleMs: cfg.ConsoleIdleTimeout * 1000,
      openIdleMs: cfg.ConsoleTransactionIdleTimeout * 1000,
    })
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
    if (this.#entry(serverIndex).mysqlPages) return base
    return {
      ...base,
      ...withoutFileRules(creds?.overrides ?? {}),
      ...(creds?.host !== undefined ? { host: creds.host } : {}),
      ...(creds?.port !== undefined ? { port: String(creds.port) } : {}),
      ssl_mode: sslMode(s),
      index: serverIndex,
      engine: s.engine,
    }
  }

  /** The MySQL-family engine of a configured server; throws for a server of another engine. */
  of(serverIndex: number): ServerEngine {
    if (!this.#entry(serverIndex).mysqlPages)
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
   * Is the server served by the phpMyAdmin-ported MySQL page services: their login and probe, the
   * user preferences and tracker of the configuration storage, the agent API and every MySQL route
   * (each request of those goes through `conn`)? True for every MySQL-family server, whether or not
   * the engine-neutral API answers for it too.
   */
  mysqlPages(serverIndex: number): boolean {
    return this.#entry(serverIndex).mysqlPages
  }

  /**
   * The whole engine of a server the engine-neutral API answers for; null for a server it does not:
   * a MySQL-family server that has not asked for it (`Servers[i].neutral_api`), whose requests all
   * go on to the MySQL page services.
   */
  neutral(serverIndex: number): Engine | null {
    const entry = this.#entry(serverIndex)
    if (entry.mysqlPages && !this.configured(serverIndex).neutral_api) return null
    return entry.neutral
  }

  /**
   * Whether the server's engine checks a name and password (`'credentials'`) or has no accounts
   * (`'none'`: who may open it is BetterMyAdmin's sign-on or configuration alone).
   */
  authentication(serverIndex: number): 'credentials' | 'none' {
    return this.#entry(serverIndex).descriptor.authentication ?? 'credentials'
  }

  /** The account names `AllowRoot = false` refuses before connecting. */
  rootAccounts(serverIndex: number): readonly string[] {
    return this.#entry(serverIndex).descriptor.rootAccounts ?? []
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
    locale?: string,
  ): OpenRequest {
    const key = loginKey(sessionId, serverIndex)
    this.#logins.set(key, { sessionId, serverIndex })
    return {
      // the language of the request: the MySQL connection layer names a login's link by it
      ...(locale !== undefined && this.#entry(serverIndex).mysqlPages ? { locale } : {}),
      loginKey: key,
      server: this.server(serverIndex, creds),
      // an engine without accounts decides itself what the person may use: it is told who they are
      ...(this.authentication(serverIndex) === 'none'
        ? {
            person: {
              user: creds.user,
              ...(creds.person?.email !== undefined ? { email: creds.person.email } : {}),
              groups: [...(creds.person?.groups ?? [])],
            },
          }
        : {}),
      // the MySQL connection layer reads the login's own settings (its collation, the server it
      // named) from the credentials: without them the request would not be the login's pool's
      creds: this.#entry(serverIndex).mysqlPages ? creds : { user: creds.user, password: creds.password },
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
      await this.consoles.dropLogin(key)
      await this.#entry(login.serverIndex)
        .connector.dropLogin(key)
        .catch(() => {})
    }
  }

  /**
   * A request of the agent API uses the pools of its credential set (`agent:…`) from now until the
   * function this returns is called: they are not dropped as idle meanwhile.
   */
  agentInUse(poolId: string, now: number = Date.now()): () => void {
    const entry = this.#agents.get(poolId) ?? { active: 0, used: now }
    entry.active++
    entry.used = now
    this.#agents.set(poolId, entry)
    let done = false
    return () => {
      if (done) return
      done = true
      entry.active--
      entry.used = Date.now()
    }
  }

  /** Drops the pools of agent logins that no request has used for `idleMs`. */
  async dropIdleAgents(idleMs: number = AGENT_IDLE_MS, now: number = Date.now()): Promise<void> {
    for (const [poolId, entry] of [...this.#agents]) {
      if (entry.active > 0 || now - entry.used < idleMs) continue
      this.#agents.delete(poolId)
      await this.dropSession(poolId)
    }
  }

  /** Drops the connections of sessions that are gone (the session sweep). */
  async dropSessionsExcept(alive: (sessionId: string) => boolean | Promise<boolean>): Promise<void> {
    await this.#pools.dropSessionsExcept(alive)
    const ids = new Set([...this.#logins.values()].map((l) => l.sessionId))
    // the agent API's logins belong to no session: they go when idle
    for (const id of ids) if (!id.startsWith('agent:') && !(await alive(id))) await this.dropSession(id)
    await this.dropIdleAgents()
    this.consoles.evictIdle()
  }

  async closeAll(): Promise<void> {
    this.consoles.closeAll()
    this.#logins.clear()
    this.#agents.clear()
    for (const entry of this.#byId.values()) {
      // the MySQL pools are the PoolManager's, closed by its owner
      if (!entry.mysqlPages) await entry.connector.closeAll().catch(() => {})
    }
  }
}
