import type { Executed } from '@bettermyadmin/contracts'
import { type NativeQuery, type ResultItem, engineError } from '@bettermyadmin/engine-api'
import type {
  ExecuteOptions,
  Scope,
  ServerConfig,
  ServerIdentity,
  Session,
  SessionAccount,
  SessionTarget,
  StatementLog,
} from '@bettermyadmin/engine-api/server'
import { splitSql } from '@bettermyadmin/sql-lexer'
import { MYSQL_SQL } from '../../descriptor/index.ts'
import { columnMeta } from '../columns.ts'
import { normaliseMysqlError } from '../errors.ts'
import { serverIdentity } from '../version.ts'
import { type Conn, hostOf } from './connection.ts'
import { toCell } from './field-meta.ts'
import type { HostMysqlError } from './host.ts'

/**
 * The statement log of a request as an engine sees it. The MySQL connection layer writes the
 * request's `Executed` list itself (the Debug SQL console and the parity tests read it), so its
 * connector takes the list out of this object instead of calling `record`.
 */
export class ExecutedLog implements StatementLog {
  readonly entries: Executed[]

  constructor(entries: Executed[]) {
    this.entries = entries
  }

  record(entry: Parameters<StatementLog['record']>[0]): void {
    this.entries.push({ sql: entry.query.text, ms: entry.ms, label: entry.label ?? '' })
  }
}

/**
 * A MySQL connection as generic code may use it (docs/architecture/18-multi-engine.md#connector-and-sessions).
 * MySQL page services keep the richer `Conn` underneath, which `connOf` hands them.
 */
export class MysqlSession implements Session {
  readonly conn: Conn
  readonly scope: Scope
  readonly server: ServerConfig
  /** The MySQL protocol reports the transaction state with each reply, but `Conn` does not keep it. */
  readonly transaction = null

  /** `server`: the configured server, or only its index where the configuration is not at hand. */
  constructor(conn: Conn, scope: Scope, server: number | ServerConfig) {
    this.conn = conn
    this.scope = scope
    this.server = typeof server === 'number' ? { index: server, engine: 'mysql' } : server
  }

  /** What the SQL language port reads: the connection's sql_mode, collation and character set. */
  get settings(): Readonly<Record<string, string>> {
    const info = this.conn.serverInfo
    const collation = info?.collationConnection ?? ''
    return {
      sqlMode: info?.sqlMode ?? '',
      collation,
      charset: collation.split('_')[0] ?? '',
    }
  }

  get identity(): ServerIdentity {
    const info = this.conn.serverInfo
    return serverIdentity(info?.version ?? '', info?.versionComment ?? '')
  }

  /**
   * The account the server authenticated the login as (`CURRENT_USER()`, without its host), and
   * whether it reads the grant tables: phpMyAdmin's test for a superuser
   * (DatabaseInterface::isSuperUser).
   */
  async account(): Promise<SessionAccount> {
    const current = (await this.conn.value('SELECT CURRENT_USER()', 'engine.account')) ?? ''
    const at = current.lastIndexOf('@')
    const privileged = await this.conn.value('SELECT 1 FROM mysql.user LIMIT 1', 'engine.account').then(
      (v) => v !== null && v !== '' && v !== '0',
      () => false,
    )
    return { user: at < 0 ? current : current.slice(0, at), privileged }
  }

  get target(): SessionTarget {
    return { threadId: this.conn.threadId }
  }

  async *execute(query: NativeQuery, opts: ExecuteOptions = {}): AsyncIterable<ResultItem> {
    if (query.language !== MYSQL_SQL) throw new TypeError(`Not a query language of MySQL: ${query.language}`)
    if (query.params !== undefined && query.params.length > 0)
      throw new TypeError('A MySQL session takes the statement as text, without parameters')
    if (opts.unbuffered === true && splitSql(query.text).length > 1) {
      yield {
        kind: 'error',
        error: engineError({
          engine: 'mysql',
          kind: 'other',
          message: 'An unbuffered query takes one statement',
          statement: query.text,
        }),
      }
      return
    }
    // Not offered (no `query.readOnly`): START TRANSACTION READ ONLY ends at the first statement that
    // commits implicitly, which then runs, and the session's own read-only mode is a setting the
    // statement can change back. A statement asked to be read-only is never run in any other way.
    if (opts.readOnly === true) {
      yield {
        kind: 'error',
        error: engineError({
          engine: 'mysql',
          kind: 'other',
          message: 'MySQL does not run a statement read-only',
          statement: query.text,
        }),
      }
      return
    }
    let result: Awaited<ReturnType<Conn['query']>>
    try {
      result = await this.conn.query(query.text, opts.label ?? 'engine.execute')
    } catch (e) {
      const error = hostOf(this.conn).isMysqlError(e) ? mysqlErrorOf(e) : normaliseMysqlError(e, query.text)
      if (error === null) throw e
      yield { kind: 'error', error }
      return
    }
    for (const set of result.resultSets) {
      yield { kind: 'columns', columns: set.fields.map((f) => columnMeta(f, this.server.index)) }
      const rows = opts.maxRows !== undefined ? set.rows.slice(0, opts.maxRows) : set.rows
      yield { kind: 'rows', rows: rows.map((row) => row.map((v, i) => toCell(v, set.fields[i] as never))) }
      yield { kind: 'done', affected: null, insertId: null, message: null, ms: result.ms }
    }
    if (result.header !== null || result.resultSets.length === 0) {
      const h = result.header
      yield {
        kind: 'done',
        affected: h?.affectedRows ?? null,
        insertId: h !== null && h !== undefined && h.insertId !== '0' ? h.insertId : null,
        message: h !== null && h !== undefined && h.info !== '' ? h.info : null,
        ms: result.ms,
      }
    }
  }

  release(): void {
    this.conn.release()
  }

  destroy(): void {
    this.conn.destroy()
  }
}

/** The neutral form of the API's `MysqlError` (its `errno` and `sqlstate` are in the envelope's extra). */
export function mysqlErrorOf(e: HostMysqlError) {
  const { errno, sqlstate, sql } = (e.extra ?? {}) as { errno?: number; sqlstate?: string; sql?: string }
  return normaliseMysqlError(
    { errno: errno ?? 0, message: e.message, ...(sqlstate !== undefined ? { sqlState: sqlstate } : {}) },
    sql ?? null,
  )
}

/**
 * The MySQL connection of a session, for the MySQL page services. A session of another engine is a
 * programming error: such a page is reached only on a MySQL server.
 */
export function connOf(session: Session): Conn {
  if (!(session instanceof MysqlSession)) throw new TypeError('Not a session of the MySQL engine')
  return session.conn
}
