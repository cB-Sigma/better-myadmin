import { type EngineError, type EngineErrorKind, engineError } from '@bettermyadmin/engine-api'
import { MYSQL_ENGINE_ID } from '../descriptor/index.ts'

/**
 * An error the engine's own ports raise without the server saying so: a request that does not fit
 * the table (an unknown column, a record identity that is not one), or a change that would not
 * affect exactly one row. `engineError` is its neutral form; the connector of the full engine
 * answers it from `normaliseError`.
 */
export class MysqlEngineError extends Error {
  readonly engineError: EngineError
  constructor(kind: EngineErrorKind, message: string, extra: Partial<EngineError> = {}) {
    super(message)
    this.name = 'MysqlEngineError'
    this.engineError = engineError({ engine: MYSQL_ENGINE_ID, kind, message, ...extra })
  }
}
