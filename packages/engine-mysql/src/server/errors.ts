import { type EngineError, type EngineErrorKind, engineError } from '@bettermyadmin/engine-api'
import { MYSQL_ENGINE_ID } from '../descriptor/index.ts'

/** What the driver throws for a server or client error (mysql2's QueryError, mysqli's errno/sqlstate). */
export interface MysqlErrorShape {
  errno?: number
  sqlState?: string
  sqlMessage?: string
  message: string
  /** Node's network error code, before any handshake. */
  code?: string
}

const KINDS: ReadonlyArray<readonly [EngineErrorKind, readonly number[]]> = [
  // ER_ACCESS_DENIED_ERROR, ER_ACCESS_DENIED_NO_PASSWORD_ERROR, ER_ACCOUNT_HAS_BEEN_LOCKED, ER_MUST_CHANGE_PASSWORD_LOGIN,
  // CR_AUTH_PLUGIN_ERR (the client's own refusal: connection/public-key.ts)
  ['auth', [1045, 1698, 3118, 1862, 2061]],
  // ER_DBACCESS_DENIED_ERROR, ER_TABLEACCESS_DENIED_ERROR, ER_COLUMNACCESS_DENIED_ERROR,
  // ER_SPECIFIC_ACCESS_DENIED_ERROR, ER_PROCACCESS_DENIED_ERROR
  ['permission', [1044, 1142, 1143, 1227, 1370]],
  // ER_BAD_DB_ERROR, ER_BAD_TABLE_ERROR, ER_NO_SUCH_TABLE, ER_BAD_FIELD_ERROR, ER_SP_DOES_NOT_EXIST, ER_NO_SUCH_USER
  ['not-found', [1049, 1051, 1146, 1054, 1305, 1449]],
  // ER_DB_CREATE_EXISTS, ER_TABLE_EXISTS_ERROR, ER_DUP_FIELDNAME, ER_DUP_KEYNAME, ER_SP_ALREADY_EXISTS
  ['conflict', [1007, 1050, 1060, 1061, 1304]],
  // ER_PARSE_ERROR, ER_SYNTAX_ERROR, ER_EMPTY_QUERY
  ['syntax', [1064, 1149, 1065]],
  // ER_BAD_NULL_ERROR, ER_DUP_ENTRY, ER_NO_REFERENCED_ROW(_2), ER_ROW_IS_REFERENCED(_2), ER_CHECK_CONSTRAINT_VIOLATED
  ['constraint', [1048, 1062, 1216, 1217, 1451, 1452, 3819, 4025]],
  // ER_QUERY_INTERRUPTED
  ['cancelled', [1317]],
  // ER_CON_COUNT_ERROR, ER_SERVER_SHUTDOWN, CR_CONNECTION_ERROR, CR_CONN_HOST_ERROR, CR_UNKNOWN_HOST,
  // CR_SERVER_GONE_ERROR, CR_SERVER_LOST
  ['connection', [1040, 1053, 2002, 2003, 2005, 2006, 2013]],
  // ER_QUERY_TIMEOUT, MariaDB ER_STATEMENT_TIMEOUT
  ['timeout', [3024, 1969]],
  // a lock that was not given in the time allowed: ER_LOCK_WAIT_TIMEOUT, ER_LOCK_NOWAIT
  ['busy', [1205, 3572]],
]

const NETWORK: Readonly<Record<string, EngineErrorKind>> = {
  ECONNREFUSED: 'connection',
  EHOSTUNREACH: 'connection',
  ENOTFOUND: 'connection',
  ENOENT: 'connection',
  EAI_AGAIN: 'connection',
  ECONNRESET: 'connection',
  ETIMEDOUT: 'timeout',
}

export function mysqlErrorKind(errno: number): EngineErrorKind {
  for (const [kind, numbers] of KINDS) if (numbers.includes(errno)) return kind
  return 'other'
}

/**
 * Where a syntax error is in the statement, as an offset in characters: the server names the text
 * the parser stopped at (at most 80 bytes of it) and the line that text starts on, and that text is
 * looked up from the start of that line. Null when the message does not say, or the text is not
 * found as it is (the server prints it in its own character set).
 */
export function mysqlSyntaxErrorPosition(message: string, statement: string): number | null {
  // `near '…' at line N` at the end, found in two steps: one regex for it takes quadratic time on
  // a message with many `near '` in it
  const tail = /' at line (\d+)$/.exec(message)
  if (tail === null) return null
  const open = message.indexOf("near '")
  if (open < 0 || open + 6 > tail.index) return null
  const near = message.slice(open + 6, tail.index)
  let lineStart = 0
  for (let line = 1; line < Number(tail[1]); line++) {
    const next = statement.indexOf('\n', lineStart)
    if (next < 0) return null
    lineStart = next + 1
  }
  // nothing after the place: the statement ended where more was expected
  if (near === '') return statement.length
  const at = statement.indexOf(near, lineStart)
  return at < 0 ? null : at
}

/**
 * The neutral form of something the MySQL driver threw; null when it is not a database or
 * connection error. The `MYSQL_ERROR` envelope the API answers is not made from this: it keeps
 * `errno` and `sqlstate` as phpMyAdmin prints them.
 */
export function normaliseMysqlError(e: unknown, statement: string | null = null): EngineError | null {
  if (typeof e !== 'object' || e === null) return null
  const err = e as Partial<MysqlErrorShape>
  if (typeof err.errno === 'number') {
    const message = err.sqlMessage ?? err.message ?? ''
    // ER_PARSE_ERROR
    const position =
      err.errno === 1064 && statement !== null ? mysqlSyntaxErrorPosition(message, statement) : null
    // the parser and the routines say which line of the statement they stopped on
    const at = /\bat line (\d+)$/.exec(message)
    const line = at === null ? null : Number(at[1])
    return engineError({
      engine: MYSQL_ENGINE_ID,
      kind: mysqlErrorKind(err.errno),
      message,
      code: String(err.errno),
      sqlState: err.sqlState ?? null,
      statement,
      ...(position !== null ? { position } : {}),
      ...(line !== null ? { line } : {}),
    })
  }
  const kind = typeof err.code === 'string' ? NETWORK[err.code] : undefined
  if (kind === undefined) return null
  return engineError({
    engine: MYSQL_ENGINE_ID,
    kind,
    message: err.message ?? '',
    code: err.code ?? null,
    statement,
  })
}
