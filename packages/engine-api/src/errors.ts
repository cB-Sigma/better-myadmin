/** A database error in a form the app can act on without knowing the engine (docs/architecture/18-multi-engine.md#errors). */
export const ERROR_KINDS = [
  'auth',
  'permission',
  'not-found',
  'conflict',
  'syntax',
  'constraint',
  /** A value that cannot be one of its type, refused by the engine or by the server (not a rule of the schema). */
  'invalid-value',
  'cancelled',
  'connection',
  'timeout',
  /**
   * What the statement needs is locked by another connection and the engine gave up waiting (a
   * lock wait that ran out, a database file another process is writing). Nothing was done, and the
   * same request can be made again.
   */
  'busy',
  'other',
] as const
export type EngineErrorKind = (typeof ERROR_KINDS)[number]

/** 'mysql', 'postgresql', … One per engine package; flavours (MariaDB) are not engines. */
export type EngineId = string

export interface EngineError {
  engine: EngineId
  kind: EngineErrorKind
  /** The server's primary message, alone: `detail` and `hint` are not folded into it. */
  message: string
  /** What the server adds to the message (PostgreSQL's DETAIL: the offending key, the dependent objects). */
  detail: string | null
  /** The server's suggestion of what to do (PostgreSQL's HINT). */
  hint: string | null
  /** The engine's own code, as text (an error number, a five-character state). */
  code: string | null
  sqlState: string | null
  /** Character offset of the error in the statement, when the server reports one. */
  position: number | null
  /**
   * The line of the error within the unit that ran (1-based), for an engine whose server reports a
   * line and no offset (T-SQL: the line within the batch). null when it reports none, and for an
   * engine that reports `position`, from which a caller computes the line.
   */
  line: number | null
  statement: string | null
  docUrl: string | null
}

/** An EngineError with the optional parts defaulted to null. */
export function engineError(
  e: Pick<EngineError, 'engine' | 'kind' | 'message'> &
    Partial<Omit<EngineError, 'engine' | 'kind' | 'message'>>,
): EngineError {
  return {
    engine: e.engine,
    kind: e.kind,
    message: e.message,
    detail: e.detail ?? null,
    hint: e.hint ?? null,
    code: e.code ?? null,
    sqlState: e.sqlState ?? null,
    position: e.position ?? null,
    line: e.line ?? null,
    statement: e.statement ?? null,
    docUrl: e.docUrl ?? null,
  }
}

export function isEngineError(value: unknown): value is EngineError {
  if (value === null || typeof value !== 'object') return false
  const e = value as Partial<EngineError>
  return (
    typeof e.engine === 'string' &&
    typeof e.message === 'string' &&
    typeof e.kind === 'string' &&
    (ERROR_KINDS as readonly string[]).includes(e.kind)
  )
}
