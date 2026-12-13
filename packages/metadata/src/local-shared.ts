import type { LocalMetadataStore } from './sqlite-driver.ts'

/**
 * What the local store keeps about a database rather than about a person, for the servers that
 * have no phpMyAdmin configuration storage (every engine but MySQL): the central list of columns,
 * the display and input transformations of columns, and the tracking versions of tables with
 * their logs. One row set per configured server; the routes decide who may read and write them
 * (docs/architecture/22-configuration-store.md).
 *
 * A record container is named by its database and by the names below it (`["public","orders"]`
 * for an engine with schemas, `["orders"]` for one without), whatever its kind: a name is taken
 * once in its namespace.
 */
export const SHARED_SCHEMA = `
CREATE TABLE IF NOT EXISTS central_columns (
  server INTEGER NOT NULL,
  db_name TEXT NOT NULL,
  col_name TEXT NOT NULL,
  col_type TEXT NOT NULL DEFAULT '',
  col_nullable INTEGER NOT NULL DEFAULT 0,
  col_default TEXT,
  col_collation TEXT NOT NULL DEFAULT '',
  col_extra TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (server, db_name, col_name)
);
CREATE TABLE IF NOT EXISTS column_transformations (
  server INTEGER NOT NULL,
  db_name TEXT NOT NULL,
  container TEXT NOT NULL,
  column_name TEXT NOT NULL,
  mimetype TEXT NOT NULL DEFAULT '',
  transformation TEXT NOT NULL DEFAULT '',
  transformation_options TEXT NOT NULL DEFAULT '',
  input_transformation TEXT NOT NULL DEFAULT '',
  input_transformation_options TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (server, db_name, container, column_name)
);
CREATE TABLE IF NOT EXISTS tracking_versions (
  server INTEGER NOT NULL,
  db_name TEXT NOT NULL,
  container TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  snapshot TEXT NOT NULL DEFAULT '',
  definition TEXT NOT NULL DEFAULT '',
  track_structure INTEGER NOT NULL DEFAULT 1,
  track_data INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (server, db_name, container, version)
);
CREATE TABLE IF NOT EXISTS tracking_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server INTEGER NOT NULL,
  db_name TEXT NOT NULL,
  container TEXT NOT NULL,
  version INTEGER NOT NULL,
  kind TEXT NOT NULL,
  at TEXT NOT NULL,
  username TEXT NOT NULL DEFAULT '',
  operation TEXT NOT NULL DEFAULT '',
  statement TEXT NOT NULL,
  params TEXT
);
CREATE INDEX IF NOT EXISTS tracking_log_version ON tracking_log (server, db_name, container, version, id);
`

type SqlRow = Record<string, unknown>
const s = (v: unknown) => (v === null || v === undefined ? '' : String(v))

/** The names of a container below its database, as the store's key. */
export function containerKey(names: readonly string[]): string {
  return JSON.stringify(names)
}

/** The names a key was made of; empty for a key that is not one. */
export function containerNames(key: string): string[] {
  try {
    const v: unknown = JSON.parse(key)
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

export interface CentralColumn {
  name: string
  /** The type as the engine writes it (`character varying(40)`, `INTEGER`). */
  type: string
  nullable: boolean
  /** The default as an expression of the engine; null for none. */
  default: string | null
  collation: string
  /** What else the engine says of the column (`identity`, `generated`). */
  extra: string
}

export interface StoredTransformation {
  mimetype: string
  transformation: string
  transformationOptions: string
  inputTransformation: string
  inputTransformationOptions: string
}

export interface TrackingVersion {
  version: number
  createdAt: string
  updatedAt: string
  createdBy: string
  structure: boolean
  data: boolean
  active: boolean
}

export type TrackingKind = 'structure' | 'data'

export interface TrackingEntry {
  id: number
  kind: TrackingKind
  at: string
  username: string
  operation: string
  statement: string
  /** The bound values of a statement that was sent with parameters (JSON); null when it had none. */
  params: string | null
}

export interface TrackedContainer extends TrackingVersion {
  names: string[]
}

export interface EntryFilter {
  kind?: TrackingKind
  /** ISO timestamps, inclusive. */
  from?: string
  to?: string
  /** Empty or absent: everyone. */
  users?: readonly string[]
}

function central(r: SqlRow): CentralColumn {
  return {
    name: s(r.col_name),
    type: s(r.col_type),
    nullable: Number(r.col_nullable) === 1,
    default: r.col_default === null || r.col_default === undefined ? null : s(r.col_default),
    collation: s(r.col_collation),
    extra: s(r.col_extra),
  }
}

function version(r: SqlRow): TrackingVersion {
  return {
    version: Number(r.version),
    createdAt: s(r.created_at),
    updatedAt: s(r.updated_at),
    createdBy: s(r.created_by),
    structure: Number(r.track_structure) === 1,
    data: Number(r.track_data) === 1,
    active: Number(r.active) === 1,
  }
}

/** LIKE with `\` as the escape: the text itself, anywhere in the value. */
const likeAnywhere = (text: string) => `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`

export class LocalSharedStore {
  readonly #store: LocalMetadataStore
  readonly server: number
  readonly #now: () => Date

  constructor(store: LocalMetadataStore, server: number, now: () => Date = () => new Date()) {
    this.#store = store
    this.server = server
    this.#now = now
  }

  get #db() {
    return this.#store.db
  }

  #stamp(): string {
    return this.#now().toISOString()
  }

  // ── central columns ──────────────────────────────────────────────────────────────────────────

  /** CentralColumns::getColumnsList + getCount, with the name filter of the page. */
  centralColumns(
    db: string,
    opts: { pos?: number; limit?: number; filter?: string } = {},
  ): { columns: CentralColumn[]; total: number } {
    const args: Array<string | number> = [this.server, db]
    let where = 'server = ? AND db_name = ?'
    if (opts.filter !== undefined && opts.filter !== '') {
      where += " AND col_name LIKE ? ESCAPE '\\'"
      args.push(likeAnywhere(opts.filter))
    }
    const total = Number(
      (this.#db.prepare(`SELECT COUNT(*) AS n FROM central_columns WHERE ${where}`).get(...args) as SqlRow).n,
    )
    let sql = `SELECT * FROM central_columns WHERE ${where} ORDER BY col_name COLLATE NOCASE, col_name`
    if (opts.limit !== undefined) {
      sql += ' LIMIT ? OFFSET ?'
      args.push(opts.limit, opts.pos ?? 0)
    }
    return { columns: (this.#db.prepare(sql).all(...args) as SqlRow[]).map(central), total }
  }

  centralColumn(db: string, name: string): CentralColumn | null {
    const r = this.#db
      .prepare('SELECT * FROM central_columns WHERE server = ? AND db_name = ? AND col_name = ?')
      .get(this.server, db, name) as SqlRow | undefined
    return r === undefined ? null : central(r)
  }

  /**
   * CentralColumns::syncUniqueColumns: adds the columns the list does not have yet and says which
   * were there already (those are left as they are).
   */
  addCentralColumns(db: string, columns: readonly CentralColumn[]): { added: string[]; existing: string[] } {
    const added: string[] = []
    const existing: string[] = []
    const insert = this.#db.prepare(
      'INSERT OR IGNORE INTO central_columns (server, db_name, col_name, col_type, col_nullable, col_default, col_collation, col_extra) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    for (const c of columns) {
      if (added.includes(c.name) || existing.includes(c.name)) continue
      const r = insert.run(
        this.server,
        db,
        c.name,
        c.type,
        c.nullable ? 1 : 0,
        c.default,
        c.collation,
        c.extra,
      )
      ;(Number(r.changes) > 0 ? added : existing).push(c.name)
    }
    return { added, existing }
  }

  /**
   * CentralColumns::updateOneColumn: 'missing' when there is no column `original`, 'taken' when the
   * new name is another column's.
   */
  updateCentralColumn(db: string, original: string, column: CentralColumn): 'ok' | 'missing' | 'taken' {
    if (this.centralColumn(db, original) === null) return 'missing'
    if (column.name !== original && this.centralColumn(db, column.name) !== null) return 'taken'
    this.#db
      .prepare(
        'UPDATE central_columns SET col_name = ?, col_type = ?, col_nullable = ?, col_default = ?, col_collation = ?, col_extra = ? WHERE server = ? AND db_name = ? AND col_name = ?',
      )
      .run(
        column.name,
        column.type,
        column.nullable ? 1 : 0,
        column.default,
        column.collation,
        column.extra,
        this.server,
        db,
        original,
      )
    return 'ok'
  }

  /** CentralColumns::deleteColumnsFromList: the names that were on the list and are gone. */
  deleteCentralColumns(db: string, names: readonly string[]): string[] {
    const gone: string[] = []
    const del = this.#db.prepare(
      'DELETE FROM central_columns WHERE server = ? AND db_name = ? AND col_name = ?',
    )
    for (const name of names) if (Number(del.run(this.server, db, name).changes) > 0) gone.push(name)
    return gone
  }

  // ── transformations ──────────────────────────────────────────────────────────────────────────

  /** Transformations::getMime: column → what is stored for it. */
  transformations(db: string, container: string): Record<string, StoredTransformation> {
    const rows = this.#db
      .prepare(
        'SELECT * FROM column_transformations WHERE server = ? AND db_name = ? AND container = ? ORDER BY column_name',
      )
      .all(this.server, db, container) as SqlRow[]
    const out: Record<string, StoredTransformation> = {}
    for (const r of rows) {
      out[s(r.column_name)] = {
        mimetype: s(r.mimetype),
        transformation: s(r.transformation),
        transformationOptions: s(r.transformation_options),
        inputTransformation: s(r.input_transformation),
        inputTransformationOptions: s(r.input_transformation_options),
      }
    }
    return out
  }

  /** Transformations::setMime: a column with nothing set has no row. */
  setTransformation(db: string, container: string, column: string, t: StoredTransformation): void {
    const empty =
      t.mimetype === '' &&
      t.transformation === '' &&
      t.transformationOptions === '' &&
      t.inputTransformation === '' &&
      t.inputTransformationOptions === ''
    if (empty) {
      this.#db
        .prepare(
          'DELETE FROM column_transformations WHERE server = ? AND db_name = ? AND container = ? AND column_name = ?',
        )
        .run(this.server, db, container, column)
      return
    }
    this.#db
      .prepare(
        'REPLACE INTO column_transformations (server, db_name, container, column_name, mimetype, transformation, transformation_options, input_transformation, input_transformation_options) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        this.server,
        db,
        container,
        column,
        t.mimetype,
        t.transformation,
        t.transformationOptions,
        t.inputTransformation,
        t.inputTransformationOptions,
      )
  }

  /** What is stored for columns the container no longer has is removed. */
  pruneTransformations(db: string, container: string, columns: readonly string[]): void {
    const known = new Set(columns)
    for (const name of Object.keys(this.transformations(db, container))) {
      if (!known.has(name))
        this.setTransformation(db, container, name, {
          mimetype: '',
          transformation: '',
          transformationOptions: '',
          inputTransformation: '',
          inputTransformationOptions: '',
        })
    }
  }

  // ── tracking ─────────────────────────────────────────────────────────────────────────────────

  /** Tracking::getListOfVersionsOfTable: newest first. */
  trackingVersions(db: string, container: string): TrackingVersion[] {
    return (
      this.#db
        .prepare(
          'SELECT * FROM tracking_versions WHERE server = ? AND db_name = ? AND container = ? ORDER BY version DESC',
        )
        .all(this.server, db, container) as SqlRow[]
    ).map(version)
  }

  trackingVersion(
    db: string,
    container: string,
    n: number,
  ): (TrackingVersion & { snapshot: string; definition: string }) | null {
    const r = this.#db
      .prepare(
        'SELECT * FROM tracking_versions WHERE server = ? AND db_name = ? AND container = ? AND version = ?',
      )
      .get(this.server, db, container, n) as SqlRow | undefined
    return r === undefined ? null : { ...version(r), snapshot: s(r.snapshot), definition: s(r.definition) }
  }

  /**
   * Tracker::createVersion: the next version of the container, active. The versions before it stay
   * as they are; the newest one decides what is recorded (Tracker::isTracked reads the head).
   */
  createTrackingVersion(
    db: string,
    container: string,
    v: { structure: boolean; data: boolean; snapshot: string; definition: string; user: string },
  ): number {
    const head = this.#db
      .prepare(
        'SELECT MAX(version) AS n FROM tracking_versions WHERE server = ? AND db_name = ? AND container = ?',
      )
      .get(this.server, db, container) as SqlRow
    const next = (head.n === null || head.n === undefined ? 0 : Number(head.n)) + 1
    const at = this.#stamp()
    this.#db
      .prepare(
        'INSERT INTO tracking_versions (server, db_name, container, version, created_at, updated_at, created_by, snapshot, definition, track_structure, track_data, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)',
      )
      .run(
        this.server,
        db,
        container,
        next,
        at,
        at,
        v.user,
        v.snapshot,
        v.definition,
        v.structure ? 1 : 0,
        v.data ? 1 : 0,
      )
    return next
  }

  /** Tracker::changeTracking. False when there is no such version. */
  setTrackingActive(db: string, container: string, n: number, active: boolean): boolean {
    const r = this.#db
      .prepare(
        'UPDATE tracking_versions SET active = ? WHERE server = ? AND db_name = ? AND container = ? AND version = ?',
      )
      .run(active ? 1 : 0, this.server, db, container, n)
    return Number(r.changes) > 0
  }

  /** Tracking::deleteTracking of one version (with its log), or of every version of the container. */
  deleteTracking(db: string, container: string, n?: number): number {
    const args: Array<string | number> = [this.server, db, container]
    let where = 'server = ? AND db_name = ? AND container = ?'
    if (n !== undefined) {
      where += ' AND version = ?'
      args.push(n)
    }
    this.#db.prepare(`DELETE FROM tracking_log WHERE ${where}`).run(...args)
    return Number(this.#db.prepare(`DELETE FROM tracking_versions WHERE ${where}`).run(...args).changes)
  }

  /** The newest version of a container when it is active: the one statements are recorded in. */
  trackingHead(db: string, container: string): TrackingVersion | null {
    const head = this.trackingVersions(db, container)[0]
    return head?.active === true ? head : null
  }

  /** Whether any container of the database may be recording: asked before every statement. */
  tracksAnything(db: string): boolean {
    return (
      this.#db
        .prepare(
          'SELECT 1 AS x FROM tracking_versions WHERE server = ? AND db_name = ? AND active = 1 LIMIT 1',
        )
        .get(this.server, db) !== undefined
    )
  }

  /** Tracking::getHtmlForDbTrackingTables: the newest version of every container that has one. */
  trackedContainers(db: string): TrackedContainer[] {
    const rows = this.#db
      .prepare(
        `SELECT t.* FROM tracking_versions t
         WHERE t.server = ? AND t.db_name = ?
           AND t.version = (SELECT MAX(version) FROM tracking_versions x
                            WHERE x.server = t.server AND x.db_name = t.db_name AND x.container = t.container)
         ORDER BY t.container`,
      )
      .all(this.server, db) as SqlRow[]
    return rows.map((r) => ({ ...version(r), names: containerNames(s(r.container)) }))
  }

  /**
   * Tracker::handleQuery's write: one statement in the log of the container's newest version, when
   * that version is active and records this kind. The version it went to, or null.
   */
  recordTracked(
    db: string,
    container: string,
    e: { kind: TrackingKind; username: string; operation: string; statement: string; params?: string | null },
  ): number | null {
    const head = this.trackingHead(db, container)
    if (head === null || !(e.kind === 'structure' ? head.structure : head.data)) return null
    const at = this.#stamp()
    this.#db
      .prepare(
        'INSERT INTO tracking_log (server, db_name, container, version, kind, at, username, operation, statement, params) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        this.server,
        db,
        container,
        head.version,
        e.kind,
        at,
        e.username,
        e.operation,
        e.statement,
        e.params ?? null,
      )
    this.#db
      .prepare(
        'UPDATE tracking_versions SET updated_at = ? WHERE server = ? AND db_name = ? AND container = ? AND version = ?',
      )
      .run(at, this.server, db, container, head.version)
    return head.version
  }

  /** Tracking::getTrackedData, filtered as the report form filters (dates, users, kind): oldest first. */
  trackingEntries(db: string, container: string, n: number, filter: EntryFilter = {}): TrackingEntry[] {
    const args: Array<string | number> = [this.server, db, container, n]
    let where = 'server = ? AND db_name = ? AND container = ? AND version = ?'
    if (filter.kind !== undefined) {
      where += ' AND kind = ?'
      args.push(filter.kind)
    }
    if (filter.from !== undefined && filter.from !== '') {
      where += ' AND at >= ?'
      args.push(filter.from)
    }
    if (filter.to !== undefined && filter.to !== '') {
      where += ' AND at <= ?'
      args.push(filter.to)
    }
    const users = (filter.users ?? []).filter((u) => u !== '' && u !== '*')
    if (users.length > 0) {
      where += ` AND username IN (${users.map(() => '?').join(', ')})`
      args.push(...users)
    }
    return (
      this.#db.prepare(`SELECT * FROM tracking_log WHERE ${where} ORDER BY id`).all(...args) as SqlRow[]
    ).map((r) => ({
      id: Number(r.id),
      kind: s(r.kind) === 'data' ? 'data' : 'structure',
      at: s(r.at),
      username: s(r.username),
      operation: s(r.operation),
      statement: s(r.statement),
      params: r.params === null || r.params === undefined ? null : s(r.params),
    }))
  }

  /** Tracking::deleteFromTrackingReportLog: one entry of a version. */
  deleteTrackingEntry(db: string, container: string, n: number, id: number): boolean {
    const r = this.#db
      .prepare(
        'DELETE FROM tracking_log WHERE server = ? AND db_name = ? AND container = ? AND version = ? AND id = ?',
      )
      .run(this.server, db, container, n, id)
    return Number(r.changes) > 0
  }
}
