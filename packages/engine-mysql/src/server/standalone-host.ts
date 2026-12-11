import type { HostMysqlError, MysqlHost } from './connection/host.ts'
import type { MysqlErrorShape } from './errors.ts'

/** The error of a failed statement on a connection without a hosting application. */
export class StandaloneMysqlError extends Error implements HostMysqlError {
  readonly extra: Record<string, unknown>
  constructor(e: MysqlErrorShape, sql?: string, statementIndex?: number) {
    super(e.sqlMessage ?? e.message)
    this.name = 'StandaloneMysqlError'
    this.extra = {
      errno: e.errno ?? 0,
      ...(e.sqlState !== undefined ? { sqlstate: e.sqlState } : {}),
      ...(sql !== undefined ? { sql } : {}),
      ...(statementIndex !== undefined ? { statementIndex } : {}),
    }
  }
}

/**
 * A host for the connection layer where no application is around it (a tool, the engine's own
 * tests): there is no HTTP request to share a connection with and no background work to stop, and a
 * failed statement throws `StandaloneMysqlError`.
 */
export function standaloneMysqlHost(): MysqlHost {
  return Object.freeze({
    mysqlError: (e, sql, statementIndex) => new StandaloneMysqlError(e, sql, statementIndex),
    isMysqlError: (e): e is HostMysqlError => e instanceof StandaloneMysqlError,
    connectionErrorMessage: (e) => (e instanceof Error ? e.message : String(e)),
    requestScope: () => undefined,
    abortBackground: () => {},
  } satisfies MysqlHost)
}
