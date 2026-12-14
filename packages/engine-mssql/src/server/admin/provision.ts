/**
 * Login provisioning for sign-on (docs/architecture/18-multi-engine.md#sign-on-across-engines):
 * makes sure a SQL login exists with a given password, and locks (DISABLE) or unlocks (ENABLE) it.
 *
 * Runs on a session of the creator account: a login with ALTER ANY LOGIN (securityadmin, or
 * sysadmin). When the server's configured database is not a system database the login gets a user
 * there, with no role, so that it can open the database sign-on connects to; nothing else is
 * granted. A Windows or Entra login, or a server role, of the same name is never touched.
 *
 * The password is the one the sign-on derived: long and random, so the login is made with
 * CHECK_POLICY = OFF (a derived password need not have the classes of character the Windows policy
 * asks for, and must not expire under the person) — its strength is the derivation's.
 */
import { createHash } from 'node:crypto'
import type {
  EnsureLoginResult,
  LoginProvisioner,
  ProvisionLogin,
  Session,
} from '@bettermyadmin/engine-api/server'
import { quoteConstant, quoteName } from '@bettermyadmin/mssql-sql'
import { MssqlEngineError } from '../errors.ts'
import { mssqlRecords, mssqlRunAll } from './run.ts'

/** sysname: what a login name can hold, in characters. */
export const MAX_LOGIN_NAME = 128
const HASH_HEX = 8
const KEPT = MAX_LOGIN_NAME - 1 - HASH_HEX
const SYSTEM_DATABASES = new Set(['master', 'tempdb', 'model', 'msdb'])

export type MssqlProvisionRefusal = 'invalid-name' | 'invalid-password' | 'not-a-login' | 'not-found'

/** Why the provisioner would not act. Not a server error: nothing was sent, or nothing was changed. */
export class MssqlLoginProvisionError extends Error {
  readonly reason: MssqlProvisionRefusal
  constructor(reason: MssqlProvisionRefusal, message: string) {
    super(message)
    this.name = 'LoginProvisionError'
    this.reason = reason
  }
}

/**
 * The login name of an identity. Up to 128 characters it is kept as it is; a longer one is cut to
 * 119 and gets `~` and the first eight hexadecimal digits of the SHA-256 of the whole name. A
 * backslash would make it a Windows name, and `##` names are the server's own.
 */
export function mssqlLoginName(identity: string): { name: string } | { error: string } {
  if (identity === '') return { error: 'A login name cannot be empty' }
  if (identity.includes('\0')) return { error: 'A login name cannot contain a NUL character' }
  if (identity.includes('\\')) return { error: 'A SQL login name cannot contain a backslash' }
  if (identity.startsWith('##')) return { error: 'Login names starting with "##" are reserved by SQL Server' }
  const chars = [...identity]
  if (chars.length <= MAX_LOGIN_NAME) return { name: identity }
  const hash = createHash('sha256').update(identity, 'utf8').digest('hex').slice(0, HASH_HEX)
  return { name: `${chars.slice(0, KEPT).join('')}~${hash}` }
}

function checkName(name: string): void {
  const res = mssqlLoginName(name)
  if ('error' in res) throw new MssqlLoginProvisionError('invalid-name', res.error)
  if (res.name !== name)
    throw new MssqlLoginProvisionError(
      'invalid-name',
      `The login name is longer than ${MAX_LOGIN_NAME} characters: pass the identity through loginName first`,
    )
}

function passwordLiteral(password: string): string {
  if (password === '') throw new MssqlLoginProvisionError('invalid-password', 'A password cannot be empty')
  if (password.includes('\0'))
    throw new MssqlLoginProvisionError('invalid-password', 'A password cannot contain a NUL character')
  if (password.length > 128)
    throw new MssqlLoginProvisionError('invalid-password', 'A SQL Server password has at most 128 characters')
  return quoteConstant(password)
}

interface LoginFacts {
  type: string
  disabled: boolean
}

async function loginFacts(s: Session, name: string, label: string): Promise<LoginFacts | null> {
  const r = (
    await mssqlRecords(
      s,
      'SELECT type, CONVERT(nvarchar(1), is_disabled) AS disabled FROM sys.server_principals WHERE name = @p0',
      [name],
      label,
    )
  )[0]
  return r === undefined ? null : { type: r.type ?? '', disabled: r.disabled === '1' }
}

function sqlLoginOnly(name: string, facts: LoginFacts): void {
  if (facts.type !== 'S')
    throw new MssqlLoginProvisionError(
      'not-a-login',
      `${quoteName(name)} exists and is not a SQL login (a Windows or Entra login, or a role). It is left as it is.`,
    )
}

const LABEL = 'signon.provision'

export function createMssqlLoginProvisioner(): LoginProvisioner {
  /** A user without roles in the database the session is in, when that is not a system database. */
  async function userInDatabase(s: Session, name: string): Promise<void> {
    const db = (await mssqlRecords(s, 'SELECT DB_NAME() AS db', [], LABEL))[0]?.db ?? 'master'
    if (SYSTEM_DATABASES.has(db)) return
    const has = await mssqlRecords(
      s,
      'SELECT 1 AS x FROM sys.database_principals WHERE sid = SUSER_SID(@p0)',
      [name],
      LABEL,
    )
    if (has.length > 0) return
    await mssqlRunAll(
      s,
      [
        `CREATE USER ${quoteName(name)} FOR LOGIN ${quoteName(name)}`,
        `ALTER LOGIN ${quoteName(name)} WITH DEFAULT_DATABASE = ${quoteName(db)}`,
      ],
      LABEL,
      { atomic: false },
    )
  }

  async function alterPassword(
    s: Session,
    login: ProvisionLogin,
    facts: LoginFacts,
  ): Promise<EnsureLoginResult> {
    sqlLoginOnly(login.name, facts)
    if (facts.disabled)
      throw new MssqlLoginProvisionError(
        'not-a-login',
        `The login ${quoteName(login.name)} is disabled (a locked login). It is left as it is.`,
      )
    // the hash is readable with CONTROL SERVER; without it the answer is NULL and the password is set
    const same = await mssqlRecords(
      s,
      'SELECT CONVERT(nvarchar(1), PWDCOMPARE(@p1, password_hash)) AS same FROM sys.sql_logins WHERE name = @p0',
      [login.name, login.password],
      LABEL,
    )
    if (same[0]?.same === '1') {
      await userInDatabase(s, login.name)
      return { created: false, passwordChanged: false, outcome: 'unchanged' }
    }
    const text = `ALTER LOGIN ${quoteName(login.name)} WITH PASSWORD = ${passwordLiteral(login.password)}`
    await mssqlRunAll(s, [text], LABEL, {
      logAs: [`ALTER LOGIN ${quoteName(login.name)} WITH PASSWORD = N'********'`],
    })
    await userInDatabase(s, login.name)
    return { created: false, passwordChanged: true, outcome: 'updated' }
  }

  return {
    loginName: (identity) => mssqlLoginName(identity),

    async ensureLogin(s, login) {
      checkName(login.name)
      const literal = passwordLiteral(login.password)
      const facts = await loginFacts(s, login.name, LABEL)
      if (facts !== null) return alterPassword(s, login, facts)
      const opts = 'CHECK_POLICY = OFF, CHECK_EXPIRATION = OFF'
      try {
        await mssqlRunAll(
          s,
          [`CREATE LOGIN ${quoteName(login.name)} WITH PASSWORD = ${literal}, ${opts}`],
          LABEL,
          {
            logAs: [`CREATE LOGIN ${quoteName(login.name)} WITH PASSWORD = N'********', ${opts}`],
          },
        )
      } catch (e) {
        // another sign-on of the same identity created it meanwhile (15025: the principal exists)
        if (!(e instanceof MssqlEngineError) || String(e.extra?.code) !== '15025') throw e
        const now = await loginFacts(s, login.name, LABEL)
        if (now === null) throw e
        return alterPassword(s, login, now)
      }
      await userInDatabase(s, login.name)
      return { created: true, passwordChanged: true, outcome: 'created' }
    },

    async lockLogin(s, name) {
      checkName(name)
      const facts = await loginFacts(s, name, 'signon.lock')
      if (facts === null)
        throw new MssqlLoginProvisionError('not-found', `There is no login ${quoteName(name)}`)
      sqlLoginOnly(name, facts)
      if (!facts.disabled) await mssqlRunAll(s, [`ALTER LOGIN ${quoteName(name)} DISABLE`], 'signon.lock')
      // a disabled login keeps its sessions: they are ended when the creator account may end them
      const may = await mssqlRecords(
        s,
        `SELECT CONVERT(nvarchar(1), ISNULL(HAS_PERMS_BY_NAME(NULL, NULL, 'ALTER ANY CONNECTION'), 0)) AS may_kill,
                CONVERT(nvarchar(1), ISNULL(HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW SERVER STATE'), 0)) AS see`,
        [],
        'signon.lock',
      )
      let terminated: number | null = null
      if (may[0]?.may_kill === '1' && may[0]?.see === '1') {
        const sessions = await mssqlRecords(
          s,
          'SELECT CONVERT(nvarchar(10), session_id) AS id FROM sys.dm_exec_sessions WHERE login_name = @p0 AND session_id <> @@SPID',
          [name],
          'signon.lock',
        )
        terminated = 0
        for (const r of sessions) {
          const id = Number(r.id)
          if (!Number.isInteger(id)) continue
          try {
            await mssqlRunAll(s, [`KILL ${id}`], 'signon.lock')
            terminated++
          } catch {
            // gone meanwhile
          }
        }
      }
      return { changed: !facts.disabled, terminated }
    },

    async unlockLogin(s, name) {
      checkName(name)
      const facts = await loginFacts(s, name, 'signon.unlock')
      if (facts === null)
        throw new MssqlLoginProvisionError('not-found', `There is no login ${quoteName(name)}`)
      sqlLoginOnly(name, facts)
      if (!facts.disabled) return { changed: false }
      await mssqlRunAll(s, [`ALTER LOGIN ${quoteName(name)} ENABLE`], 'signon.unlock')
      return { changed: true }
    },
  }
}
