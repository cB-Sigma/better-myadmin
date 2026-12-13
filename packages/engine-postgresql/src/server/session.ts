import { type Cell, type ColumnMeta, type NativeQuery, type ResultItem, ref } from '@bettermyadmin/engine-api'
import type {
  ExecuteOptions,
  Scope,
  ServerConfig,
  ServerIdentity,
  Session,
  SessionAccount,
  SessionTarget,
  StatementLog,
  TransactionStatus,
} from '@bettermyadmin/engine-api/server'
import { split } from '@bettermyadmin/pg-sql'
import type { Client, FieldDef, PoolClient, QueryArrayConfig, QueryResult } from 'pg'
import Cursor from 'pg-cursor'
import { PG_SQL } from '../descriptor/index.ts'
import { PgEngineError, normalisePgError, textParams } from './errors.ts'
import type { TypeMap } from './types.ts'
import { loadTypes, qualifiedTypeName, readOnlyMember, repOfOid, typeRefMember } from './types.ts'

/** A row as the server sent it: every value its text, NULL as null. */
export type TextRow = (string | null)[]

export interface PgResult {
  fields: FieldDef[]
  rows: TextRow[]
  /** Rows affected or returned, as the command tag reports. */
  rowCount: number | null
  /** The command tag's verb: SELECT, INSERT, UPDATE, … */
  command: string
}

/** What the sessions of one login in one database share: the type catalogue and name caches. */
export interface DatabaseShared {
  readonly database: string
  types: TypeMap | null
  /** format_type(oid, typmod) by `oid:typmod`. */
  readonly typeNames: Map<string, string>
}

export const newShared = (database: string): DatabaseShared => ({
  database,
  types: null,
  typeNames: new Map(),
})

type AnyClient = Client | PoolClient

/** Per physical connection: its transaction status and whether the session settings are applied. */
interface ClientState {
  /** 'I' idle, 'T' in a transaction, 'E' in a failed transaction (ReadyForQuery). */
  tx: string
  initialised: boolean
  /** `standard_conforming_strings`: read when the settings are applied, then followed through ParameterStatus. */
  scs: boolean
  /** Command tags as the server sent them ('CREATE TABLE', 'INSERT 0 3'), while a statement collects them. */
  tags: string[] | null
  /**
   * Why the connection is gone (the server ended the backend, the network dropped), once it is.
   * Such a client is never used or pooled again.
   */
  lost: Error | null
}
const STATES = new WeakMap<object, ClientState>()

export function stateOf(client: AnyClient): ClientState {
  let st = STATES.get(client)
  if (st === undefined) {
    const created: ClientState = { tx: 'I', initialised: false, scs: true, tags: null, lost: null }
    st = created
    STATES.set(client, created)
    // A client always has an 'error' listener. node-postgres emits 'error' when a connection ends
    // that it did not end itself, whether a statement is running or not, and a pool listens only
    // while a client is idle: without this one a backend that is terminated while its client is
    // checked out is an unhandled 'error' event, which ends the process.
    client.on('error', (e: Error) => {
      created.lost ??= e
    })
    client.once('end', () => {
      created.lost ??= new Error('Connection terminated')
    })
    // node-postgres does not expose the transaction status; the protocol message carries it
    const conn = (
      client as unknown as {
        connection?: {
          on(
            ev: string,
            fn: (m: {
              status?: string
              text?: string
              parameterName?: string
              parameterValue?: string
            }) => void,
          ): void
        }
      }
    ).connection
    conn?.on('readyForQuery', (m) => {
      if (typeof m.status === 'string') created.tx = m.status
    })
    // the server reports a change of the setting (SET, RESET, the end of a function that set it)
    conn?.on('parameterStatus', (m) => {
      if (m.parameterName === 'standard_conforming_strings') created.scs = m.parameterValue !== 'off'
    })
    conn?.on('commandComplete', (m) => {
      if (typeof m.text === 'string') created.tags?.push(m.text)
    })
  }
  return st
}

/** Resolves when the client's connection ends, by an error or not; `off` stops waiting. */
function untilGone(client: AnyClient): { promise: Promise<void>; off(): void } {
  let done: () => void = () => {}
  const promise = new Promise<void>((resolve) => {
    done = resolve
  })
  client.once('error', done)
  client.once('end', done)
  return {
    promise,
    off: () => {
      client.off('error', done)
      client.off('end', done)
    },
  }
}

/**
 * What a session answers once its connection is gone. The server's own words when it said why
 * (57P01 for a terminated backend), else 08006.
 */
export function connectionLost(cause: Error): PgEngineError {
  const known = normalisePgError(cause)
  const sqlState = known?.sqlState ?? '08006'
  return new PgEngineError(
    'connection',
    `The connection to the server was lost${known !== null && known.message !== '' ? `: ${known.message}` : ''}`,
    { code: sqlState, sqlState },
  )
}

/**
 * Resolves once the connection has answered its last query completely. node-postgres rejects a
 * failing query at the server's ErrorResponse, which the server flushes before the ReadyForQuery
 * that carries the transaction status: read at once, the status is the one before the failure.
 */
export function settled(client: AnyClient, ms = 2000): Promise<void> {
  const c = client as unknown as {
    readyForQuery?: boolean
    connection?: {
      once(ev: string, fn: () => void): void
      removeListener(ev: string, fn: () => void): void
    }
  }
  if (c.readyForQuery !== false || c.connection === undefined) return Promise.resolve()
  const conn = c.connection
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      for (const ev of ['readyForQuery', 'end', 'error']) conn.removeListener(ev, done)
      resolve()
    }
    // a connection that broke never says it is ready
    const timer = setTimeout(done, ms)
    for (const ev of ['readyForQuery', 'end', 'error']) conn.once(ev, done)
  })
}

/**
 * Session settings every connection gets, so values read and written are exact and the same on
 * every connection of a login (record identities of keyless rows compare row text across them):
 * - bytea_output = hex: the one form this package decodes;
 * - IntervalStyle = postgres and DateStyle output ISO: unambiguous text that the server reads back
 *   whatever the role's own settings are. The DMY/MDY/YMD input order of the role is kept;
 * - extra_float_digits = 1: float text that round-trips (shortest-precise output).
 * `search_path`, the time zone and everything else stay as the role and database define them.
 */
export const SESSION_SETUP = `SET bytea_output = 'hex'; SET IntervalStyle = 'postgres'; SET extra_float_digits = 1;
SELECT pg_catalog.set_config('DateStyle', 'ISO, ' || CASE
  WHEN pg_catalog.current_setting('DateStyle') ILIKE '%DMY%' THEN 'DMY'
  WHEN pg_catalog.current_setting('DateStyle') ILIKE '%YMD%' THEN 'YMD' ELSE 'MDY' END, false),
  pg_catalog.current_setting('standard_conforming_strings') AS scs`

/** Applies {@link SESSION_SETUP} to a physical connection and notes what it read. */
export async function setUpClient(client: AnyClient): Promise<void> {
  const st = stateOf(client)
  const res = (await client.query(SESSION_SETUP)) as unknown as QueryResult<{ scs?: string }>[]
  st.scs = res[res.length - 1]?.rows[0]?.scs !== 'off'
  st.initialised = true
}

const BYTEA = 17
const BATCH = 1000

/** A bytea value's text (`\x…`) as a binary cell. */
export function byteaCell(text: string): Cell {
  if (!text.startsWith('\\x')) return text
  const buf = Buffer.from(text.slice(2), 'hex')
  return { b64: buf.toString('base64'), bytes: buf.length }
}

/** Rows of text as cells: bytea columns become binary cells, everything else stays the server's text. */
export function toCells(fields: readonly { dataTypeID: number }[], rows: readonly TextRow[]): Cell[][] {
  const binary = fields.map((f, i) => (f.dataTypeID === BYTEA ? i : -1)).filter((i) => i >= 0)
  if (binary.length === 0) return rows as Cell[][]
  return rows.map((row) => {
    const out: Cell[] = row.slice()
    for (const i of binary) {
      const v = row[i]
      if (typeof v === 'string') out[i] = byteaCell(v)
    }
    return out
  })
}

const AFFECTING = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'COPY', 'MOVE', 'FETCH'])

export interface PgSessionInit {
  client: AnyClient
  pooled: boolean
  identity: ServerIdentity
  server: ServerConfig
  database: string
  schema: string | null
  scope: Scope
  shared: DatabaseShared
  log: StatementLog
  /** Stops this session's running statement from another connection. */
  cancel: (pid: number) => Promise<void>
  /** Runs something on another connection of the same login and database (while this one holds an open cursor). */
  sibling: <T>(fn: (s: PgSession) => Promise<T>) => Promise<T>
  /** Called once when the session is given back or closed. */
  onClose: () => void
  /**
   * Closes the idle pooled connections of this process to a database, of every login: a statement
   * that needs the database without other connections (RENAME, TEMPLATE) does not wait on them.
   * A connection in use is closed when it is given back.
   */
  idleOut?: (database: string) => Promise<void>
}

/**
 * A connection in a scope. `execute` is what generic code uses; the rest are this package's own
 * helpers. A session is bound to one database: PostgreSQL has no `USE`.
 */
/** The savepoint around a statement run with `contained`. */
const CONTAINED = 'bma_contained_statement'

/**
 * What a statement run with `readOnly` runs inside. The transaction is read-only, so the server
 * refuses every change (25006). The savepoint makes the statement a subtransaction, where the
 * server never lets the mode go back to read-write: at the top level `SET TRANSACTION READ WRITE`
 * is still taken until the first query has run.
 */
const READ_ONLY = 'bma_read_only_statement'
const BEGIN_READ_ONLY = `BEGIN TRANSACTION READ ONLY; SAVEPOINT ${READ_ONLY}`

export class PgSession implements Session {
  readonly identity: ServerIdentity
  readonly scope: Scope
  readonly target: SessionTarget
  readonly server: ServerConfig
  readonly database: string
  readonly schema: string | null
  readonly shared: DatabaseShared
  readonly pid: number
  #client: AnyClient
  #pooled: boolean
  #log: StatementLog
  #cancel: (pid: number) => Promise<void>
  #onClose: () => void
  #sibling: PgSessionInit['sibling']
  #idleOut: PgSessionInit['idleOut']
  #closed = false
  /** Statements from outside ran on it: the connection is cleaned before it is reused. */
  #dirty = false
  /** `search_path` was set for a schema scope and must be reset. */
  pathSet = false
  /**
   * The schema of the scope when the role's own `search_path` does not have it: `format_type`
   * leaves its types unqualified on this session only, so their names are qualified here.
   */
  addedSchema: string | null = null

  constructor(init: PgSessionInit) {
    this.#client = init.client
    this.#pooled = init.pooled
    this.identity = init.identity
    this.scope = init.scope
    this.server = init.server
    this.database = init.database
    this.schema = init.schema
    this.shared = init.shared
    this.#log = init.log
    this.#cancel = init.cancel
    this.#onClose = init.onClose
    this.#sibling = init.sibling
    this.#idleOut = init.idleOut
    this.pid = (init.client as unknown as { processID?: number }).processID ?? 0
    this.target = { pid: this.pid, database: init.database }
  }

  /** See `PgSessionInit.idleOut`; nothing where the session was made without it. */
  async idleOut(database: string): Promise<void> {
    if (database !== this.database) await this.#idleOut?.(database)
  }

  /** The index of the configured server, for the object references this session produces. */
  get serverIndex(): number {
    return this.server.index
  }

  /** 'I' idle, 'T' in a transaction, 'E' in a failed transaction. */
  get txStatus(): string {
    return stateOf(this.#client).tx
  }

  /** As the server reported with its last ReadyForQuery. */
  get transaction(): TransactionStatus {
    const tx = this.txStatus
    return tx === 'T' ? 'open' : tx === 'E' ? 'failed' : 'idle'
  }

  /** The role the session runs as, and whether it is a superuser. */
  async account(): Promise<SessionAccount> {
    const r = await this.row(
      'SELECT CURRENT_USER, (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER)',
      [],
      'account',
    )
    return { user: r?.[0] ?? '', privileged: r?.[1] === 't' }
  }

  /**
   * The driver's connection, for this package's COPY streams. Whoever takes it marks the session
   * dirty and leaves no statement running on it.
   */
  get driver(): AnyClient {
    this.#check()
    return this.#client
  }

  /** What decides how the server reads a string constant. */
  get standardConformingStrings(): boolean {
    return stateOf(this.#client).scs
  }

  get settings(): Readonly<Record<string, string>> {
    return {
      database: this.database,
      standardConformingStrings: this.standardConformingStrings ? 'on' : 'off',
    }
  }

  #check(): void {
    if (this.#closed) throw new PgEngineError('connection', 'The session was already released')
    const lost = stateOf(this.#client).lost
    if (lost !== null) throw connectionLost(lost)
  }

  /** The connection is gone: nothing more can run on this session, and what it had open is lost. */
  get lost(): boolean {
    return stateOf(this.#client).lost !== null
  }

  /** One statement with parameters (extended protocol), or a script without (simple protocol; the last result). */
  async q(
    text: string,
    params: readonly (string | null)[] = [],
    label?: string,
    /** Always the extended protocol: the text is one statement whatever it contains. */
    single = false,
    /** What the statement log records in place of a text that holds a secret. */
    logAs?: string,
  ): Promise<PgResult> {
    this.#check()
    const started = performance.now()
    const logged: NativeQuery =
      logAs === undefined ? { language: PG_SQL, text, params } : { language: PG_SQL, text: logAs }
    const redacted = logAs === undefined ? {} : { redacted: true }
    try {
      const res = (await this.#client.query({
        text,
        ...(params.length > 0 ? { values: params as (string | null)[] } : {}),
        ...(single ? { queryMode: 'extended' } : {}),
        rowMode: 'array',
      } as QueryArrayConfig<(string | null)[]>)) as unknown as QueryResult<TextRow> | QueryResult<TextRow>[]
      const last = Array.isArray(res) ? (res[res.length - 1] as QueryResult<TextRow>) : res
      const out: PgResult = {
        fields: last.fields ?? [],
        rows: last.rows ?? [],
        rowCount: last.rowCount,
        command: last.command ?? '',
      }
      this.#log.record({
        query: logged,
        ...(label !== undefined ? { label } : {}),
        ms: performance.now() - started,
        rows: out.rowCount,
        ...redacted,
      })
      return out
    } catch (e) {
      // the error is reported before the server says in which state it left the transaction
      await settled(this.#client)
      const error = normalisePgError(e, logAs ?? text)
      this.#log.record({
        query: logged,
        ...(label !== undefined ? { label } : {}),
        ms: performance.now() - started,
        rows: null,
        ...(error ? { error } : {}),
        ...redacted,
      })
      throw e
    }
  }

  async rows(text: string, params: readonly (string | null)[] = [], label?: string): Promise<TextRow[]> {
    return (await this.q(text, params, label)).rows
  }

  /** The first row, or null. */
  async row(text: string, params: readonly (string | null)[] = [], label?: string): Promise<TextRow | null> {
    return (await this.q(text, params, label)).rows[0] ?? null
  }

  /** The first column of the first row, or null. */
  async value(text: string, params: readonly (string | null)[] = [], label?: string): Promise<string | null> {
    return (await this.row(text, params, label))?.[0] ?? null
  }

  /** The type catalogue of this database, loaded once per login and database. */
  async types(reload = false): Promise<TypeMap> {
    if (this.shared.types === null || reload) this.shared.types = await loadTypes(this)
    return this.shared.types
  }

  /** `format_type(oid, typmod)` for each pair, cached. */
  async typeNames(pairs: readonly (readonly [oid: number, typmod: number])[]): Promise<string[]> {
    const cache = this.shared.typeNames
    const missing = new Map<string, readonly [number, number]>()
    for (const p of pairs) {
      const key = `${p[0]}:${p[1]}`
      if (!cache.has(key)) missing.set(key, p)
    }
    if (missing.size > 0) {
      const list = [...missing.values()]
      const rows = await this.rows(
        `SELECT pg_catalog.format_type(t.oid, t.mod)
           FROM ROWS FROM (pg_catalog.unnest($1::pg_catalog.oid[]), pg_catalog.unnest($2::pg_catalog.int4[]))
                WITH ORDINALITY AS t(oid, mod, n)
          ORDER BY t.n`,
        [`{${list.map((p) => p[0]).join(',')}}`, `{${list.map((p) => p[1]).join(',')}}`],
        'type names',
      )
      const types = this.addedSchema === null ? null : await this.types()
      list.forEach((p, i) => {
        const printed = rows[i]?.[0] ?? '???'
        cache.set(`${p[0]}:${p[1]}`, types === null ? printed : qualifiedTypeName(this, types, p[0], printed))
      })
    }
    return pairs.map((p) => cache.get(`${p[0]}:${p[1]}`) as string)
  }

  /**
   * Column metadata of a result: the native type as `format_type` prints it, its representation,
   * and for a column that is a plain table column, the table and column it comes from (what decides
   * whether the result can be edited). One catalogue lookup for the types not yet seen and one for
   * the source columns.
   */
  async columnMeta(fields: readonly FieldDef[]): Promise<ColumnMeta[]> {
    if (fields.length === 0) return []
    const names = await this.typeNames(fields.map((f) => [f.dataTypeID, f.dataTypeModifier] as const))
    let types = await this.types()
    if (fields.some((f) => !types.byOid.has(f.dataTypeID))) types = await this.types(true)
    const sources = new Map<
      string,
      { schema: string; rel: string; kind: string; col: string; notNull: boolean }
    >()
    const wanted = fields.filter((f) => f.tableID !== 0 && f.columnID > 0)
    if (wanted.length > 0) {
      const rows = await this.rows(
        `SELECT a.attrelid, a.attnum, n.nspname, c.relname, c.relkind, a.attname, a.attnotnull
           FROM ROWS FROM (pg_catalog.unnest($1::pg_catalog.oid[]), pg_catalog.unnest($2::pg_catalog.int2[])) AS w(relid, attnum)
           JOIN pg_catalog.pg_attribute a ON a.attrelid = w.relid AND a.attnum = w.attnum AND NOT a.attisdropped
           JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace`,
        [`{${wanted.map((f) => f.tableID).join(',')}}`, `{${wanted.map((f) => f.columnID).join(',')}}`],
        'result columns',
      )
      for (const r of rows) {
        sources.set(`${r[0]}:${r[1]}`, {
          schema: r[2] as string,
          rel: r[3] as string,
          kind: r[4] as string,
          col: r[5] as string,
          notNull: r[6] === 't',
        })
      }
    }
    return fields.map((f, i) => {
      const src = sources.get(`${f.tableID}:${f.columnID}`)
      return {
        name: f.name,
        nativeType: names[i] as string,
        rep: repOfOid(types, f.dataTypeID),
        ...typeRefMember(this, types, f.dataTypeID),
        ...readOnlyMember(types, f.dataTypeID),
        nullable: src === undefined ? null : !src.notNull,
        source:
          src === undefined
            ? null
            : {
                container: ref(
                  this.serverIndex,
                  ['database', this.database],
                  ['schema', src.schema],
                  [RELKIND_KIND[src.kind] ?? 'table', src.rel],
                ),
                field: src.col,
              },
        native: {
          typeOid: f.dataTypeID,
          typmod: f.dataTypeModifier,
          tableOid: f.tableID,
          attnum: f.columnID,
        },
      }
    })
  }

  /**
   * Runs a statement, or a script of several (text without parameters uses the simple protocol and
   * yields one result per statement). Notices the server raised come first. A script stops at its
   * first error, and node-postgres then reports only the error: split scripts before calling when
   * the results of the earlier statements matter. With `unbuffered`, a single statement is read
   * through a cursor in batches.
   */
  async *execute(query: NativeQuery, opts: ExecuteOptions = {}): AsyncIterable<ResultItem> {
    this.#check()
    if (query.language !== PG_SQL) {
      yield {
        kind: 'error',
        error: new PgEngineError('other', `PostgreSQL does not run "${query.language}" queries`).engineError,
      }
      return
    }
    this.#dirty = true
    const started = performance.now()
    const notices: ResultItem[] = []
    // what the server says to this session's own statements around the user's is not the user's
    let own = false
    const onNotice = (n: {
      severity?: string | undefined
      message?: string | undefined
      code?: string | undefined
    }) => {
      if (own) return
      notices.push({
        kind: 'notice',
        level: n.severity === 'WARNING' ? 'warning' : 'info',
        message: n.message ?? '',
        ...(n.code ? { code: n.code } : {}),
      })
    }
    const client = this.#client
    client.on('notice', onNotice)
    const abort = () => void this.#cancel(this.pid).catch(() => {})
    if (opts.signal?.aborted) abort()
    opts.signal?.addEventListener('abort', abort, { once: true })
    const params = textParams(query.params)
    const logged: NativeQuery =
      opts.logAs === undefined ? query : { language: query.language, text: opts.logAs }
    const redacted = opts.logAs === undefined ? {} : { redacted: true }
    let total: number | null = 0
    const st = stateOf(client)
    const tags: string[] = []
    // what the parser refuses of a contained statement is undone to here, so the caller can send another form
    let savepoint = false
    let readOnly = false
    // Ends the read-only transaction whatever the statement did to it (it may have ended it itself).
    const endReadOnly = async () => {
      if (!readOnly) return
      readOnly = false
      own = true
      await client.query('ROLLBACK').catch(() => {})
      await settled(client)
      own = false
    }
    try {
      if (opts.readOnly === true) {
        const refused = (message: string) => new PgEngineError('other', message, { statement: logged.text })
        if (opts.unbuffered === true) throw refused('A read-only statement is not read unbuffered')
        if (st.tx !== 'I') throw refused('A read-only statement cannot run inside a transaction')
        if (split(query.text, { standardConformingStrings: st.scs, psql: false }).length !== 1)
          throw refused('A read-only query takes one statement')
        own = true
        await client.query(BEGIN_READ_ONLY)
        own = false
        readOnly = true
      }
      if (opts.contained === true && opts.unbuffered !== true && st.tx === 'T') {
        await client.query(`SAVEPOINT ${CONTAINED}`)
        savepoint = true
      }
      st.tags = tags
      if (opts.unbuffered === true) {
        // a cursor reads one statement; the server's own refusal ("cannot insert multiple commands
        // into a prepared statement") says nothing a user of the export can act on
        if (split(query.text, { standardConformingStrings: st.scs, psql: false }).length > 1) {
          throw new PgEngineError('other', 'An unbuffered query takes one statement', {
            statement: query.text,
          })
        }
        yield* this.#stream(query.text, params, opts, notices, started)
        return
      }
      const res = (await client.query({
        text: query.text,
        ...(params.length > 0 ? { values: params as (string | null)[] } : {}),
        // the extended protocol takes one statement, whatever the text holds: the server's own rule
        ...(readOnly ? { queryMode: 'extended' } : {}),
        rowMode: 'array',
      } as QueryArrayConfig<(string | null)[]>)) as unknown as QueryResult<TextRow> | QueryResult<TextRow>[]
      const list = Array.isArray(res) ? res : [res]
      st.tags = null
      await endReadOnly()
      if (savepoint && st.tx === 'T') await client.query(`RELEASE SAVEPOINT ${CONTAINED}`).catch(() => {})
      yield* notices.splice(0)
      for (const [n, r] of list.entries()) {
        const fields = r.fields ?? []
        if (fields.length > 0) {
          yield { kind: 'columns', columns: await this.columnMeta(fields) }
          const rows = opts.maxRows !== undefined ? r.rows.slice(0, opts.maxRows) : r.rows
          for (let i = 0; i < rows.length; i += BATCH) {
            yield { kind: 'rows', rows: toCells(fields, rows.slice(i, i + BATCH)) }
          }
        }
        const command = r.command ?? ''
        total = (total ?? 0) + (r.rowCount ?? 0)
        yield {
          kind: 'done',
          affected: AFFECTING.has(command) ? r.rowCount : null,
          insertId: null,
          message: tags[n] ?? commandTag(command, r.rowCount),
          ms: performance.now() - started,
        }
      }
      yield* notices.splice(0)
      this.#log.record({
        query: logged,
        ...(opts.label !== undefined ? { label: opts.label } : {}),
        ms: performance.now() - started,
        rows: total,
        ...redacted,
      })
    } catch (e) {
      // the error is reported before the server says in which state it left the transaction
      await settled(client)
      st.tags = null
      own = false
      await endReadOnly()
      const error = normalisePgError(e, logged.text)
      // only what the parser refused is undone: any other failure is the transaction's, as without the savepoint
      if (savepoint && st.tx === 'E' && error?.kind === 'syntax') {
        await client
          .query(`ROLLBACK TO SAVEPOINT ${CONTAINED}; RELEASE SAVEPOINT ${CONTAINED}`)
          .catch(() => {})
        await settled(client)
      }
      yield* notices.splice(0)
      if (error === null) throw e
      this.#log.record({
        query: logged,
        ...(opts.label !== undefined ? { label: opts.label } : {}),
        ms: performance.now() - started,
        rows: null,
        error,
        ...redacted,
      })
      yield { kind: 'error', error }
    } finally {
      st.tags = null
      // a reader that stopped before the statement's end: the transaction does not stay
      if (readOnly && stateOf(client).lost === null) await endReadOnly()
      client.off('notice', onNotice)
      opts.signal?.removeEventListener('abort', abort)
    }
  }

  async *#stream(
    text: string,
    params: readonly (string | null)[],
    opts: ExecuteOptions,
    notices: ResultItem[],
    started: number,
  ): AsyncIterable<ResultItem> {
    const cursor = this.#client.query(
      new Cursor<TextRow>(text, params as (string | null)[], { rowMode: 'array' }),
    )
    let sent = 0
    let fields: FieldDef[] | null = null
    try {
      for (;;) {
        const want = opts.maxRows !== undefined ? Math.min(BATCH, opts.maxRows - sent) : BATCH
        if (want <= 0) break
        const rows = await cursor.read(want)
        if (fields === null) {
          fields = (cursor as unknown as { _result?: { fields?: FieldDef[] } })._result?.fields ?? []
          yield* notices.splice(0)
          // this connection is busy with the cursor until it is closed: look the columns up on another one
          const described = fields
          if (described.length > 0) {
            yield { kind: 'columns', columns: await this.#sibling((s) => s.columnMeta(described)) }
          }
        }
        if (rows.length === 0) break
        sent += rows.length
        yield { kind: 'rows', rows: toCells(fields, rows) }
        if (rows.length < want) break
      }
    } finally {
      // closing asks the server and waits for its answer: a connection that is gone gives none
      if (stateOf(this.#client).lost === null) {
        const gone = untilGone(this.#client)
        await Promise.race([cursor.close().catch(() => {}), gone.promise])
        gone.off()
      }
    }
    yield* notices.splice(0)
    yield {
      kind: 'done',
      affected: null,
      insertId: null,
      message: null,
      ms: performance.now() - started,
    }
    this.#log.record({
      query: { language: PG_SQL, text, params },
      ...(opts.label !== undefined ? { label: opts.label } : {}),
      ms: performance.now() - started,
      rows: sent,
    })
  }

  /** Marks the connection as carrying state from outside, so it is cleaned before reuse. */
  markDirty(): void {
    this.#dirty = true
  }

  release(): void {
    if (this.#closed) return
    this.#closed = true
    this.#onClose()
    const client = this.#client
    if (!this.#pooled) {
      void (client as Client).end().catch(() => {})
      return
    }
    const pooled = client as PoolClient
    // a connection that is gone does not go back to the pool
    if (stateOf(client).lost !== null) {
      pooled.release(true)
      return
    }
    void this.#clean().then(
      () => pooled.release(),
      () => pooled.release(true),
    )
  }

  /** Leaves a pooled connection as a fresh one would be: no open transaction, no session state from a user. */
  async #clean(): Promise<void> {
    const st = stateOf(this.#client)
    if (st.tx !== 'I') await this.#client.query('ROLLBACK')
    if (this.#dirty) {
      await this.#client.query('DISCARD ALL')
      st.initialised = false
    } else if (this.pathSet) {
      await this.#client.query('RESET search_path')
    }
  }

  destroy(): void {
    if (this.#closed) return
    this.#closed = true
    this.#onClose()
    if (this.#pooled) (this.#client as PoolClient).release(true)
    else void (this.#client as Client).end().catch(() => {})
  }
}

/** The tree kind of a `pg_class.relkind`. */
export const RELKIND_KIND: Record<string, string> = {
  r: 'table',
  p: 'table',
  v: 'view',
  m: 'matview',
  f: 'foreign-table',
  S: 'sequence',
  i: 'index',
  I: 'index',
  c: 'type',
}

function commandTag(command: string, rowCount: number | null): string | null {
  if (command === '') return null
  return rowCount === null ? command : `${command} ${rowCount}`
}

/** The PostgreSQL session behind a generic one; a session of another engine is a programming error. */
export function pg(s: Session): PgSession {
  if (!(s instanceof PgSession)) throw new TypeError('Not a PostgreSQL session')
  return s
}
