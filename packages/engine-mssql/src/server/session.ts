import {
  type Cell,
  type ColumnMeta,
  type NativeQuery,
  type ResultItem,
  cellBytes,
  isBinaryCell,
} from '@bettermyadmin/engine-api'
import type {
  ExecuteOptions,
  OpenRequest,
  ServerConfig,
  ServerIdentity,
  Session,
  SessionAccount,
  SessionTarget,
  TransactionStatus,
} from '@bettermyadmin/engine-api/server'
import { classifyBatch, splitBatches } from '@bettermyadmin/mssql-sql'
import { MSSQL_TSQL } from '../descriptor/index.ts'
import { type MssqlConn, type Param, type TdsColumn, cellsOf, tdsColumnMeta } from './conn.ts'
import { MssqlEngineError, type ServerMessage, normaliseMssqlError } from './errors.ts'

/** The session behind the neutral interface; every port of this engine starts with this. */
export const ms = (s: Session): MssqlSession => {
  if (!(s instanceof MssqlSession)) throw new TypeError('Not a session of the SQL Server engine')
  return s
}

/** A cell of `NativeQuery.params` as a parameter: text, null or bytes. */
export function paramOfCell(cell: Cell): Param {
  if (cell === null || typeof cell === 'string') return cell
  if (isBinaryCell(cell)) return cellBytes(cell)
  throw new MssqlEngineError('invalid-value', 'A parameter is text, null or bytes')
}

/** Messages the server sends about the connection itself, not about a statement. */
const QUIET = new Set([5701, 5703])

const ROW_BATCH = 500

/** The heading sqlcmd and Management Studio print over a message: `Msg 208, Level 16, State 1, Line 3`. */
export function messageLabel(m: ServerMessage): string {
  const parts = [`Msg ${m.number ?? 0}`, `Level ${m.class ?? 0}`, `State ${m.state ?? 0}`]
  if (m.procName !== undefined && m.procName !== '') parts.push(`Procedure ${m.procName}`)
  if (m.lineNumber !== undefined && m.lineNumber > 0) parts.push(`Line ${m.lineNumber}`)
  return parts.join(', ')
}

export interface SessionInit {
  conn: MssqlConn
  server: ServerConfig
  identity: ServerIdentity
  scope: OpenRequest['scope']
  /** The schema of a namespace scope. */
  schema: string | null
  log: OpenRequest['log']
  /** Where the connection goes back to when the session is released; null for a dedicated session. */
  pool: { release(c: MssqlConn): void; forget(): void } | null
  /**
   * Closes the application's idle pooled connections to a database, so a statement that needs it
   * without other connections (a rename, a drop) does not wait on them.
   */
  idleOut?: (database: string) => void
  onClose: () => void
}

export class MssqlSession implements Session {
  readonly conn: MssqlConn
  readonly server: ServerConfig
  readonly identity: ServerIdentity
  readonly scope: OpenRequest['scope']
  readonly target: SessionTarget
  readonly settings: Readonly<Record<string, string>>
  /** The database the session is in; cross-database names start from here. */
  readonly database: string
  readonly schema: string | null
  readonly #log: OpenRequest['log']
  readonly #pool: SessionInit['pool']
  readonly #onClose: () => void
  readonly #idleOut: SessionInit['idleOut']
  #ended = false

  constructor(init: SessionInit) {
    this.conn = init.conn
    this.server = init.server
    this.identity = init.identity
    this.scope = init.scope
    this.database = init.conn.database
    this.schema = init.schema
    this.target = { conn: init.conn.id }
    this.settings = { database: init.conn.database }
    this.#log = init.log
    this.#pool = init.pool
    this.#onClose = init.onClose
    this.#idleOut = init.idleOut
  }

  /** See `SessionInit.idleOut`. The server lets go of a closed connection a moment later. */
  idleOut(database: string): void {
    if (this.#idleOut === undefined) return
    this.#idleOut(database)
  }

  /**
   * Open or not, as the server announced each begin, commit and rollback. A transaction that can
   * only be rolled back (XACT_STATE() = -1, inside a CATCH block) is reported as open: the server
   * does not announce it.
   */
  get transaction(): TransactionStatus {
    return this.conn.inTransaction ? 'open' : 'idle'
  }

  get lost(): boolean {
    return this.conn.closed
  }

  async account(): Promise<SessionAccount> {
    const [r] = await this.rows(
      "SELECT SUSER_SNAME(), CONVERT(nvarchar(1), ISNULL(IS_SRVROLEMEMBER('sysadmin'), 0))",
      undefined,
      'account',
    )
    return { user: typeof r?.[0] === 'string' ? r[0] : '', privileged: r?.[1] === '1' }
  }

  /** The rows of one of the engine's own queries, logged. */
  async rows(text: string, params?: readonly Param[], label?: string): Promise<Cell[][]> {
    const started = performance.now()
    const entry = { query: { language: MSSQL_TSQL, text }, ...(label !== undefined ? { label } : {}) }
    try {
      const out = await this.conn.rows(text, params)
      this.#log.record({ ...entry, ms: performance.now() - started, rows: out.length })
      return out
    } catch (e) {
      const error = normaliseMssqlError(e, text)
      this.#log.record({
        ...entry,
        ms: performance.now() - started,
        rows: null,
        ...(error !== null ? { error } : {}),
      })
      throw e
    }
  }

  /**
   * The last result of one of the engine's own queries with its columns, logged: what the
   * administration pages show as a table.
   */
  /** Every result of a batch with its columns, logged like `rows`. */
  async tables(
    text: string,
    params?: readonly Param[],
    label?: string,
  ): Promise<{ columns: ColumnMeta[]; rows: Cell[][] }[]> {
    const started = performance.now()
    const entry = { query: { language: MSSQL_TSQL, text }, ...(label !== undefined ? { label } : {}) }
    const out: { columns: ColumnMeta[]; rows: Cell[][] }[] = []
    let columns: TdsColumn[] | undefined
    try {
      for await (const e of this.conn.run(text, params)) {
        if (e.t === 'columns') {
          columns = e.columns
          out.push({ columns: columns.map(tdsColumnMeta), rows: [] })
        } else if (e.t === 'rows') {
          const last = out[out.length - 1]
          if (last !== undefined) for (const r of e.rows) last.rows.push(cellsOf(columns, r))
        }
      }
      this.#log.record({
        ...entry,
        ms: performance.now() - started,
        rows: out.reduce((n, t) => n + t.rows.length, 0),
      })
      return out
    } catch (e) {
      const error = normaliseMssqlError(e, text)
      this.#log.record({
        ...entry,
        ms: performance.now() - started,
        rows: null,
        ...(error !== null ? { error } : {}),
      })
      throw e
    }
  }

  async table(
    text: string,
    params?: readonly Param[],
    label?: string,
  ): Promise<{ columns: ColumnMeta[]; rows: Cell[][] }> {
    const started = performance.now()
    const entry = { query: { language: MSSQL_TSQL, text }, ...(label !== undefined ? { label } : {}) }
    let columns: TdsColumn[] | undefined
    let rows: Cell[][] = []
    try {
      for await (const e of this.conn.run(text, params)) {
        if (e.t === 'columns') {
          columns = e.columns
          rows = []
        } else if (e.t === 'rows') for (const r of e.rows) rows.push(cellsOf(columns, r))
      }
      this.#log.record({ ...entry, ms: performance.now() - started, rows: rows.length })
      return { columns: (columns ?? []).map(tdsColumnMeta), rows }
    } catch (e) {
      const error = normaliseMssqlError(e, text)
      this.#log.record({
        ...entry,
        ms: performance.now() - started,
        rows: null,
        ...(error !== null ? { error } : {}),
      })
      throw e
    }
  }

  /** Runs one of the engine's own statements for its effect, logged; `logAs` hides a secret. */
  async exec(text: string, params?: readonly Param[], label?: string, logAs?: string): Promise<void> {
    const started = performance.now()
    const entry = {
      query: { language: MSSQL_TSQL, text: logAs ?? text },
      ...(label !== undefined ? { label } : {}),
    }
    try {
      await this.conn.exec(text, params)
      this.#log.record({ ...entry, ms: performance.now() - started, rows: null })
    } catch (e) {
      const error = normaliseMssqlError(e, logAs ?? text)
      this.#log.record({
        ...entry,
        ms: performance.now() - started,
        rows: null,
        ...(error !== null ? { error } : {}),
      })
      throw e
    }
  }

  /** The first row of a query, or undefined. */
  async row(text: string, params?: readonly Param[], label?: string): Promise<Cell[] | undefined> {
    return (await this.rows(text, params, label))[0]
  }

  /**
   * Runs one batch. Every statement of it that ends yields a `columns`/`rows`…/`done` group or a
   * `done`; PRINT and low-severity RAISERROR are notices. A statement that fails does not always
   * end the batch (the server decides, by the error and XACT_ABORT), so results may follow a
   * failure: they are yielded as they come, and the batch's first error is the last item.
   *
   * Without parameters the text is sent as a batch, so what it SETs stays for the session; with
   * parameters it runs through sp_executesql and its SET options end with it.
   */
  async *execute(query: NativeQuery, opts: ExecuteOptions = {}): AsyncIterable<ResultItem> {
    if (query.language !== MSSQL_TSQL)
      throw new TypeError(`The SQL Server engine does not run "${query.language}" queries`)
    const started = performance.now()
    const logged: NativeQuery =
      opts.logAs === undefined ? query : { language: query.language, text: opts.logAs }
    const record = (rows: number | null, error?: ReturnType<typeof normaliseMssqlError>) =>
      this.#log.record({
        query: logged,
        ...(opts.label !== undefined ? { label: opts.label } : {}),
        ms: performance.now() - started,
        rows,
        ...(error ? { error } : {}),
        ...(opts.logAs === undefined ? {} : { redacted: true }),
      })
    const fail = (e: MssqlEngineError): ResultItem => {
      const error = { ...e.engineError, statement: logged.text }
      record(null, error)
      return { kind: 'error', error }
    }

    let params: Param[] | undefined
    try {
      params = query.params?.map(paramOfCell)
    } catch (e) {
      if (!(e instanceof MssqlEngineError)) throw e
      yield fail(e)
      return
    }
    // SQL Server has no read-only transaction, and no setting a batch could not undo: nothing here
    // could keep a statement from changing, so none is run that was asked not to
    if (opts.readOnly === true) {
      yield fail(new MssqlEngineError('other', 'SQL Server does not run a statement read-only'))
      return
    }
    const info = classifyBatch(query.text)
    if (opts.unbuffered === true) {
      const batches = splitBatches(query.text)
      const several = !info.single && info.kind !== 'control' && info.kind !== 'unknown'
      if (batches.length > 1 || several) {
        yield fail(new MssqlEngineError('other', 'An unbuffered query takes one batch with one statement'))
        return
      }
    }

    let total = 0
    let dones = 0
    let columns: TdsColumn[] | undefined
    let inResult = 0
    /** The reader has all the rows it asked for and the batch has nothing else to say. */
    let cut = false
    const run = this.conn.run(query.text, params, opts.signal)
    try {
      for await (const e of run) {
        if (e.t === 'columns') {
          columns = e.columns
          inResult = 0
          yield { kind: 'columns', columns: e.columns.map(tdsColumnMeta) }
        } else if (e.t === 'rows') {
          let rows = e.rows
          if (opts.maxRows !== undefined) {
            rows = rows.slice(0, Math.max(0, opts.maxRows - inResult))
            // one query and nothing after it: the rest of its rows need not be read
            if (inResult + e.rows.length > opts.maxRows && info.single && info.kind === 'select') cut = true
          }
          inResult += rows.length
          total += rows.length
          for (let i = 0; i < rows.length; i += ROW_BATCH) {
            yield { kind: 'rows', rows: rows.slice(i, i + ROW_BATCH).map((r) => cellsOf(columns, r)) }
          }
          if (cut) break
        } else if (e.t === 'done') {
          dones++
          if (!e.hadResult && e.rowCount !== null) total += e.rowCount
          yield {
            kind: 'done',
            affected: e.hadResult ? null : e.rowCount,
            insertId: null,
            message: null,
            ms: performance.now() - started,
          }
          columns = undefined
        } else if (e.t === 'error') {
          // where the server said it: the batch may go on, and its first error still ends the stream
          const m = e.message
          const inProcedure = m.procName !== undefined && m.procName !== ''
          const line = m.lineNumber !== undefined && m.lineNumber > 0 ? m.lineNumber : null
          yield {
            kind: 'notice',
            level: 'error',
            message: m.message,
            ...(m.number !== undefined ? { code: String(m.number) } : {}),
            ...(line !== null && !inProcedure ? { line } : {}),
            label: messageLabel(m),
          }
        } else if (!QUIET.has(e.message.number ?? 0)) {
          yield {
            kind: 'notice',
            level: (e.message.class ?? 0) > 0 ? 'warning' : 'info',
            message: e.message.message,
            ...(e.message.number !== undefined && e.message.number !== 0
              ? { code: String(e.message.number) }
              : {}),
            // severities 1 to 9 have a heading in the server's tools; PRINT and severity 10 have none
            ...((e.message.class ?? 0) > 0 && (e.message.class ?? 0) < 10
              ? { label: messageLabel(e.message) }
              : {}),
          }
        }
      }
      // leaving the loop early cancels the request and waits for the connection (MssqlConn.run)
      if (cut || dones === 0) {
        yield { kind: 'done', affected: null, insertId: null, message: null, ms: performance.now() - started }
      }
      record(total)
    } catch (e) {
      const error = normaliseMssqlError(e, logged.text)
      if (error === null) throw e
      record(null, error)
      yield { kind: 'error', error }
    }
  }

  release(): void {
    if (this.#ended) return
    this.#ended = true
    this.#onClose()
    if (this.#pool !== null) this.#pool.release(this.conn)
    else this.conn.close()
  }

  destroy(): void {
    if (this.#ended) return
    this.#ended = true
    this.#onClose()
    this.conn.close()
    this.#pool?.forget()
  }
}
