import { type EngineError, type EngineErrorKind, engineError } from '@bettermyadmin/engine-api'
import tedious from 'tedious'
import { MSSQL_ENGINE_ID } from '../descriptor/index.ts'

/** An error the engine raises itself (a bad identity, an unknown field): already in neutral form. */
export class MssqlEngineError extends Error {
  constructor(
    readonly kind: EngineErrorKind,
    message: string,
    readonly extra: Partial<EngineError> = {},
  ) {
    super(message)
    this.name = 'MssqlEngineError'
  }

  get engineError(): EngineError {
    return engineError({ engine: MSSQL_ENGINE_ID, kind: this.kind, message: this.message, ...this.extra })
  }
}

/** A server message as the driver hands it to an `errorMessage` listener or puts it on a RequestError. */
export interface ServerMessage {
  number?: number | undefined
  state?: number | undefined
  class?: number | undefined
  message: string
  lineNumber?: number | undefined
  procName?: string | undefined
}

const numbers = (kind: EngineErrorKind, list: readonly number[]): [number, EngineErrorKind][] =>
  list.map((n) => [n, kind])

/** SQL Server error numbers (sys.messages) by neutral kind. */
const KINDS: ReadonlyMap<number, EngineErrorKind> = new Map([
  // login failed; untrusted domain; account disabled, locked, password expired or to be changed
  ...numbers('auth', [18456, 18452, 18470, 18486, 18487, 18488]),
  // cannot open database; database, object, column, procedure, type, schema does not exist
  // 14262: a job, step or schedule of SQL Server Agent that does not exist (or this login may not see)
  ...numbers(
    'not-found',
    [4060, 911, 208, 207, 2812, 3701, 2715, 2760, 15151, 4902, 1088, 15009, 3728, 14262],
  ),
  // syntax; unclosed quote or comment; a batch-only statement not first; the limits of ORDER BY,
  // TOP and OFFSET (what a row limit added to a query can run into)
  ...numbers(
    'syntax',
    [102, 103, 105, 111, 113, 119, 141, 145, 148, 153, 156, 170, 319, 1033, 1038, 104, 10741, 10742, 10744],
  ),
  // duplicate key (constraint, index), reference or check, null in a column that takes none
  ...numbers('constraint', [2627, 2601, 547, 515]),
  // conversions, overflows and truncations of a value; a value for a column the server fills
  // (identity without IDENTITY_INSERT, computed, rowversion); CLR types refusing their text
  ...numbers(
    'invalid-value',
    [
      206, 220, 232, 235, 236, 241, 242, 244, 245, 248, 257, 271, 272, 273, 293, 295, 296, 517, 544, 8101,
      8102, 8114, 8115, 8152, 8169, 2628, 6522, 529, 8170,
      // a password the login's policy refuses (too short, too long, not complex enough)
      15115, 15116, 15117, 15118, 15119, 33062,
    ],
  ),
  // no permission on the object, the database, the statement (KILL: 6102); not allowed to see the database
  ...numbers('permission', [229, 230, 262, 297, 300, 916, 3704, 15247, 15406, 21089, 5011, 1834, 6102]),
  // the object, database, column, index, login or user is already there; deadlock victim; snapshot conflict
  ...numbers('conflict', [2714, 1801, 2705, 1913, 15025, 15023, 2759, 1205, 3960, 1779, 1781]),
  // lock request time out period exceeded (SET LOCK_TIMEOUT)
  ...numbers('busy', [1222]),
])

export function kindOfNumber(n: number | undefined): EngineErrorKind {
  if (n === undefined) return 'other'
  // XML parsing
  if (n >= 9400 && n <= 9499) return 'invalid-value'
  return KINDS.get(n) ?? 'other'
}

export function fromServerMessage(m: ServerMessage, statement: string | null = null): EngineError {
  const inProcedure = m.procName !== undefined && m.procName !== ''
  // a line is counted in what ran: the batch, or the body of the procedure that failed
  const line = m.lineNumber !== undefined && m.lineNumber > 0 ? m.lineNumber : null
  return engineError({
    engine: MSSQL_ENGINE_ID,
    kind: kindOfNumber(m.number),
    message: m.message,
    code: m.number === undefined ? null : String(m.number),
    statement,
    line: inProcedure ? null : line,
    detail: inProcedure ? `${m.procName}${line === null ? '' : `, line ${line}`}` : null,
  })
}

const NETWORK: Readonly<Record<string, EngineErrorKind>> = {
  ESOCKET: 'connection',
  ECONNCLOSED: 'connection',
  ECLOSE: 'connection',
  EINSTLOOKUP: 'connection',
  ETIMEOUT: 'timeout',
  ELOGIN: 'auth',
}

/**
 * The neutral form of what the driver threw; null when it is not a database or connection error.
 * A login refused because the database is not there comes as a ConnectionError whose server
 * message is only known from the `errorMessage` events of the connection: the connection attaches
 * it as `server` before throwing.
 */
export function normaliseMssqlError(e: unknown, statement: string | null = null): EngineError | null {
  if (e instanceof MssqlEngineError) {
    const error = e.engineError
    return statement !== null && error.statement === null ? { ...error, statement } : error
  }
  // one batch that draws several messages is rejected with all of them (an unbalanced parenthesis
  // gives 102 and then 105); the first is the server's own diagnosis
  if (e instanceof AggregateError && e.errors.length > 0) return normaliseMssqlError(e.errors[0], statement)
  if (e instanceof tedious.RequestError) {
    if (e.code === 'ECANCEL')
      return engineError({ engine: MSSQL_ENGINE_ID, kind: 'cancelled', message: e.message, statement })
    if (e.code === 'ETIMEOUT')
      return engineError({ engine: MSSQL_ENGINE_ID, kind: 'timeout', message: e.message, statement })
    if (e.number === undefined) {
      return engineError({
        engine: MSSQL_ENGINE_ID,
        kind: e.code !== undefined ? (NETWORK[e.code] ?? 'other') : 'other',
        message: e.message,
        code: e.code ?? null,
        statement,
      })
    }
    return fromServerMessage(
      {
        number: e.number,
        state: e.state,
        class: e.class,
        message: e.message,
        lineNumber: e.lineNumber,
        procName: e.procName,
      },
      statement,
    )
  }
  if (e instanceof tedious.ConnectionError) {
    const server = (e as { server?: ServerMessage }).server
    if (server !== undefined) return fromServerMessage(server, statement)
    return engineError({
      engine: MSSQL_ENGINE_ID,
      kind: e.code !== undefined ? (NETWORK[e.code] ?? 'connection') : 'connection',
      message: e.message,
      code: e.code ?? null,
      statement,
    })
  }
  return null
}
