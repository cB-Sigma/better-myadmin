/**
 * One connection of the driver. The only file that talks to tedious: it opens the connection,
 * runs a batch and hands back what the server sends in the order it sends it, as cells.
 */
import { readFileSync } from 'node:fs'
import { type Cell, type ColumnMeta, type Representation, binaryCell } from '@bettermyadmin/engine-api'
import type { Credentials, ServerConfig } from '@bettermyadmin/engine-api/server'
import tedious from 'tedious'
import valueParser from 'tedious/lib/value-parser.js'
import { MssqlEngineError, type ServerMessage } from './errors.ts'

// Exact numerics, money and the date and time types arrive as the server's own text instead of
// JavaScript numbers and Dates (patches/tedious@20.4.4.patch): no digit, tick or offset is lost.
;(valueParser as unknown as { setTextValues(on: boolean): void }).setTextValues(true)

/** A parameter: text (sent as nvarchar, converted by the server), bytes or null. */
export type Param = string | null | Uint8Array

const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')

const ENCRYPT = ['strict', 'mandatory', 'optional'] as const

/** `Servers[i]` as this engine reads it. */
export function mssqlServerSettings(server: ServerConfig) {
  const encrypt = str(server.encrypt)
  return {
    host: str(server.host) || 'localhost',
    port: Number.parseInt(str(server.port), 10) || 1433,
    defaultDatabase: str(server.default_database) || 'master',
    encrypt: ((ENCRYPT as readonly string[]).includes(encrypt)
      ? encrypt
      : 'mandatory') as (typeof ENCRYPT)[number],
    trustServerCertificate: server.trust_server_certificate === true,
    sslCa: str(server.ssl_ca),
    hostNameInCertificate: str(server.host_name_in_certificate),
    applicationName: str(server.application_name) || 'BetterMyAdmin',
    showSystemObjects: server.show_system_objects === true,
    connectTimeoutMs: (Number.parseInt(str(server.connect_timeout), 10) || 15) * 1000,
  }
}

/** A column of a result as the driver describes it. */
export interface TdsColumn {
  colName: string
  type: { name: string }
  dataLength?: number | undefined
  precision?: number | undefined
  scale?: number | undefined
  flags?: number | undefined
  udtInfo?: { typeName?: string } | undefined
}

/** The driver's type names (TDS tokens) as T-SQL names and representations. */
const TDS: Readonly<Record<string, [string, Representation]>> = {
  Bit: ['bit', 'boolean'],
  BitN: ['bit', 'boolean'],
  TinyInt: ['tinyint', 'integer'],
  SmallInt: ['smallint', 'integer'],
  Int: ['int', 'integer'],
  BigInt: ['bigint', 'integer'],
  DecimalN: ['decimal', 'decimal'],
  Decimal: ['decimal', 'decimal'],
  NumericN: ['numeric', 'decimal'],
  Numeric: ['numeric', 'decimal'],
  Money: ['money', 'decimal'],
  MoneyN: ['money', 'decimal'],
  SmallMoney: ['smallmoney', 'decimal'],
  Float: ['float', 'float'],
  FloatN: ['float', 'float'],
  Real: ['real', 'float'],
  Char: ['char', 'text'],
  VarChar: ['varchar', 'text'],
  NChar: ['nchar', 'text'],
  NVarChar: ['nvarchar', 'text'],
  Text: ['text', 'text'],
  NText: ['ntext', 'text'],
  Xml: ['xml', 'text'],
  Binary: ['binary', 'bytes'],
  VarBinary: ['varbinary', 'bytes'],
  Image: ['image', 'bytes'],
  Date: ['date', 'date'],
  Time: ['time', 'time'],
  DateTime: ['datetime', 'timestamp'],
  DateTimeN: ['datetime', 'timestamp'],
  SmallDateTime: ['smalldatetime', 'timestamp'],
  DateTime2: ['datetime2', 'timestamp'],
  DateTimeOffset: ['datetimeoffset', 'timestamp'],
  UniqueIdentifier: ['uniqueidentifier', 'text'],
  Variant: ['sql_variant', 'opaque'],
  UDT: ['udt', 'bytes'],
}
const INT_N: Readonly<Record<number, string>> = { 1: 'tinyint', 2: 'smallint', 4: 'int', 8: 'bigint' }
const isReal = (c: TdsColumn) => c.type.name === 'Real' || (c.type.name === 'FloatN' && c.dataLength === 4)

/** A result column of a batch. TDS does not say which table a column comes from: `source` is null. */
export function tdsColumnMeta(c: TdsColumn): ColumnMeta {
  let [nativeType, rep] = TDS[c.type.name] ?? [c.type.name.toLowerCase(), 'opaque' as Representation]
  if (c.type.name === 'IntN') [nativeType, rep] = [INT_N[c.dataLength ?? 4] ?? 'int', 'integer']
  else if (isReal(c)) nativeType = 'real'
  else if (c.type.name === 'MoneyN' && c.dataLength === 4) nativeType = 'smallmoney'
  else if (c.type.name === 'DateTimeN' && c.dataLength === 4) nativeType = 'smalldatetime'
  else if (c.type.name === 'UDT' && c.udtInfo?.typeName) nativeType = c.udtInfo.typeName
  return {
    name: c.colName,
    nativeType,
    rep,
    nullable: c.flags === undefined ? null : (c.flags & 0x01) === 0x01,
    source: null,
  }
}

/** The shortest text that reads back as the same float32 (a `real` arrives widened to a double). */
export function realText(v: number): string {
  if (!Number.isFinite(v)) return String(v)
  for (let p = 1; p <= 9; p++) {
    const t = String(Number(v.toPrecision(p)))
    if (Math.fround(Number(t)) === v) return t
  }
  return String(v)
}

/** The driver's value as a cell. */
export function cellOfValue(v: unknown): Cell {
  if (v === null || v === undefined) return null
  if (typeof v === 'string') return v
  // a double prints as the shortest text that reads back the same
  if (typeof v === 'number') return String(v)
  if (typeof v === 'boolean') return v ? '1' : '0'
  if (typeof v === 'bigint') return v.toString()
  if (v instanceof Uint8Array) return binaryCell(v)
  // not reached with text values on; kept so that a value is never dropped
  if (v instanceof Date) return v.toISOString()
  return String(v)
}

/** The cells of a row, by the columns' types. */
export function cellsOf(cols: readonly TdsColumn[] | undefined, row: readonly unknown[]): Cell[] {
  return row.map((v, i) => {
    const c = cols?.[i]
    if (typeof v === 'number' && c !== undefined && isReal(c)) return realText(v)
    return cellOfValue(v)
  })
}

/** What a batch sends back, in order. */
export type RunEvent =
  | { t: 'columns'; columns: TdsColumn[] }
  | { t: 'rows'; rows: unknown[][] }
  /** A statement ended: with the rows it affected, or null when it reports none (a result, NOCOUNT). */
  | { t: 'done'; rowCount: number | null; hadResult: boolean }
  | { t: 'info'; message: ServerMessage }
  /** A failure message where the server sent it; the request is still rejected with the first one. */
  | { t: 'error'; message: ServerMessage }

/** Rows handed over at a time, and how many such pieces may wait before the server is paused. */
const CHUNK = 500
const HIGH_WATER = 8

let nextConnId = 1
/** Open connections by id, for `Connector.cancel`: an attention is sent on the connection itself. */
const LIVE = new Map<number, MssqlConn>()

export const liveConn = (id: number): MssqlConn | undefined => LIVE.get(id)

export class MssqlConn {
  readonly id = nextConnId++
  closed = false
  /** The database the connection was opened in; a pooled connection is returned to it. */
  readonly database: string
  private serverErrors: ServerMessage[] = []
  /** Each run waits for the one before it: a connection runs one request at a time. */
  private tail: Promise<void> = Promise.resolve()
  private request: tedious.Request | null = null

  private constructor(
    readonly c: tedious.Connection,
    database: string,
  ) {
    this.database = database
  }

  static open(server: ServerConfig, creds: Credentials, database: string): Promise<MssqlConn> {
    const s = mssqlServerSettings(server)
    const c = new tedious.Connection({
      server: s.host,
      authentication: { type: 'default', options: { userName: creds.user, password: creds.password } },
      options: {
        port: s.port,
        database,
        encrypt: s.encrypt === 'strict' ? 'strict' : s.encrypt === 'mandatory',
        trustServerCertificate: s.trustServerCertificate,
        ...(s.sslCa !== '' ? { cryptoCredentialsDetails: { ca: readFileSync(s.sslCa) } } : {}),
        ...(s.hostNameInCertificate !== '' ? { serverName: s.hostNameInCertificate } : {}),
        appName: s.applicationName,
        rowCollectionOnRequestCompletion: false,
        rowCollectionOnDone: false,
        useColumnNames: false,
        camelCaseColumns: false,
        connectTimeout: s.connectTimeoutMs,
        // a statement runs until it ends or is cancelled
        requestTimeout: 0,
      },
    })
    const conn = new MssqlConn(c, database)
    c.on('errorMessage', (m: ServerMessage) => conn.serverErrors.push(m))
    c.on('end', () => conn.gone())
    c.on('error', () => conn.gone())
    return new Promise((resolve, reject) => {
      c.connect((err) => {
        if (err) {
          // the reason the database gives (4060: it cannot be opened) says more than the 18456
          // that follows it
          const reason =
            conn.serverErrors.find((m) => m.number === 4060) ??
            conn.serverErrors.find((m) => m.number !== 18456) ??
            conn.serverErrors[0]
          if (reason !== undefined) Object.assign(err, { server: reason })
          conn.gone()
          reject(err)
          return
        }
        LIVE.set(conn.id, conn)
        resolve(conn)
      })
    })
  }

  private gone(): void {
    this.closed = true
    LIVE.delete(this.id)
  }

  /** Inside a transaction, as the server reported its begin, commit and rollback. */
  get inTransaction(): boolean {
    return (this.c as unknown as { inTransaction: boolean }).inTransaction === true
  }

  get running(): boolean {
    return this.request !== null
  }

  private async lock(): Promise<() => void> {
    const before = this.tail
    let free!: () => void
    this.tail = new Promise<void>((resolve) => {
      free = resolve
    })
    await before
    return free
  }

  /**
   * Runs text and yields what comes back. Without parameters the text is sent as a batch, which
   * keeps what it SETs for the session; with parameters (`@p0`, `@p1`, …) it goes through
   * sp_executesql. A failure is thrown after everything that arrived before it was yielded. When
   * the reader stops early, the request is cancelled and the connection stays usable. The signal
   * cancels this request and no other: one that fired while the run waited for its turn keeps the
   * text from being sent at all.
   */
  async *run(
    text: string,
    params?: readonly Param[],
    signal?: AbortSignal,
  ): AsyncGenerator<RunEvent, void, void> {
    const free = await this.lock()
    if (this.closed) {
      free()
      throw new MssqlEngineError('connection', 'The connection to the server is closed')
    }
    if (signal?.aborted) {
      free()
      throw new MssqlEngineError('cancelled', 'The statement was cancelled before it was sent')
    }
    const queue: RunEvent[] = []
    let rows: unknown[][] = []
    let finished = false
    let failure: unknown = null
    let paused = false
    let wake: (() => void) | null = null
    const notify = () => {
      wake?.()
      wake = null
    }
    const flush = () => {
      if (rows.length > 0) queue.push({ t: 'rows', rows })
      rows = []
    }
    const push = (e: RunEvent) => {
      flush()
      queue.push(e)
      notify()
    }
    let open = false
    const request = new tedious.Request(text, (err) => {
      this.c.removeListener('infoMessage', onInfo)
      this.c.removeListener('errorMessage', onError)
      this.request = null
      flush()
      failure = err ?? null
      finished = true
      notify()
    })
    const onInfo = (m: ServerMessage) => push({ t: 'info', message: m })
    const onError = (m: ServerMessage) => push({ t: 'error', message: m })
    this.c.on('infoMessage', onInfo)
    this.c.on('errorMessage', onError)
    params?.forEach((p, i) => {
      if (p instanceof Uint8Array) {
        request.addParameter(`p${i}`, tedious.TYPES.VarBinary, Buffer.from(p), {
          length: Number.POSITIVE_INFINITY,
        })
      } else request.addParameter(`p${i}`, tedious.TYPES.NVarChar, p, { length: Number.POSITIVE_INFINITY })
    })
    request.on('columnMetadata', ((columns: TdsColumn[]) => {
      open = true
      push({ t: 'columns', columns })
    }) as never)
    request.on('row', (columns: { value: unknown }[]) => {
      rows.push(columns.map((x) => x.value))
      if (rows.length >= CHUNK) {
        flush()
        notify()
        if (queue.length >= HIGH_WATER && !paused) {
          paused = true
          request.pause()
        }
      }
    })
    const done = (rowCount: number | undefined) => {
      if (open || rowCount !== undefined) push({ t: 'done', rowCount: rowCount ?? null, hadResult: open })
      open = false
    }
    request.on('done', done)
    request.on('doneInProc', done)
    this.serverErrors = []
    this.request = request
    const abort = () => {
      if (this.request === request && !this.closed) this.c.cancel()
    }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      if (params === undefined || params.length === 0) this.c.execSqlBatch(request)
      else this.c.execSql(request)
      for (;;) {
        const next = queue.shift()
        if (next !== undefined) {
          if (paused && queue.length < HIGH_WATER / 2) {
            paused = false
            request.resume()
          }
          yield next
          continue
        }
        if (finished) break
        await new Promise<void>((resolve) => {
          wake = resolve
        })
      }
      if (failure !== null) throw failure
    } finally {
      if (!finished) {
        // the reader left: stop the statement and wait until the connection is free again
        if (paused) request.resume()
        this.c.cancel()
        while (!finished && !this.closed) {
          queue.length = 0
          await new Promise<void>((resolve) => {
            wake = resolve
            // a connection that died says nothing more
            setTimeout(resolve, 250)
          })
        }
      }
      signal?.removeEventListener('abort', abort)
      free()
    }
  }

  /** The rows of every result of the text, as cells. */
  async rows(text: string, params?: readonly Param[]): Promise<Cell[][]> {
    const out: Cell[][] = []
    let columns: TdsColumn[] | undefined
    for await (const e of this.run(text, params)) {
      if (e.t === 'columns') columns = e.columns
      else if (e.t === 'rows') for (const r of e.rows) out.push(cellsOf(columns, r))
    }
    return out
  }

  /** Runs text for its effect. */
  async exec(text: string, params?: readonly Param[]): Promise<void> {
    for await (const _ of this.run(text, params)) {
      // nothing is read
    }
  }

  /** Sends an attention for the request that is running; false when none is. */
  cancel(): boolean {
    if (this.request === null || this.closed) return false
    return this.c.cancel()
  }

  /**
   * The connection as it was after sign-in: temporary tables, SET options and session context are
   * gone, an open transaction is rolled back and the database is the one it was opened in.
   */
  async reset(): Promise<void> {
    const free = await this.lock()
    try {
      if (this.closed) throw new MssqlEngineError('connection', 'The connection to the server is closed')
      await new Promise<void>((resolve, reject) => {
        this.c.reset((err) => (err ? reject(err) : resolve()))
      })
    } finally {
      free()
    }
  }

  close(): void {
    if (this.closed) return
    this.gone()
    this.c.close()
  }
}
