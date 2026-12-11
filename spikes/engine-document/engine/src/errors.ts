import { type EngineError, type EngineErrorKind, engineError } from '@bettermyadmin/engine-api'
import { BridgeError } from './bridge-client.ts'
import { ValueError } from './ejson.ts'

export const ENGINE_ID = 'document'

/** A refusal the engine itself makes: a request it cannot carry out as asked. */
export class DocumentEngineError extends Error {
  constructor(
    readonly kind: EngineErrorKind,
    message: string,
    readonly statement: string | null = null,
    readonly position: number | null = null,
  ) {
    super(message)
    this.name = 'DocumentEngineError'
  }
}

/** Server error codes by what the app can do about them. */
const BY_CODE: Readonly<Record<number, EngineErrorKind>> = {
  18: 'auth',
  11: 'auth', // UserNotFound
  13: 'permission',
  8000: 'permission', // AtlasError: not authorised
  26: 'not-found', // NamespaceNotFound
  27: 'not-found', // IndexNotFound
  11000: 'constraint',
  11001: 'constraint',
  12582: 'constraint',
  121: 'constraint', // DocumentValidationFailure
  66: 'constraint', // ImmutableField
  112: 'conflict', // WriteConflict
  11601: 'cancelled',
  11602: 'cancelled',
  262: 'timeout', // ExceededTimeLimit
  50: 'timeout', // MaxTimeMSExpired
  9: 'syntax', // FailedToParse
  59: 'syntax', // CommandNotFound
  40324: 'syntax', // unrecognised pipeline stage
  40323: 'syntax',
  168: 'syntax', // InvalidPipelineOperator
  6: 'connection',
  7: 'connection',
  89: 'connection',
  91: 'connection',
}

export function kindOf(e: BridgeError): EngineErrorKind {
  if (e.code !== null && BY_CODE[e.code] !== undefined) return BY_CODE[e.code] as EngineErrorKind
  if (/Network|ServerSelection|Topology/.test(e.errorName)) return 'connection'
  return 'other'
}

export function normaliseError(e: unknown): EngineError | null {
  if (e instanceof DocumentEngineError) {
    return engineError({
      engine: ENGINE_ID,
      kind: e.kind,
      message: e.message,
      statement: e.statement,
      position: e.position,
    })
  }
  if (e instanceof ValueError) return engineError({ engine: ENGINE_ID, kind: 'other', message: e.message })
  if (e instanceof BridgeError) {
    return engineError({
      engine: ENGINE_ID,
      kind: kindOf(e),
      message: e.message,
      code: e.code === null ? e.codeName : String(e.code),
      detail: e.codeName,
      statement: e.statement,
    })
  }
  return null
}

/** A write error the server reported inside an ok answer. */
export function writeError(code: number, message: string, statement: string): EngineError {
  return engineError({
    engine: ENGINE_ID,
    kind: BY_CODE[code] ?? 'other',
    message,
    code: String(code),
    statement,
  })
}
