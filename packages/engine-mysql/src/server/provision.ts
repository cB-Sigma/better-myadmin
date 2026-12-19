/**
 * Login provisioning for sign-on (docs/architecture/18-multi-engine.md#sign-on-across-engines) on
 * MySQL, MariaDB and Percona Server: the statements of the sign-on module BetterMyAdmin replaced
 * phpMyAdmin's signon script with,
 *
 *   CREATE USER IF NOT EXISTS '<name>'@'<host>' IDENTIFIED BY '<password>'
 *   ALTER USER '<name>'@'<host>' IDENTIFIED BY '<password>'
 *
 * run on a session of the creator account (CREATE USER privilege). The account gets no privilege:
 * what it may do comes from grants made elsewhere (roles, a default role, wildcard grants).
 *
 * A session takes statements as text, so the values are escaped here for the session's sql_mode.
 */
import { createHash } from 'node:crypto'
import type { Cell, EngineError } from '@bettermyadmin/engine-api'
import type { LoginProvisioner, Session } from '@bettermyadmin/engine-api/server'
import { quoteString } from '@bettermyadmin/sql-gen'
import { MYSQL_SQL } from '../descriptor/index.ts'

/** mysql.user.User: 32 characters on MySQL and Percona Server, 80 on MariaDB. */
export const MYSQL_MAX_USER_LENGTH = 32
export const MARIADB_MAX_USER_LENGTH = 80
/** mysql.user.Host */
const MAX_HOST_LENGTH = 255
/** "Authorization ID already exists" (MySQL, a note) and "Can't create user; it already exists" (MariaDB). */
const ALREADY_EXISTS = new Set(['3163', '1973'])

export type MysqlProvisionRefusal = 'invalid-name' | 'invalid-password'

/** Why the provisioner would not act. Not a server error: nothing was sent. */
export class MysqlLoginProvisionError extends Error {
  readonly reason: MysqlProvisionRefusal
  constructor(reason: MysqlProvisionRefusal, message: string) {
    super(message)
    this.name = 'MysqlLoginProvisionError'
    this.reason = reason
  }
}

/** A statement the server refused, in neutral form. */
export class MysqlProvisionStatementError extends Error {
  readonly engineError: EngineError
  constructor(error: EngineError) {
    super(error.message)
    this.name = 'MysqlProvisionStatementError'
    this.engineError = error
  }
}

/**
 * The neutral provisioner, as MySQL does it. `ensureLogin` never answers 'unchanged': the password
 * of an account that existed is set again, because it cannot be compared. `lockLogin` is ACCOUNT
 * LOCK: new connections are refused, the open ones stay open (`terminated` is always null; the
 * application drops its own with `connector.dropLogin`), and whether the account was locked before
 * is not asked, so `changed` is always true.
 */
export type MysqlLoginProvisioner = LoginProvisioner

export interface MysqlLoginProvisionerOptions {
  /** The host part of the accounts. Default '%'. */
  host?: string
}

const chars = (s: string) => [...s].length
/** Without a server to go by, the limit every flavour accepts. */
const maxUserLength = (server: { flavor: string } | undefined) =>
  server?.flavor === 'mariadb' ? MARIADB_MAX_USER_LENGTH : MYSQL_MAX_USER_LENGTH

/** Hexadecimal digits of the SHA-256 of the whole name that a shortened name ends with. */
const HASH_HEX = 8

/**
 * A name of `max` characters at most for an identity that is longer, when sign-on asks for one
 * (`loginName` with `shorten`): its first `max - 9` characters, `~` and the first eight hexadecimal
 * digits of the SHA-256 of the whole identity, as PostgreSQL and SQL Server shorten theirs. The same
 * identity always gives the same name; two with a common start stay apart.
 */
export function shortenUserName(identity: string, max: number): string {
  const chars = [...identity]
  if (chars.length <= max) return identity
  const hash = createHash('sha256').update(identity, 'utf8').digest('hex').slice(0, HASH_HEX)
  return `${chars.slice(0, max - 1 - HASH_HEX).join('')}~${hash}`
}

function nameIssue(name: string, max: number): string | null {
  if (name === '') return 'A user name cannot be empty'
  if (name.includes('\0')) return 'A user name cannot contain a NUL character'
  if (chars(name) > max) return `The user name is longer than ${max} characters`
  return null
}

async function run(s: Session, text: string, label: string): Promise<Cell[][]> {
  const rows: Cell[][] = []
  for await (const item of s.execute({ language: MYSQL_SQL, text }, { label })) {
    if (item.kind === 'rows') rows.push(...item.rows)
    else if (item.kind === 'error') throw new MysqlProvisionStatementError(item.error)
  }
  return rows
}

export function createMysqlLoginProvisioner(opts: MysqlLoginProvisionerOptions = {}): MysqlLoginProvisioner {
  const defaultHost = opts.host ?? '%'

  /** `'name'@'host'`, escaped for the session, after the checks the connected server allows. */
  async function account(s: Session, name: string, host: string | undefined) {
    const issue = nameIssue(name, maxUserLength(s.identity))
    if (issue !== null) throw new MysqlLoginProvisionError('invalid-name', issue)
    const h = host ?? defaultHost
    if (h === '' || h.includes('\0') || chars(h) > MAX_HOST_LENGTH) {
      throw new MysqlLoginProvisionError('invalid-name', 'The host part of the account is not valid')
    }
    const mode = String((await run(s, 'SELECT @@SESSION.sql_mode', 'signon.provision'))[0]?.[0] ?? '')
    const quote = { noBackslashEscapes: mode.toUpperCase().split(',').includes('NO_BACKSLASH_ESCAPES') }
    return { spec: `${quoteString(name, quote)}@${quoteString(h, quote)}`, quote }
  }

  return {
    loginName(identity, server, opts) {
      const max = maxUserLength(server)
      // refused by default: grants made elsewhere name the account, and a name that is not the
      // identity must be asked for
      const name = opts?.shorten === true && identity !== '' ? shortenUserName(identity, max) : identity
      const issue = nameIssue(name, max)
      return issue === null ? { name } : { error: issue }
    },

    async ensureLogin(s, login) {
      if (login.password.includes('\0')) {
        throw new MysqlLoginProvisionError('invalid-password', 'A password cannot contain a NUL character')
      }
      const { spec, quote } = await account(s, login.name, login.host)
      const password = quoteString(login.password, quote)
      await run(s, `CREATE USER IF NOT EXISTS ${spec} IDENTIFIED BY ${password}`, 'signon.provision')
      // the note IF NOT EXISTS leaves behind is the only sign that the account was there
      const warnings = await run(s, 'SHOW WARNINGS', 'signon.provision')
      const existed = warnings.some((w) => ALREADY_EXISTS.has(String(w[1])))
      await run(s, `ALTER USER ${spec} IDENTIFIED BY ${password}`, 'signon.provision')
      return { created: !existed, passwordChanged: true, outcome: existed ? 'updated' : 'created' }
    },

    async lockLogin(s, name, host) {
      const { spec } = await account(s, name, host)
      await run(s, `ALTER USER ${spec} ACCOUNT LOCK`, 'signon.lock')
      return { changed: true, terminated: null }
    },

    async unlockLogin(s, name, host) {
      const { spec } = await account(s, name, host)
      await run(s, `ALTER USER ${spec} ACCOUNT UNLOCK`, 'signon.unlock')
      return { changed: true }
    },
  }
}
