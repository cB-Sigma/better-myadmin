import type { ResolvedConfig, ServerConfig } from '@bettermyadmin/config'
import type { UserError } from '@bettermyadmin/contracts'
import type { MysqlErrorShape } from '../errors.ts'

/** One connection handed to several holders of the same request. */
export interface SharedLink<T> {
  conn: T
  /** holders that have not released it yet */
  refs: number
}

/** The part of the application's per-request scope the connection layer reads and writes. */
export interface HostRequestScope {
  /** the connections this request already holds, by link key */
  links: Map<string, SharedLink<unknown>>
  /** connections this request holds (any pool): such a request never waits for the budget */
  held: number
  /** ErrorHandler::addUserError of the connection set-up, sent with the response */
  userErrors: UserError[]
}

/** The API's error for a failed statement, as the connection layer reads it back. */
export interface HostMysqlError extends Error {
  extra?: Record<string, unknown>
}

/**
 * What the MySQL connection layer needs from the application that hosts it. The application makes
 * one (apps/server/src/engines/mysql-host.ts) and gives it to the pools and to the connections
 * opened outside them; the package imports nothing from the application.
 */
export interface MysqlHost {
  /**
   * The error a failed statement throws: the application's `MYSQL_ERROR` envelope, which keeps
   * `errno` and `sqlstate` as phpMyAdmin prints them.
   */
  mysqlError(e: MysqlErrorShape, sql?: string, statementIndex?: number): Error
  /** Whether an error is that envelope (thrown by a connection, or by a page service). */
  isMysqlError(e: unknown): e is HostMysqlError
  /** The message of a failed connection (`hide_connection_errors` hides the server's own). */
  connectionErrorMessage(e: unknown, hideConnectionErrors: boolean): string
  /** The scope of the HTTP request being served, when there is one. */
  requestScope(): HostRequestScope | undefined
  /** Stops the background work of a session's server login (logout, a dropped session). */
  abortBackground(sessionId: string, serverIndex?: number): void
}

/** Whether the driver threw a server or client error (it carries a numeric `errno`). */
export function isDriverError(e: unknown): e is MysqlErrorShape {
  return (
    typeof e === 'object' && e !== null && 'errno' in e && typeof (e as MysqlErrorShape).errno === 'number'
  )
}

/** The configured server of an index (`$cfg['Servers'][$i]`), when there is one. */
export function configuredServer(cfg: ResolvedConfig, index: number): ServerConfig | undefined {
  return (cfg.Servers as Record<string, ServerConfig>)[String(index)]
}
