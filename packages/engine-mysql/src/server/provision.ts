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
import type { Cell, EngineError } from '@bettermyadmin/engine-api'
import type { LoginProvisioner, ProvisionLogin, Session } from '@bettermyadmin/engine-api/server'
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

export interface MysqlEnsureLoginResult {
  created: boolean
  /** True also for an account that existed: its password is set again and cannot be compared. */
  passwordChanged: boolean
  outcome: 'created' | 'updated'
}

export interface MysqlLoginProvisioner extends LoginProvisioner {
  ensureLogin(admin: Session, login: ProvisionLogin): Promise<MysqlEnsureLoginResult>
  /**
   * ACCOUNT LOCK: new connections are refused. Connections that are open stay open; the
   * application drops its own (`connector.dropLogin`).
   */
  lockLogin(admin: Session, name: string, host?: string): Promise<{ changed: true; terminated: null }>
  unlockLogin(admin: Session, name: string, host?: string): Promise<{ changed: true }>
}

export interface MysqlLoginProvisionerOptions {
  /** The host part of the accounts. Default '%'. */
  host?: string
  /**
   * What `loginName` accepts, which has no connection to ask. Default 32, right for every flavour;
   * 80 for a server known to be MariaDB. `ensureLogin` checks against the connected server.
   */
  maxNameLength?: number
}

const chars = (s: string) => [...s].length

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
  const maxName = opts.maxNameLength ?? MYSQL_MAX_USER_LENGTH

  /** `'name'@'host'`, escaped for the session, after the checks the connected server allows. */
  async function account(s: Session, name: string, host: string | undefined) {
    const max = s.identity.flavor === 'mariadb' ? MARIADB_MAX_USER_LENGTH : MYSQL_MAX_USER_LENGTH
    const issue = nameIssue(name, max)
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
    loginName(identity) {
      const issue = nameIssue(identity, maxName)
      return issue === null ? { name: identity } : { error: issue }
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
