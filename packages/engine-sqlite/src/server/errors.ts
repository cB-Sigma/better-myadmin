import { type EngineError, type EngineErrorKind, engineError } from '@bettermyadmin/engine-api'
import { SQLITE_ENGINE_ID } from '../descriptor/index.ts'
import { FileRuleError } from './files.ts'
import type { ErrorReply } from './protocol.ts'

/** An error of this engine, SQLite's or its own (a bad identity, a refused file): already in neutral form. */
export class SqliteEngineError extends Error {
  constructor(
    readonly kind: EngineErrorKind,
    message: string,
    readonly extra: Partial<EngineError> = {},
  ) {
    super(message)
    this.name = 'SqliteEngineError'
  }

  get engineError(): EngineError {
    return engineError({ engine: SQLITE_ENGINE_ID, kind: this.kind, message: this.message, ...this.extra })
  }
}

/** SQLite's primary result codes (the low byte of an extended code) by neutral kind. */
const PRIMARY: Readonly<Record<number, EngineErrorKind>> = {
  // SQLITE_PERM, SQLITE_READONLY, SQLITE_AUTH
  3: 'permission',
  8: 'permission',
  23: 'permission',
  // SQLITE_BUSY, SQLITE_LOCKED: another connection holds the lock and the busy timeout ran out
  5: 'busy',
  6: 'busy',
  // SQLITE_INTERRUPT
  9: 'cancelled',
  // SQLITE_CANTOPEN
  14: 'connection',
  // SQLITE_TOOBIG, SQLITE_MISMATCH
  18: 'invalid-value',
  20: 'invalid-value',
  // SQLITE_CONSTRAINT
  19: 'constraint',
}

/** SQLITE_CONSTRAINT_DATATYPE: a value a STRICT table does not take in that column. */
const CONSTRAINT_DATATYPE = 3091

/**
 * SQLITE_ERROR is every error of the SQL itself, told apart by its message only. The messages are
 * SQLite's own and not translated.
 */
const MESSAGES: readonly [RegExp, EngineErrorKind][] = [
  [/syntax error|^incomplete input|^unrecognized token|^unterminated /, 'syntax'],
  [/^no such |has no column named |^unknown database |^no tables specified/, 'not-found'],
  [/ already exists$|is already in use$|^duplicate column name/, 'conflict'],
  [/^not authorized|^access to .* is prohibited|may not be (dropped|modified|altered|indexed)/, 'permission'],
  [/^(integer|string or blob) (overflow|too big)|^datatype mismatch/, 'invalid-value'],
  [/^interrupted$/, 'cancelled'],
]

export function kindOfSqliteError(errcode: number, message: string): EngineErrorKind {
  if (errcode === CONSTRAINT_DATATYPE) return 'invalid-value'
  const primary = PRIMARY[errcode & 0xff]
  if (primary !== undefined) return primary
  if ((errcode & 0xff) === 1) {
    for (const [pattern, kind] of MESSAGES) if (pattern.test(message)) return kind
  }
  return 'other'
}

const REFUSED: Readonly<Record<NonNullable<ErrorReply['refused']>, EngineErrorKind>> = {
  'not-found': 'not-found',
  permission: 'permission',
  config: 'other',
  // a value that cannot be bound, a text that is not one statement
  invalid: 'invalid-value',
}

/** What SQLite's short message leaves unsaid about a refusal of this engine's own making. */
function hintOf(message: string, statement: string | undefined): { hint?: string } {
  // extension loading is switched off on every connection: SQLite says only "not authorized"
  if (/^not authorized/.test(message) && statement !== undefined && /\bload_extension\b/i.test(statement))
    return { hint: 'Extensions cannot be loaded on this server: load_extension() is switched off.' }
  return {}
}

/** What the connection process answered a failed request with, as an error of this engine. */
export function errorOfReply(reply: ErrorReply, statement?: string): SqliteEngineError {
  const extra = statement === undefined ? {} : { statement }
  if (reply.errcode === null)
    return new SqliteEngineError(REFUSED[reply.refused ?? 'invalid'], reply.message, extra)
  return new SqliteEngineError(kindOfSqliteError(reply.errcode, reply.message), reply.message, {
    ...extra,
    code: String(reply.errcode),
    ...hintOf(reply.message, statement),
  })
}

/** A refusal of the file rules as an error of this engine. */
export function errorOfFileRule(e: FileRuleError): SqliteEngineError {
  return new SqliteEngineError(
    e.kind === 'not-found' ? 'not-found' : e.kind === 'refused' ? 'permission' : 'other',
    e.kind === 'config' ? `The file rules of this server are not valid: ${e.message}` : e.message,
  )
}

/** The neutral form of something this engine threw; null when it is not a database error. */
export function normaliseSqliteError(e: unknown, statement?: string): EngineError | null {
  if (e instanceof FileRuleError) return errorOfFileRule(e).engineError
  if (!(e instanceof SqliteEngineError)) return null
  const error = e.engineError
  return statement !== undefined && error.statement === null ? { ...error, statement } : error
}
