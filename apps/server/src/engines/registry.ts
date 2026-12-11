import type { Executed } from '@bettermyadmin/contracts'
import type { ServerConfig as EngineServerConfig } from '@bettermyadmin/engine-api/server'
import { type MysqlEngineCore, mysqlEngineCore } from '@bettermyadmin/engine-mysql'
import { type AppConfig, type ServerConfig, getServer } from '../config.ts'
import type { Conn } from '../db/connection.ts'
import { MysqlConnector, type MysqlOpenRequest, loginKey, openConn } from '../db/connector.ts'
import type { Credentials, PoolManager } from '../db/pool-manager.ts'

/**
 * The engine of a configured server as far as phase 1 has built it: identity, connections and
 * capabilities (docs/architecture/18-multi-engine.md#phases). It becomes the whole `Engine` of
 * packages/engine-api when the catalogue, the data port and the type catalogue exist.
 */
export type ServerEngine = MysqlEngineCore

/**
 * The one selection point: `Servers[i].engine` → engine object. Nothing else in the server decides
 * by engine id.
 */
export class ServerEngines {
  readonly #cfg: AppConfig
  readonly #byId: ReadonlyMap<string, ServerEngine>

  constructor(cfg: AppConfig, pools: PoolManager) {
    this.#cfg = cfg
    this.#byId = new Map<string, ServerEngine>([['mysql', mysqlEngineCore(new MysqlConnector(pools))]])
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

  /** Servers[i] as an engine reads it: its settings by name, with its index and engine id. */
  server(serverIndex: number): EngineServerConfig {
    const s = this.configured(serverIndex)
    return { ...s, index: serverIndex, engine: s.engine }
  }

  /** The engine of a configured server. */
  of(serverIndex: number): ServerEngine {
    const id = this.server(serverIndex).engine
    const engine = this.#byId.get(id)
    if (engine === undefined) throw new Error(`Servers[${serverIndex}].engine: no engine "${id}"`)
    return engine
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
}
