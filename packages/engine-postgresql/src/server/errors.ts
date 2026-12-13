import {
  type Cell,
  type EngineError,
  type EngineErrorKind,
  engineError,
  isBinaryCell,
  isEngineError,
} from '@bettermyadmin/engine-api'

export const ENGINE = 'postgresql'
const DOC = 'https://www.postgresql.org/docs/current/errcodes-appendix.html'

/** An error this package raises itself (a wrong reference, an unsupported request), already in neutral form. */
export class PgEngineError extends Error {
  readonly engineError: EngineError
  constructor(kind: EngineErrorKind, message: string, extra: Partial<EngineError> = {}) {
    super(message)
    this.name = 'PgEngineError'
    this.engineError = engineError({ engine: ENGINE, kind, message, ...extra })
  }
}

/**
 * The parameters of a native query as this engine sends them: always text. Bytes go as bytea's hex
 * input form, which the server reads where it expects bytea; a cell that is not one value has no
 * text form and is refused.
 */
export function textParams(params: readonly Cell[] | undefined): (string | null)[] {
  return (params ?? []).map((p, i) => {
    if (p === null || typeof p === 'string') return p
    if (isBinaryCell(p)) return `\\x${Buffer.from(p.b64, 'base64').toString('hex')}`
    throw new PgEngineError('invalid-value', `Parameter ${i + 1} is not a value that can be bound`)
  })
}

/** The kind of a five-character SQLSTATE (Appendix A of the PostgreSQL manual). */
export function kindOfSqlState(state: string): EngineErrorKind {
  switch (state) {
    case '42501':
    // read_only_sql_transaction: the statement would change something and may only read
    case '25006':
      return 'permission'
    case '42601':
    case '42804':
    case '42803':
    case '42P18':
    case '42846':
      return 'syntax'
    case '3D000':
    case '3F000':
    case '42P01':
    case '42P02':
    case '42703':
    case '42704':
    case '42883':
    case '34000':
    case '26000':
      return 'not-found'
    case '42P04':
    case '42P06':
    case '42P07':
    case '42701':
    case '42710':
    case '42712':
    case '42723':
    case '40001':
    case '40P01':
    case '55006':
    // other objects depend on it (DROP without CASCADE)
    case '2BP01':
      return 'conflict'
    // lock_not_available: lock_timeout ran out, or NOWAIT found the lock taken
    case '55P03':
      return 'busy'
    case '57014':
      return 'cancelled'
    case '57P01':
    case '57P02':
    case '57P03':
    case '53300':
      return 'connection'
    case '25P03':
    case '57P05':
      return 'timeout'
  }
  const cls = state.slice(0, 2)
  if (cls === '28') return 'auth'
  if (cls === '23') return 'constraint'
  // data exceptions: a value that cannot be one of its type
  if (cls === '22') return 'invalid-value'
  if (cls === '08') return 'connection'
  if (cls === '42') return 'syntax'
  return 'other'
}

interface DriverError {
  message?: unknown
  code?: unknown
  position?: unknown
  detail?: unknown
  hint?: unknown
  severity?: unknown
  where?: unknown
}

const NETWORK: Record<string, EngineErrorKind> = {
  ECONNREFUSED: 'connection',
  ECONNRESET: 'connection',
  ENOTFOUND: 'connection',
  EHOSTUNREACH: 'connection',
  ENETUNREACH: 'connection',
  EPIPE: 'connection',
  EAI_AGAIN: 'connection',
  ENOENT: 'connection',
  ETIMEDOUT: 'timeout',
}

/**
 * The neutral form of something node-postgres (or this package) threw; null when it is not a
 * database or connection error. The server's DETAIL and HINT are `detail` and `hint`, not part of
 * the message. `position` becomes a zero-based character offset.
 */
export function normalisePgError(e: unknown, statement: string | null = null): EngineError | null {
  if (e instanceof PgEngineError) return e.engineError
  if (isEngineError(e)) return e
  if (e === null || typeof e !== 'object') return null
  const d = e as DriverError
  const message = typeof d.message === 'string' ? d.message : ''
  const code = typeof d.code === 'string' ? d.code : null
  // a server error: five-character SQLSTATE and a severity
  if (code !== null && /^[0-9A-Z]{5}$/.test(code) && typeof d.severity === 'string') {
    const pos = typeof d.position === 'string' ? Number.parseInt(d.position, 10) : Number.NaN
    return engineError({
      engine: ENGINE,
      kind: kindOfSqlState(code),
      message,
      detail: typeof d.detail === 'string' && d.detail !== '' ? d.detail : null,
      hint: typeof d.hint === 'string' && d.hint !== '' ? d.hint : null,
      code,
      sqlState: code,
      position: Number.isFinite(pos) && pos > 0 ? pos - 1 : null,
      statement,
      docUrl: DOC,
    })
  }
  if (code !== null && code in NETWORK) {
    return engineError({
      engine: ENGINE,
      kind: NETWORK[code] as EngineErrorKind,
      message,
      code,
      // an established connection that broke: connection_failure
      ...(code === 'ECONNRESET' || code === 'EPIPE' ? { sqlState: '08006' } : {}),
      statement,
    })
  }
  // errors node-postgres raises itself before or outside the protocol
  if (
    /timeout exceeded when trying to connect|Connection terminated due to connection timeout/i.test(message)
  ) {
    return engineError({ engine: ENGINE, kind: 'timeout', message, statement })
  }
  if (/password authentication|client password must be a string|SCRAM/i.test(message)) {
    return engineError({ engine: ENGINE, kind: 'auth', message, statement })
  }
  // the connection ended under a statement, or before one could be sent: connection_failure
  if (
    /Connection terminated unexpectedly|connection is (closed|not queryable)|Client has encountered a connection error|Client was closed/i.test(
      message,
    )
  ) {
    return engineError({
      engine: ENGINE,
      kind: 'connection',
      message,
      code: '08006',
      sqlState: '08006',
      statement,
    })
  }
  if (
    /does not support SSL connections|Connection terminated|connection is (closed|not queryable)|Client has encountered a connection error|self.signed certificate|certificate|SASL|server does not support/i.test(
      message,
    )
  ) {
    return engineError({ engine: ENGINE, kind: 'connection', message, statement })
  }
  return null
}
