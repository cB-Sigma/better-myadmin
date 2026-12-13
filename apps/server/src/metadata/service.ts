import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { defaults } from '@bettermyadmin/config'
import type { AcquiredControl, Conn } from '@bettermyadmin/engine-mysql'
import {
  ConfigStorage,
  LocalMetadataStore,
  type MetaConn,
  type MetaSessionState,
  Metadata,
  type MetadataSettings,
  type QueryOutcome,
  type RelationParameters,
  STORAGE_TABLE_DIRECTIVES,
  type StorageServer,
  applyUserPreferences,
  emptyRelationParameters,
  getUserFormFields,
} from '@bettermyadmin/metadata'
import { backquote, escapeMysqlWildcards, quoteString } from '@bettermyadmin/sql-gen'
import type { Context } from 'hono'
import { type AppConfig, type ServerConfig, getServer } from '../config.ts'
import type { ServerEnv } from '../routes/server.ts'
import type { SessionData } from '../session/store.ts'

// ---------------------------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------------------------

type StorageTables = Pick<StorageServer, 'pmadb' | (typeof STORAGE_TABLE_DIRECTIVES)[number]>

interface CachedRelation {
  params: RelationParameters
  /** `$cfg['Servers'][$i]` storage directives after ZeroConf filled them. */
  tables: StorageTables
}

interface ServerRelationCache {
  /** Valid for every request: storage found (or ruled out) without looking at the current db. */
  global?: CachedRelation
  /** ZeroConf found nothing in pmadb/`phpmyadmin`: the outcome depends on the request's db. */
  byDb?: Record<string, CachedRelation>
}

interface SessionMetadata {
  state: MetaSessionState
  relation: Record<string, ServerRelationCache>
}

function sessionMetadata(c: Context<ServerEnv>): SessionMetadata {
  const session = c.get('session')
  session.metadata ??= { state: {}, relation: {} }
  return session.metadata as unknown as SessionMetadata
}

/**
 * Forgets what the configuration storage cached for one server login (discovery, applied
 * preferences, recent/favorite and UI-preference lists): called on login and logout, so the storage
 * is discovered once per login (phpMyAdmin rediscovers on every request, X26).
 */
export function forgetServerMetadata(session: SessionData, serverIndex: number): void {
  const md = session.metadata as unknown as SessionMetadata | undefined
  if (md === undefined) return
  const s = String(serverIndex)
  delete md.relation[s]
  delete md.state.prefsCache?.[`server_${serverIndex}`]
  delete md.state.recentTables?.[s]
  delete md.state.favoriteTables?.[s]
  delete md.state.favoritesSynced?.[s]
  delete md.state.tableUiPrefs?.[s]
  if (Object.keys(session.servers).length === 0) delete md.state.userconfig
}

/** Forgets the cached storage discovery (after creating tables, or on logout). */
export function resetRelationCache(c: Context<ServerEnv>, serverIndex: number): void {
  delete sessionMetadata(c).relation[String(serverIndex)]
}

// ---------------------------------------------------------------------------------------------
// Local fallback store (DataDir/local-metadata.sqlite)
// ---------------------------------------------------------------------------------------------

const localStores = new Map<string, LocalMetadataStore>()

function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p
}

export function localStore(cfg: AppConfig): LocalMetadataStore | null {
  if (cfg.DataDir === '') return null
  const file =
    cfg.DataDir === ':memory:' ? ':memory:' : join(resolve(expandHome(cfg.DataDir)), 'local-metadata.sqlite')
  let store = localStores.get(file)
  if (store === undefined) {
    store = new LocalMetadataStore(file)
    localStores.set(file, store)
  }
  return store
}

// ---------------------------------------------------------------------------------------------
// The control link, opened on first use
// ---------------------------------------------------------------------------------------------

class LazyControl implements MetaConn {
  #acquired: AcquiredControl | null = null
  #opening: Promise<AcquiredControl> | null = null
  readonly #open: () => Promise<AcquiredControl>

  constructor(open: () => Promise<AcquiredControl>) {
    this.#open = open
  }

  async get(): Promise<AcquiredControl> {
    if (this.#acquired !== null) return this.#acquired
    // concurrent first uses open one link
    this.#opening ??= this.#open().then((a) => {
      this.#acquired = a
      return a
    })
    return this.#opening
  }

  get opened(): AcquiredControl | null {
    return this.#acquired
  }

  get lastError(): string {
    return this.#acquired?.conn.lastError ?? ''
  }

  get lastErrno(): number {
    return this.#acquired?.conn.lastErrno ?? 0
  }

  async query(sql: string): Promise<QueryOutcome> {
    return (await this.get()).conn.query(sql)
  }

  async tryQuery(sql: string): Promise<QueryOutcome | false> {
    return (await this.get()).conn.tryQuery(sql)
  }

  async selectDb(db: string): Promise<boolean> {
    return (await this.get()).conn.selectDb(db)
  }

  async tryMultiQuery(sql: string): Promise<boolean> {
    return (await this.get()).conn.tryMultiQuery(sql)
  }

  release(): void {
    this.#acquired?.conn.release()
  }
}

// ---------------------------------------------------------------------------------------------
// Per-request facade
// ---------------------------------------------------------------------------------------------

function storageServer(s: ServerConfig, user: string, tables?: StorageTables): StorageServer {
  const out = {
    user,
    pmadb: s.pmadb,
    MaxTableUiprefs: s.MaxTableUiprefs,
    DisableIS: s.DisableIS,
  } as StorageServer
  for (const d of STORAGE_TABLE_DIRECTIVES) out[d] = s[d]
  if (tables !== undefined) Object.assign(out, tables)
  return out
}

function snapshot(s: StorageServer): StorageTables {
  const out = { pmadb: s.pmadb } as StorageTables
  for (const d of STORAGE_TABLE_DIRECTIVES) out[d] = s[d]
  return out
}

export interface MetaRequestOptions {
  /** The request's current database (`Current::$database`, used by ZeroConf). */
  db?: string
}

/**
 * Everything a metadata route needs for one request: the storage discovery (cached per session,
 * phpMyAdmin redoes it per request), the repositories, the control link and the user link.
 */
/**
 * The stored `Server/*` preferences as the server settings take them: Server::setOnlyDb (a string, or
 * a list of strings; an empty list means '' = no restriction) and Server::setHideDb.
 */
function serverPrefsBlock(block: Record<string, unknown>): Partial<ServerConfig> {
  const out: Record<string, unknown> = { ...block }
  if ('only_db' in block) {
    const v = block.only_db
    const list = v !== null && typeof v === 'object' ? Object.values(v as object).map((x) => String(x)) : null
    out.only_db =
      v === null || v === undefined ? '' : list === null ? String(v) : list.length === 0 ? '' : list
  }
  if ('hide_db' in block)
    out.hide_db = block.hide_db === null || block.hide_db === undefined ? '' : String(block.hide_db)
  return out as Partial<ServerConfig>
}

export class MetaRequest {
  readonly c: Context<ServerEnv>
  readonly cfg: AppConfig
  readonly serverIndex: number
  readonly server: ServerConfig
  readonly user: string
  readonly currentDb: string
  readonly control: LazyControl
  /**
   * The server has a phpMyAdmin configuration storage to look for (a MySQL-family server). Every
   * other engine keeps what a person stores in the local store, or in the session without one.
   */
  readonly hasConfigStorage: boolean
  #userConn: Conn | null = null
  #userConnOpening: Promise<Conn> | null = null
  #storage: ConfigStorage | null = null
  #meta: Metadata | null = null
  #settings: AppConfig | null = null

  constructor(c: Context<ServerEnv>, opts: MetaRequestOptions = {}) {
    this.c = c
    const { pools, engines } = c.get('deps')
    // the configuration without user preferences (Config::$baseSettings)
    const cfg = (c.get('baseCfg') as AppConfig | undefined) ?? c.get('deps').cfg
    this.cfg = cfg
    this.serverIndex = c.get('serverIndex')
    const server = getServer(cfg, this.serverIndex)
    if (server === undefined) throw new Error('unknown server')
    this.server = server
    this.user = c.get('creds').user
    this.currentDb = opts.db ?? ''
    this.hasConfigStorage = engines.mysqlPages(this.serverIndex)
    const session = c.get('session')
    this.control = new LazyControl(() =>
      pools.control.acquire(session.id, this.serverIndex, c.get('creds'), c.get('executed')),
    )
  }

  get state(): MetaSessionState {
    return sessionMetadata(this.c).state
  }

  /** The user's own connection (DbTableExists, table status, columns). */
  async userConn(): Promise<Conn> {
    if (this.#userConn !== null) return this.#userConn
    // concurrent first uses take one connection
    this.#userConnOpening ??= (async () => {
      const { engines } = this.c.get('deps')
      const session = this.c.get('session')
      const conn = await engines.conn(
        session.id,
        this.serverIndex,
        this.c.get('creds'),
        this.c.get('executed'),
        undefined,
        this.c.get('language').mysqlLocale,
      )
      this.#userConn = conn
      return conn
    })()
    return this.#userConnOpening
  }

  /** Relation::initRelationParamsCache + getRelationParameters, cached in the session. */
  async storage(): Promise<ConfigStorage> {
    if (this.#storage !== null) return this.#storage
    // A server of the engine-neutral pages has no configuration storage (it is tables of a MySQL
    // server, reached over a MySQL control link): nothing is looked for, and what is kept per user
    // goes to the local store or the session.
    if (!this.c.get('deps').engines.mysqlPages(this.serverIndex)) {
      this.#storage = new ConfigStorage(
        this.control,
        { ...storageServer(this.server, this.user), pmadb: '' },
        emptyRelationParameters(this.user),
      )
      return this.#storage
    }
    const all = sessionMetadata(this.c).relation
    all[String(this.serverIndex)] ??= {}
    const cache = all[String(this.serverIndex)] as ServerRelationCache
    const hit = cache.global ?? cache.byDb?.[this.currentDb]
    if (hit !== undefined) {
      this.#storage = new ConfigStorage(
        this.control,
        storageServer(this.server, this.user, hit.tables),
        hit.params,
      )
      return this.#storage
    }
    const s = storageServer(this.server, this.user)
    const storage = new ConfigStorage(this.control, s)
    // Relation::initRelationParamsCache, split to know whether the current db mattered
    await storage.fixPmaTables(s.pmadb !== '' ? s.pmadb : 'phpmyadmin', false)
    const global = s.pmadb !== ''
    if (!global) await storage.fixPmaTables(this.currentDb, false)
    const params = await storage.getRelationParameters()
    const entry: CachedRelation = { params, tables: snapshot(s) }
    if (global) cache.global = entry
    else {
      cache.byDb ??= {}
      cache.byDb[this.currentDb] = entry
    }
    this.#storage = storage
    return storage
  }

  /** Stores the storage state after a create action changed it. */
  async refreshStorage(): Promise<ConfigStorage> {
    resetRelationCache(this.c, this.serverIndex)
    this.#storage = null
    this.#meta = null
    return this.storage()
  }

  async relationParameters(): Promise<RelationParameters> {
    // nothing is looked for on a server that cannot have the tables: no control link is opened
    if (!this.hasConfigStorage) return emptyRelationParameters(this.user)
    return (await this.storage()).getRelationParameters()
  }

  async meta(): Promise<Metadata> {
    if (this.#meta !== null) return this.#meta
    const rp = await this.relationParameters()
    const settings = await this.settings()
    const local = localStore(this.cfg)
    const session = this.c.get('session')
    session.sqlHistory ??= []
    const ms: MetadataSettings = {
      AllowSharedBookmarks: settings.AllowSharedBookmarks,
      QueryHistoryDB: settings.QueryHistoryDB,
      QueryHistoryMax: settings.QueryHistoryMax,
      MaxCharactersInDisplayedSQL: settings.MaxCharactersInDisplayedSQL,
      NumRecentTables: settings.NumRecentTables,
      NumFavoriteTables: settings.NumFavoriteTables,
      MaxTableUiprefs: this.server.MaxTableUiprefs,
      DisableIS: this.server.DisableIS,
    }
    this.#meta = new Metadata({
      control: rp.db === null ? null : this.control,
      relationParameters: rp,
      local: local?.driver(this.serverIndex) ?? null,
      settings: ms,
      serverIndex: this.serverIndex,
      user: this.user,
      state: this.state,
      sqlHistory: session.sqlHistory,
      tableExists: (db, table) => this.tableExists(db, table),
    })
    return this.#meta
  }

  /**
   * The configuration with the user's preferences applied (cached per session and server).
   * pma: src/Config/UserPreferencesHandler.php::loadUserPreferences
   */
  async settings(): Promise<AppConfig> {
    if (this.#settings !== null) return this.#settings
    this.#settings = mergeSettings(this.cfg, (await this.appliedPrefs()).userprefs)
    return this.#settings
  }

  /**
   * `$_SESSION['cache']['server_N']['userprefs']`: UserPreferences::apply of the stored map (with
   * `Server`, `lang`, `ThemeDefault`, `2fa`), loaded once per session and server.
   */
  async appliedPrefs(): Promise<{ userprefs: Record<string, unknown>; type: string }> {
    const state = this.state
    const key = `server_${this.serverIndex}`
    state.prefsCache ??= {}
    let cached = state.prefsCache[key]
    if (cached === undefined) {
      // UserPreferences::load needs the storage discovery but not the settings: no recursion
      const rp = await this.relationParameters()
      const local = localStore(this.cfg)
      const m = new Metadata({
        control: rp.db === null ? null : this.control,
        relationParameters: rp,
        local: local?.driver(this.serverIndex) ?? null,
        settings: { ...this.cfg, MaxTableUiprefs: 0, DisableIS: this.server.DisableIS },
        serverIndex: this.serverIndex,
        user: this.user,
        state,
        sqlHistory: [],
        tableExists: async () => false,
      })
      const prefs = await m.userPreferences().load()
      cached = {
        userprefs: applyUserPreferences(
          prefs.config_data,
          getUserFormFields(this.cfg.UserprefsDeveloperTab),
          this.cfg.UserprefsDisallow,
        ),
        type: prefs.type,
        configMtime: 0,
      }
      state.prefsCache[key] = cached
    }
    return cached
  }

  /**
   * Config::$settings: the configuration with the preferences applied, the `Server/*` block merged
   * into the selected server (UserPreferencesHandler::loadUserPreferences). The base itself when
   * nothing is stored.
   */
  async effectiveConfig(): Promise<AppConfig> {
    const { userprefs } = await this.appliedPrefs()
    if (Object.keys(userprefs).length === 0) return this.cfg
    const merged = await this.settings()
    const block = userprefs.Server
    if (block === null || typeof block !== 'object') return merged
    const servers = merged.Servers as Record<string, ServerConfig>
    return {
      ...merged,
      Servers: {
        ...servers,
        [String(this.serverIndex)]: { ...this.server, ...serverPrefsBlock(block as Record<string, unknown>) },
      },
    } as AppConfig
  }

  /** After a save: drop the cached preferences of this request and of the session. */
  forgetPrefs(): void {
    this.#settings = null
    this.#meta = null
    const st = this.state
    if (st.prefsCache !== undefined) delete st.prefsCache[`server_${this.serverIndex}`]
  }

  /** DbTableExists::hasTable (user link). */
  async tableExists(db: string, table: string): Promise<boolean> {
    // the lists of tables of the MySQL pages: another engine's pages keep their own (engine-marks.ts)
    if (!this.hasConfigStorage) return false
    const conn = await this.userConn()
    // SHOW TABLES reads only metadata, so a view whose definition is broken still counts
    try {
      const shown = await conn.query(
        `SHOW TABLES FROM ${backquote(db)} LIKE ${quoteString(escapeMysqlWildcards(table))};`,
        'table.exists.show',
      )
      if (shown.resultSets[0]?.rows.length === 1) return true
    } catch {
      // fall through to the SELECT, as tryQuery does
    }
    // SHOW TABLES doesn't show temporary tables, so try a SELECT
    try {
      await conn.query(`SELECT 1 FROM ${backquote(db)}.${backquote(table)} LIMIT 1;`, 'table.exists')
      return true
    } catch {
      return false
    }
  }

  close(): void {
    this.control.release()
    this.#userConn?.release()
  }
}

/** array_replace_recursive($cfg, $prefs) for plain objects; lists are replaced key by key like PHP. */
export function mergeSettings(cfg: AppConfig, prefs: Record<string, unknown>): AppConfig {
  const merge = (a: unknown, b: unknown): unknown => {
    if (b === null || typeof b !== 'object' || a === null || typeof a !== 'object') return b
    const out: Record<string, unknown> = Array.isArray(a) ? { ...a } : { ...(a as Record<string, unknown>) }
    for (const [k, v] of Object.entries(b as Record<string, unknown>)) out[k] = merge(out[k], v)
    return Array.isArray(a) ? Object.values(out) : out
  }
  const { Server: _server, Servers: _servers, lang: _lang, '2fa': _tfa, ...rest } = prefs
  return merge(cfg, rest) as AppConfig
}

export async function withMeta<T>(
  c: Context<ServerEnv>,
  opts: MetaRequestOptions,
  fn: (m: MetaRequest) => Promise<T>,
): Promise<T> {
  const m = new MetaRequest(c, opts)
  try {
    return await fn(m)
  } finally {
    m.close()
  }
}

/** phpMyAdmin default of a preference path (`Core::arrayRead($path, $defaultSettings)`). */
export function defaultOfPath(path: string): unknown {
  let a: unknown = defaults
  for (const k of path.split('/')) {
    if (a === null || typeof a !== 'object' || !(k in (a as object))) return null
    a = (a as Record<string, unknown>)[k]
  }
  return a
}
