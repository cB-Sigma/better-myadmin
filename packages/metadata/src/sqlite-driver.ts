import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  BookmarkBackend,
  BookmarkRow,
  HistoryBackend,
  HistoryRow,
  MetadataDriver,
  RecentFavoriteBackend,
  SaveResult,
  UiPrefsBackend,
  UserConfigBackend,
} from './driver.ts'
import { LocalSharedStore, SHARED_SCHEMA } from './local-shared.ts'

/**
 * The per-user pmadb tables with the same shapes, plus a `server` column: one row set per
 * (server index, MySQL user). Relational metadata (relation, table_info, column_info, tracking,
 * navigationhiding, ...) is deliberately absent: it describes the database and must be shared.
 * docs/architecture/06-data-and-metadata-model.md#local-fallback-store-new
 */
const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS bookmark (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server INTEGER NOT NULL,
  dbase TEXT NOT NULL DEFAULT '',
  user TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT '' COLLATE NOCASE,
  query TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server INTEGER NOT NULL,
  username TEXT NOT NULL DEFAULT '',
  db TEXT NOT NULL DEFAULT '',
  "table" TEXT NOT NULL DEFAULT '',
  timevalue TEXT NOT NULL,
  sqlquery TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS history_username ON history (server, username, db, "table", timevalue);
CREATE TABLE IF NOT EXISTS recent (
  server INTEGER NOT NULL,
  username TEXT NOT NULL,
  tables TEXT NOT NULL,
  PRIMARY KEY (server, username)
);
CREATE TABLE IF NOT EXISTS favorite (
  server INTEGER NOT NULL,
  username TEXT NOT NULL,
  tables TEXT NOT NULL,
  PRIMARY KEY (server, username)
);
CREATE TABLE IF NOT EXISTS table_uiprefs (
  server INTEGER NOT NULL,
  username TEXT NOT NULL,
  db_name TEXT NOT NULL,
  table_name TEXT NOT NULL,
  prefs TEXT NOT NULL,
  last_update TEXT NOT NULL,
  PRIMARY KEY (server, username, db_name, table_name)
);
CREATE TABLE IF NOT EXISTS userconfig (
  server INTEGER NOT NULL,
  username TEXT NOT NULL,
  timevalue INTEGER NOT NULL,
  config_data TEXT NOT NULL,
  PRIMARY KEY (server, username)
);
CREATE TABLE IF NOT EXISTS designer_settings (
  server INTEGER NOT NULL,
  username TEXT NOT NULL,
  settings_data TEXT NOT NULL,
  PRIMARY KEY (server, username)
);
CREATE TABLE IF NOT EXISTS export_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server INTEGER NOT NULL,
  username TEXT NOT NULL,
  export_type TEXT NOT NULL,
  template_name TEXT NOT NULL,
  template_data TEXT NOT NULL,
  UNIQUE (server, username, export_type, template_name)
);
CREATE TABLE IF NOT EXISTS savedsearches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server INTEGER NOT NULL,
  username TEXT NOT NULL DEFAULT '',
  db_name TEXT NOT NULL DEFAULT '',
  search_name TEXT NOT NULL DEFAULT '',
  search_data TEXT NOT NULL,
  UNIQUE (server, username, db_name, search_name)
);
CREATE TABLE IF NOT EXISTS saved_pages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server INTEGER NOT NULL,
  username TEXT NOT NULL,
  kind TEXT NOT NULL,
  scope TEXT NOT NULL,
  name TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (server, username, kind, scope, name)
);
CREATE TABLE IF NOT EXISTS relation_suggestions (
  server INTEGER NOT NULL,
  username TEXT NOT NULL,
  db_name TEXT NOT NULL,
  computed_at INTEGER,
  data TEXT,
  rejected TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (server, username, db_name)
);
`

const pad = (n: number) => String(n).padStart(2, '0')
/** MySQL `NOW()` text in the process time zone. */
function now(d = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

type SqlRow = Record<string, unknown>

export interface SavedPage {
  id: number
  kind: string
  scope: string
  name: string
  data: string
}
const s = (v: unknown) => (v === null || v === undefined ? '' : String(v))

/** Opened once per process; every (server, user) pair shares the file. */
export class LocalMetadataStore {
  readonly file: string
  #db: DatabaseSync | null = null
  /** Monotonic clock for rows written within the same second (history purge, uiprefs eviction). */
  #seq = 0

  constructor(file: string) {
    this.file = file
  }

  /** Opened on first use, so a server that never needs the fallback never creates the file. */
  get db(): DatabaseSync {
    if (this.#db === null) {
      if (this.file !== ':memory:') mkdirSync(dirname(this.file), { recursive: true })
      this.#db = new DatabaseSync(this.file)
      this.#db.exec(SCHEMA)
      this.#db.exec(SHARED_SCHEMA)
    }
    return this.#db
  }

  driver(server: number): SqliteDriver {
    return new SqliteDriver(this, server)
  }

  /** What is kept about the databases of a server rather than about a person (local-shared.ts). */
  shared(server: number): LocalSharedStore {
    return new LocalSharedStore(this, server)
  }

  nextSeq(): number {
    this.#seq += 1
    return this.#seq
  }

  close(): void {
    this.#db?.close()
    this.#db = null
  }

  /**
   * Pages a user saved on a page of this application that keeps named layouts (the Designer of the
   * engine-neutral pages): `kind` says whose they are, `scope` what they are of (a database).
   * BetterMyAdmin-only and per user; phpMyAdmin's pdf pages stay in its configuration storage.
   */
  savedPages(
    server: number,
    username: string,
    kind: string,
    scope: string,
  ): Array<{ id: number; name: string }> {
    const rows = this.db
      .prepare(
        'SELECT id, name FROM saved_pages WHERE server = ? AND username = ? AND kind = ? AND scope = ? ORDER BY name, id',
      )
      .all(server, username, kind, scope) as SqlRow[]
    return rows.map((r) => ({ id: Number(r.id), name: s(r.name) }))
  }

  savedPage(server: number, username: string, id: number): SavedPage | null {
    const r = this.db
      .prepare(
        'SELECT id, kind, scope, name, data FROM saved_pages WHERE server = ? AND username = ? AND id = ?',
      )
      .get(server, username, id) as SqlRow | undefined
    if (r === undefined) return null
    return { id: Number(r.id), kind: s(r.kind), scope: s(r.scope), name: s(r.name), data: s(r.data) }
  }

  /**
   * Stores a page: `id` null makes a new one. null when another page of the scope has the name, or
   * when there is no page `id` of this user.
   */
  putSavedPage(
    server: number,
    username: string,
    page: { id: number | null; kind: string; scope: string; name: string; data: string },
  ): number | null {
    const taken = this.db
      .prepare(
        'SELECT id FROM saved_pages WHERE server = ? AND username = ? AND kind = ? AND scope = ? AND name = ?',
      )
      .get(server, username, page.kind, page.scope, page.name) as SqlRow | undefined
    if (taken !== undefined && Number(taken.id) !== page.id) return null
    if (page.id === null) {
      const r = this.db
        .prepare(
          'INSERT INTO saved_pages (server, username, kind, scope, name, data, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(server, username, page.kind, page.scope, page.name, page.data, Date.now())
      return Number(r.lastInsertRowid)
    }
    const r = this.db
      .prepare(
        'UPDATE saved_pages SET name = ?, data = ?, updated_at = ? WHERE server = ? AND username = ? AND id = ? AND kind = ? AND scope = ?',
      )
      .run(page.name, page.data, Date.now(), server, username, page.id, page.kind, page.scope)
    return Number(r.changes) === 0 ? null : page.id
  }

  deleteSavedPage(server: number, username: string, id: number): boolean {
    const r = this.db
      .prepare('DELETE FROM saved_pages WHERE server = ? AND username = ? AND id = ?')
      .run(server, username, id)
    return Number(r.changes) > 0
  }

  /**
   * The suggested relations of a database as one user sees it (BetterMyAdmin-only, X66): a cache of
   * what apps/server/src/database/relation-suggestions.ts computed, and the suggestions the user
   * rejected. Not phpMyAdmin metadata: it never goes to the configuration storage.
   */
  suggestions(
    server: number,
    username: string,
    db: string,
  ): { computedAt: number | null; data: string | null; rejected: string[] } | null {
    const r = this.db
      .prepare(
        'SELECT computed_at, data, rejected FROM relation_suggestions WHERE server = ? AND username = ? AND db_name = ?',
      )
      .get(server, username, db) as SqlRow | undefined
    if (r === undefined) return null
    let rejected: string[] = []
    try {
      const v: unknown = JSON.parse(s(r.rejected))
      if (Array.isArray(v)) rejected = v.filter((x): x is string => typeof x === 'string')
    } catch {
      // an unreadable list is an empty one
    }
    return {
      computedAt: r.computed_at === null || r.computed_at === undefined ? null : Number(r.computed_at),
      data: r.data === null || r.data === undefined ? null : s(r.data),
      rejected,
    }
  }

  putSuggestions(server: number, username: string, db: string, computedAt: number, data: string): void {
    this.db
      .prepare(
        `INSERT INTO relation_suggestions (server, username, db_name, computed_at, data) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (server, username, db_name) DO UPDATE SET computed_at = excluded.computed_at, data = excluded.data`,
      )
      .run(server, username, db, computedAt, data)
  }

  putRejectedSuggestions(server: number, username: string, db: string, rejected: readonly string[]): void {
    this.db
      .prepare(
        `INSERT INTO relation_suggestions (server, username, db_name, rejected) VALUES (?, ?, ?, ?)
         ON CONFLICT (server, username, db_name) DO UPDATE SET rejected = excluded.rejected`,
      )
      .run(server, username, db, JSON.stringify(rejected))
  }
}

class SqliteBookmarks implements BookmarkBackend {
  constructor(
    readonly store: LocalMetadataStore,
    readonly server: number,
  ) {}

  get db(): DatabaseSync {
    return this.store.db
  }

  #row(r: SqlRow): BookmarkRow {
    return { id: Number(r.id), dbase: s(r.dbase), user: s(r.user), label: s(r.label), query: s(r.query) }
  }

  async list(user: string, db: string | false, exactUserMatch: boolean): Promise<BookmarkRow[]> {
    const args: Array<string | number> = [this.server, user]
    let sql = `SELECT * FROM bookmark WHERE server = ? AND (user = ?${exactUserMatch ? '' : " OR user = ''"})`
    if (db !== false) {
      sql += ' AND dbase = ?'
      args.push(db)
    }
    sql += ' ORDER BY label ASC'
    return (this.db.prepare(sql).all(...args) as SqlRow[]).map((r) => this.#row(r))
  }

  async get(user: string | null, id: number, exactUserMatch: boolean): Promise<BookmarkRow | null> {
    const args: Array<string | number> = [this.server, id]
    let sql = 'SELECT * FROM bookmark WHERE server = ? AND id = ?'
    if (user !== null) {
      sql += ` AND (user = ?${exactUserMatch ? '' : " OR user = ''"})`
      args.push(user)
    }
    const r = this.db.prepare(`${sql} LIMIT 1`).get(...args) as SqlRow | undefined
    return r === undefined ? null : this.#row(r)
  }

  async getByLabel(user: string, db: string, label: string): Promise<BookmarkRow | null> {
    const r = this.db
      .prepare('SELECT * FROM bookmark WHERE server = ? AND label = ? AND dbase = ? AND user = ? LIMIT 1')
      .get(this.server, label, db, user) as SqlRow | undefined
    return r === undefined ? null : this.#row(r)
  }

  async insert(b: Omit<BookmarkRow, 'id'>): Promise<boolean> {
    this.db
      .prepare('INSERT INTO bookmark (server, dbase, user, query, label) VALUES (?, ?, ?, ?, ?)')
      .run(this.server, b.dbase, b.user, b.query, b.label)
    return true
  }

  async delete(id: number): Promise<boolean> {
    this.db.prepare('DELETE FROM bookmark WHERE server = ? AND id = ?').run(this.server, id)
    return true
  }
}

class SqliteHistory implements HistoryBackend {
  constructor(
    readonly store: LocalMetadataStore,
    readonly server: number,
  ) {}

  get db(): DatabaseSync {
    return this.store.db
  }

  async add(username: string, db: string, table: string, sqlquery: string, max: number): Promise<void> {
    this.db
      .prepare(
        'INSERT INTO history (server, username, db, "table", timevalue, sqlquery) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(this.server, username, db, table, now(), sqlquery)
    // History::purgeHistory, by id instead of timevalue (same result without second ties)
    const cut = this.db
      .prepare('SELECT id FROM history WHERE server = ? AND username = ? ORDER BY id DESC LIMIT ?, 1')
      .get(this.server, username, max) as SqlRow | undefined
    if (cut !== undefined) {
      this.db
        .prepare('DELETE FROM history WHERE server = ? AND username = ? AND id <= ?')
        .run(this.server, username, Number(cut.id))
    }
  }

  async list(username: string): Promise<HistoryRow[]> {
    return (
      this.db
        .prepare(
          'SELECT db, "table", sqlquery, timevalue FROM history WHERE server = ? AND username = ? ORDER BY id DESC',
        )
        .all(this.server, username) as SqlRow[]
    ).map((r) => ({ db: s(r.db), table: s(r.table), sqlquery: s(r.sqlquery), timevalue: s(r.timevalue) }))
  }
}

class SqliteRecentFavorite implements RecentFavoriteBackend {
  constructor(
    readonly store: LocalMetadataStore,
    readonly server: number,
    readonly table: 'recent' | 'favorite',
  ) {}

  get db(): DatabaseSync {
    return this.store.db
  }

  async read(username: string): Promise<string | null> {
    const r = this.db
      .prepare(`SELECT tables FROM ${this.table} WHERE server = ? AND username = ?`)
      .get(this.server, username) as SqlRow | undefined
    return r === undefined ? null : s(r.tables)
  }

  async write(username: string, json: string): Promise<SaveResult> {
    this.db
      .prepare(`REPLACE INTO ${this.table} (server, username, tables) VALUES (?, ?, ?)`)
      .run(this.server, username, json)
    return true
  }
}

class SqliteUiPrefs implements UiPrefsBackend {
  constructor(
    readonly store: LocalMetadataStore,
    readonly server: number,
  ) {}

  async read(username: string, db: string, table: string): Promise<string | null> {
    const r = this.store.db
      .prepare(
        'SELECT prefs FROM table_uiprefs WHERE server = ? AND username = ? AND db_name = ? AND table_name = ?',
      )
      .get(this.server, username, db, table) as SqlRow | undefined
    return r === undefined ? null : s(r.prefs)
  }

  async write(
    username: string,
    db: string,
    table: string,
    json: string,
    maxRows: number,
  ): Promise<SaveResult> {
    const stamp = `${now()}#${String(this.store.nextSeq()).padStart(12, '0')}`
    const d = this.store.db
    d.prepare(
      'REPLACE INTO table_uiprefs (server, username, db_name, table_name, prefs, last_update) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(this.server, username, db, table, json, stamp)
    const count = Number(
      (d.prepare('SELECT COUNT(*) AS n FROM table_uiprefs WHERE server = ?').get(this.server) as SqlRow).n,
    )
    if (count > maxRows) {
      d.prepare(
        'DELETE FROM table_uiprefs WHERE rowid IN (SELECT rowid FROM table_uiprefs WHERE server = ? ORDER BY last_update ASC LIMIT ?)',
      ).run(this.server, count - maxRows)
    }
    return true
  }
}

class SqliteUserConfig implements UserConfigBackend {
  constructor(
    readonly store: LocalMetadataStore,
    readonly server: number,
  ) {}

  get db(): DatabaseSync {
    return this.store.db
  }

  async load(username: string): Promise<{ configData: string; ts: number } | null> {
    const r = this.db
      .prepare('SELECT config_data, timevalue FROM userconfig WHERE server = ? AND username = ?')
      .get(this.server, username) as SqlRow | undefined
    return r === undefined ? null : { configData: s(r.config_data), ts: Number(r.timevalue) }
  }

  async save(username: string, json: string): Promise<SaveResult> {
    this.db
      .prepare('REPLACE INTO userconfig (server, username, timevalue, config_data) VALUES (?, ?, ?, ?)')
      .run(this.server, username, Math.floor(Date.now() / 1000), json)
    return true
  }
}

export class SqliteDriver implements MetadataDriver {
  readonly kind = 'local' as const
  readonly bookmarks: BookmarkBackend
  readonly history: HistoryBackend
  readonly recent: RecentFavoriteBackend
  readonly favorite: RecentFavoriteBackend
  readonly uiPrefs: UiPrefsBackend
  readonly userConfig: UserConfigBackend
  readonly navigationHiding = null

  constructor(store: LocalMetadataStore, server: number) {
    this.bookmarks = new SqliteBookmarks(store, server)
    this.history = new SqliteHistory(store, server)
    this.recent = new SqliteRecentFavorite(store, server, 'recent')
    this.favorite = new SqliteRecentFavorite(store, server, 'favorite')
    this.uiPrefs = new SqliteUiPrefs(store, server)
    this.userConfig = new SqliteUserConfig(store, server)
  }
}
