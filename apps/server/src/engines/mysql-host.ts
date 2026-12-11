import type { MysqlHost } from '@bettermyadmin/engine-mysql'
import { connectionErrorMessage } from '../auth/failure.ts'
import { abortBackground } from '../db/background.ts'
import { requestScope } from '../db/request-scope.ts'
import { MysqlError } from '../http/errors.ts'

/**
 * What this server gives the MySQL connection layer of packages/engine-mysql: the `MYSQL_ERROR`
 * envelope of the API, the message of a failed connection, the request's scope and the background
 * work of a login. The one place the two are wired together.
 */
export const mysqlHost: MysqlHost = Object.freeze({
  mysqlError: (e, sql, statementIndex) => new MysqlError(e, sql, statementIndex),
  isMysqlError: (e): e is MysqlError => e instanceof MysqlError,
  connectionErrorMessage: (e, hide) => connectionErrorMessage(e, hide),
  requestScope,
  abortBackground,
} satisfies MysqlHost)
