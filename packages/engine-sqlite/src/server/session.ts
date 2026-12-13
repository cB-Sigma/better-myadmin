import type { Cell, ColumnMeta, EngineError, NativeQuery, ResultItem } from '@bettermyadmin/engine-api'
import type {
  ExecuteOptions,
  OpenRequest,
  ServerConfig,
  ServerIdentity,
  Session,
  SessionTarget,
  TransactionStatus,
} from '@bettermyadmin/engine-api/server'
import { classifyStatement, splitStatements } from '@bettermyadmin/sqlite-sql'
import { SQLITE_SQL } from '../descriptor/index.ts'
import type { SqliteConn } from './conn.ts'
import { SqliteEngineError, normaliseSqliteError } from './errors.ts'
import type { FileSettings } from './files.ts'
import type { ColumnInfo, SqlValue } from './protocol.ts'
import { type StorageClass, type TypeSpec, specOfValues, sqliteSpecOf } from './types.ts'
import { bindOf, cellOf, classOf } from './values.ts'

/** The session behind the neutral interface; every port of this engine starts with this. */
export const sq = (s: Session): SqliteSession => {
  if (!(s instanceof SqliteSession)) throw new TypeError('Not a session of the SQLite engine')
  return s
}

export interface SessionInit {
  conn: SqliteConn
  server: ServerConfig
  identity: ServerIdentity
  scope: OpenRequest['scope']
  /** The schema of a namespace scope; 'main' when the scope names none. */
  schema: string
  showSystemObjects: boolean
  /** The server's file rules as the request's person has them. */
  files: FileSettings
  log: OpenRequest['log']
  /** Where the connection goes back to when the session is released; null for a dedicated session. */
  pool: { release(c: SqliteConn): void } | null
}

/** A result column as the neutral interface describes it, and how its values become cells. */
export interface ResultColumn {
  meta: ColumnMeta
  natural: readonly StorageClass[]
}

/**
 * The columns of a result. A column of a table has that column's declared type; any other (an
 * expression, a pragma's answer) has none, and is shown as what the values of the first rows are.
 */
export function resultColumns(
  server: number,
  database: string | null,
  columns: readonly ColumnInfo[],
  firstRows: readonly (readonly SqlValue[])[],
): ResultColumn[] {
  return columns.map((c, i) => {
    let spec: TypeSpec
    if (c.column !== null && c.type !== null) spec = sqliteSpecOf(c.type)
    else {
      const classes = new Set<StorageClass>()
      for (const row of firstRows) {
        const cls = classOf(row[i] ?? null)
        if (cls !== null) classes.add(cls)
      }
      spec = specOfValues(classes)
    }
    const source =
      database !== null && c.schema !== null && c.table !== null && c.column !== null
        ? {
            container: {
              server,
              path: [
                { kind: 'database', name: database },
                { kind: 'schema', name: c.schema },
                // a view's columns are reported as the columns of the tables behind it
                { kind: 'table', name: c.table },
              ],
            },
            field: c.column,
          }
        : null
    return {
      meta: { name: c.name, nativeType: c.type ?? '', rep: spec.rep, nullable: null, source },
      natural: spec.natural,
    }
  })
}

export class SqliteSession implements Session {
  readonly conn: SqliteConn
  readonly server: ServerConfig
  readonly identity: ServerIdentity
  readonly scope: OpenRequest['scope']
  readonly target: SessionTarget
  readonly settings: Readonly<Record<string, string>>
  /** The database's name in the server's rules; null for a server-wide session, which has none. */
  readonly database: string | null
  readonly schema: string
  readonly showSystemObjects: boolean
  /** The server's file rules as the session's person has them. */
  readonly files: FileSettings
  readonly #log: OpenRequest['log']
  readonly #pool: SessionInit['pool']
  #ended = false

  constructor(init: SessionInit) {
    this.conn = init.conn
    this.server = init.server
    this.identity = init.identity
    this.scope = init.scope
    this.database = init.conn.database
    this.schema = init.schema
    this.showSystemObjects = init.showSystemObjects
    this.files = init.files
    this.target = { conn: init.conn.id }
    this.settings = {
      database: init.conn.database ?? '',
      schema: init.schema,
      readOnly: String(init.conn.readOnly),
    }
    this.#log = init.log
    this.#pool = init.pool
  }

  /** SQLite has no failed state: a statement that fails inside a transaction leaves it open. */
  get transaction(): TransactionStatus {
    return this.conn.inTransaction ? 'open' : 'idle'
  }

  get lost(): boolean {
    return this.conn.closed
  }

  get readOnly(): boolean {
    return this.conn.readOnly
  }

  /** One of the engine's own statements, logged: its rows as SQLite's values, and what it changed. */
  async query(text: string, params: readonly SqlValue[] = [], label?: string) {
    const started = performance.now()
    const entry = { query: { language: SQLITE_SQL, text }, ...(label !== undefined ? { label } : {}) }
    try {
      const out = await this.conn.query(text, params)
      this.#log.record({ ...entry, ms: performance.now() - started, rows: out.rows.length })
      return out
    } catch (e) {
      const error = normaliseSqliteError(e, text)
      this.#log.record({
        ...entry,
        ms: performance.now() - started,
        rows: null,
        ...(error !== null ? { error } : {}),
      })
      throw e
    }
  }

  async rows(text: string, params: readonly SqlValue[] = [], label?: string): Promise<SqlValue[][]> {
    return (await this.query(text, params, label)).rows
  }

  /**
   * Runs the text a statement at a time. Every statement that ends yields a `columns`/`rows`…/`done`
   * group or a `done`; the first that fails ends the run with an `error` item, and the statements
   * before it have taken effect (each is its own transaction unless the text opens one).
   */
  async *execute(query: NativeQuery, opts: ExecuteOptions = {}): AsyncIterable<ResultItem> {
    if (query.language !== SQLITE_SQL)
      throw new TypeError(`The SQLite engine does not run "${query.language}" queries`)
    const started = performance.now()
    const logged: NativeQuery =
      opts.logAs === undefined ? query : { language: query.language, text: opts.logAs }
    const record = (rows: number | null, error?: EngineError | null) =>
      this.#log.record({
        query: logged,
        ...(opts.label !== undefined ? { label: opts.label } : {}),
        ms: performance.now() - started,
        rows,
        ...(error ? { error } : {}),
        ...(opts.logAs === undefined ? {} : { redacted: true }),
      })
    const fail = (e: SqliteEngineError): ResultItem => {
      const error = { ...e.engineError, statement: logged.text }
      record(null, error)
      return { kind: 'error', error }
    }

    let params: SqlValue[]
    try {
      params = (query.params ?? []).map((c: Cell) => bindOf(c))
    } catch (e) {
      if (!(e instanceof SqliteEngineError)) throw e
      yield fail(e)
      return
    }
    const statements = splitStatements(query.text)
    if (statements.length > 1 && opts.unbuffered === true) {
      yield fail(new SqliteEngineError('other', 'An unbuffered query takes one statement'))
      return
    }
    if (statements.length > 1 && params.length > 0) {
      yield fail(new SqliteEngineError('other', 'Parameters go with one statement'))
      return
    }

    if (opts.readOnly === true) {
      const refused = this.#notReadOnly(
        statements.map((st) => st.text),
        opts,
      )
      if (refused !== null) {
        yield fail(refused)
        return
      }
    }

    let total = 0
    for (const st of statements) {
      const facts = classifyStatement(st.text)
      let columns: ColumnInfo[] = []
      let shown: ResultColumn[] | null = null
      let inResult = 0
      let changes: number | null = null
      let insertId: string | null = null
      let cut = false
      try {
        // `query_only`: SQLite refuses every change of a database, of its schema and of its
        // header fields (SQLITE_READONLY) until the setting is taken back
        if (opts.readOnly === true) await this.conn.query('PRAGMA query_only = ON')
        const run = this.conn.run(st.text, params, {
          user: true,
          ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
        })
        for await (const e of run) {
          if (e.t === 'columns') columns = e.columns
          else if (e.t === 'rows') {
            if (shown === null) {
              shown = resultColumns(this.server.index, this.database, columns, e.rows)
              yield { kind: 'columns', columns: shown.map((c) => c.meta) }
            }
            let rows = e.rows
            if (opts.maxRows !== undefined) {
              rows = rows.slice(0, Math.max(0, opts.maxRows - inResult))
              if (inResult + e.rows.length > opts.maxRows) cut = true
            }
            inResult += rows.length
            total += rows.length
            const cols = shown
            if (rows.length > 0)
              yield {
                kind: 'rows',
                rows: rows.map((r) => r.map((v, i) => cellOf(v, cols[i]?.natural ?? ['text']))),
              }
            // the reader has what it asked for: leaving the loop ends the statement
            if (cut) break
          } else {
            changes = e.changes
            if (facts.kind === 'insert' && e.changes !== null && e.changes > 0 && e.lastInsertRowid !== null)
              insertId = String(e.lastInsertRowid)
          }
        }
        if (shown === null && columns.length > 0)
          yield {
            kind: 'columns',
            columns: resultColumns(this.server.index, this.database, columns, []).map((c) => c.meta),
          }
        if (changes !== null) total += changes
        yield {
          kind: 'done',
          // a statement without a result changed that many rows; a query changed none it could count
          affected: columns.length === 0 ? (changes ?? 0) : changes,
          insertId,
          message: null,
          ms: performance.now() - started,
        }
      } catch (e) {
        const error = normaliseSqliteError(e, st.text)
        if (error === null) throw e
        record(null, error)
        yield { kind: 'error', error }
        return
      } finally {
        if (opts.readOnly === true && !this.conn.closed) {
          // a statement that opened a transaction (BEGIN) leaves none
          if (this.conn.inTransaction) await this.conn.query('ROLLBACK').catch(() => {})
          await this.conn.query('PRAGMA query_only = OFF').catch(() => {})
        }
      }
    }
    if (statements.length === 0)
      yield { kind: 'done', affected: null, insertId: null, message: null, ms: performance.now() - started }
    record(total)
  }

  /**
   * Why a text asked to be read-only is not run; null when it is run, with `query_only` set. What
   * that setting does not cover is refused here by what the statement is: a PRAGMA that sets a
   * value (the journal mode is written to the file whatever `query_only` says, and `query_only`
   * itself is a PRAGMA), and the statements that open or write other files.
   */
  #notReadOnly(statements: readonly string[], opts: ExecuteOptions): SqliteEngineError | null {
    if (opts.unbuffered === true)
      return new SqliteEngineError('other', 'A read-only statement is not read unbuffered')
    if (this.conn.inTransaction)
      return new SqliteEngineError('other', 'A read-only statement cannot run inside a transaction')
    if (statements.length !== 1)
      return new SqliteEngineError('other', 'A read-only query takes one statement')
    const facts = classifyStatement(statements[0] as string)
    if (facts.pragma?.assigns === true)
      return new SqliteEngineError('permission', 'A PRAGMA that sets a value is not a read-only statement')
    if (facts.kind === 'attach' || facts.kind === 'detach' || facts.kind === 'vacuum')
      return new SqliteEngineError(
        'permission',
        `${facts.keyword.toUpperCase()} is not a read-only statement`,
      )
    return null
  }

  release(): void {
    if (this.#ended) return
    this.#ended = true
    if (this.#pool !== null) this.#pool.release(this.conn)
    else void this.conn.close()
  }

  destroy(): void {
    if (this.#ended) return
    this.#ended = true
    void this.conn.close()
  }
}
