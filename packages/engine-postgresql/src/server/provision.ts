/**
 * Login provisioning for sign-on (docs/architecture/18-multi-engine.md#sign-on-across-engines):
 * makes sure a role that can log in exists with a given password, and locks or unlocks it.
 *
 * Written against the neutral `Session`, so it runs on whatever session the caller opened as the
 * creator account: a superuser, or a role with CREATEROLE. From PostgreSQL 16 a CREATEROLE role
 * may only alter the roles it has ADMIN OPTION on, which it gets for every role it creates: one
 * creator account must therefore own all provisioned logins of a server.
 *
 * What it never does: give a role any attribute other than LOGIN / NOLOGIN and a password, grant a
 * membership or a privilege, or touch a role that is a superuser or has CREATEROLE, REPLICATION or
 * BYPASSRLS.
 */
import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Cell, EngineError } from '@bettermyadmin/engine-api'
import type {
  AccountsPort,
  LoginProvisioner,
  ProvisionLogin,
  Session,
} from '@bettermyadmin/engine-api/server'
import { PG_SQL } from '../descriptor.ts'
import { quoteIdent, quoteLiteral } from '../quote.ts'

/** NAMEDATALEN - 1: what a role name can hold, in bytes of the server encoding (UTF-8 here). */
export const MAX_ROLE_NAME_BYTES = 63
const HASH_HEX = 8
/** Bytes kept of a name that is too long: 54 + '~' + 8 hexadecimal digits = 63. */
const KEPT_BYTES = MAX_ROLE_NAME_BYTES - 1 - HASH_HEX
const SCRAM_ITERATIONS = 4096

export type ProvisionRefusal =
  | 'invalid-name'
  | 'invalid-password'
  | 'privileged-role'
  | 'not-a-login'
  | 'not-found'

/** Why the provisioner would not act. Not a server error: nothing was sent, or nothing was changed. */
export class LoginProvisionError extends Error {
  readonly reason: ProvisionRefusal
  constructor(reason: ProvisionRefusal, message: string) {
    super(message)
    this.name = 'LoginProvisionError'
    this.reason = reason
  }
}

export interface EnsureLoginResult {
  created: boolean
  /** False only when the stored password could be read and already matches. */
  passwordChanged: boolean
  outcome: 'created' | 'updated' | 'unchanged'
}

export interface LockLoginResult {
  /** False when the login was already in the requested state. */
  changed: boolean
  /** Sessions of the login that were ended; null when the creator account may not end them. */
  terminated: number | null
}

export interface PgLoginProvisioner extends LoginProvisioner {
  ensureLogin(admin: Session, login: ProvisionLogin): Promise<EnsureLoginResult>
  /** NOLOGIN, and the role's sessions ended when the creator account may end them. */
  lockLogin(admin: Session, name: string): Promise<LockLoginResult>
  /** LOGIN again. Refuses a role that has members: that is a group, not a locked login. */
  unlockLogin(admin: Session, name: string): Promise<{ changed: boolean }>
}

/**
 * The role name of an identity. A name of up to 63 bytes (UTF-8) is kept as it is, case included.
 * A longer one is cut at a character boundary to at most 54 bytes and gets `~` and the first eight
 * hexadecimal digits of the SHA-256 of the whole name, so two long identities with a common start
 * stay apart and the same identity always gives the same role.
 */
export function pgLoginName(identity: string): { name: string } | { error: string } {
  if (identity === '') return { error: 'A role name cannot be empty' }
  if (identity.includes('\0')) return { error: 'A role name cannot contain a NUL character' }
  if (/^pg_/i.test(identity)) return { error: 'Role names starting with "pg_" are reserved by PostgreSQL' }
  if (Buffer.byteLength(identity, 'utf8') <= MAX_ROLE_NAME_BYTES) return { name: identity }
  let kept = ''
  let bytes = 0
  for (const ch of identity) {
    const n = Buffer.byteLength(ch, 'utf8')
    if (bytes + n > KEPT_BYTES) break
    kept += ch
    bytes += n
  }
  const hash = createHash('sha256').update(identity, 'utf8').digest('hex').slice(0, HASH_HEX)
  return { name: `${kept}~${hash}` }
}

// ── SCRAM-SHA-256 (RFC 5802, RFC 7677), as PostgreSQL stores it in pg_authid.rolpassword ──────────

function scramKeys(password: string, salt: Buffer, iterations: number) {
  const salted = pbkdf2Sync(Buffer.from(password, 'utf8'), salt, iterations, 32, 'sha256')
  const clientKey = createHmac('sha256', salted).update('Client Key').digest()
  return {
    storedKey: createHash('sha256').update(clientKey).digest(),
    serverKey: createHmac('sha256', salted).update('Server Key').digest(),
  }
}

/** `SCRAM-SHA-256$<iterations>:<salt>$<StoredKey>:<ServerKey>` */
export function scramVerifier(
  password: string,
  salt: Buffer = randomBytes(16),
  iterations = SCRAM_ITERATIONS,
): string {
  const { storedKey, serverKey } = scramKeys(password, salt, iterations)
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`
}

/**
 * SASLprep leaves printable ASCII as it is, so a verifier computed here equals the server's. For
 * any other password the clear text is sent and the server does the preparation and the hashing.
 */
const saslprepIsIdentity = (password: string) => /^[\x20-\x7e]*$/.test(password)

/** Whether a stored `rolpassword` is this password. Null when the format is not one we can check. */
export function storedPasswordMatches(stored: string, role: string, password: string): boolean | null {
  const scram = /^SCRAM-SHA-256\$(\d+):([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+)$/.exec(stored)
  if (scram !== null) {
    if (!saslprepIsIdentity(password)) return null
    const want = Buffer.from(scram[3] as string, 'base64')
    const { storedKey } = scramKeys(password, Buffer.from(scram[2] as string, 'base64'), Number(scram[1]))
    return want.length === storedKey.length && timingSafeEqual(want, storedKey)
  }
  if (/^md5[0-9a-f]{32}$/.test(stored)) {
    return (
      stored ===
      `md5${createHash('md5')
        .update(password + role, 'utf8')
        .digest('hex')}`
    )
  }
  return null
}

// ── statements ─────────────────────────────────────────────────────────────────────────────────

class StatementFailed extends Error {
  readonly engineError: EngineError
  constructor(error: EngineError) {
    super(error.message)
    this.name = 'PgEngineError'
    this.engineError = error
  }
}

/** Runs one statement and returns its rows; a server error is thrown in neutral form. */
async function run(
  s: Session,
  text: string,
  params: readonly (string | null)[] = [],
  label = 'signon.provision',
): Promise<Cell[][]> {
  const rows: Cell[][] = []
  for await (const item of s.execute(
    { language: PG_SQL, text, ...(params.length > 0 ? { params } : {}) },
    { label },
  )) {
    if (item.kind === 'rows') rows.push(...item.rows)
    else if (item.kind === 'error') throw new StatementFailed(item.error)
  }
  return rows
}
const stateOf = (e: unknown) => (e instanceof StatementFailed ? e.engineError.sqlState : null)

interface RoleFacts {
  canLogin: boolean
  privileged: string[]
  encryption: string
}

async function roleFacts(s: Session, name: string): Promise<RoleFacts | null> {
  const rows = await run(
    s,
    `SELECT rolcanlogin::text, rolsuper::text, rolcreaterole::text, rolreplication::text,
            rolbypassrls::text, pg_catalog.current_setting('password_encryption')
       FROM pg_catalog.pg_roles WHERE rolname = $1`,
    [name],
  )
  const r = rows[0]
  if (r === undefined) return null
  const on = (i: number) => r[i] === 'true'
  const privileged = [
    on(1) ? 'SUPERUSER' : '',
    on(2) ? 'CREATEROLE' : '',
    on(3) ? 'REPLICATION' : '',
    on(4) ? 'BYPASSRLS' : '',
  ].filter((a) => a !== '')
  return { canLogin: on(0), privileged, encryption: String(r[5] ?? '') }
}

function checkName(name: string): void {
  const res = pgLoginName(name)
  if ('error' in res) throw new LoginProvisionError('invalid-name', res.error)
  if (res.name !== name) {
    throw new LoginProvisionError(
      'invalid-name',
      `The role name is longer than ${MAX_ROLE_NAME_BYTES} bytes: pass the identity through loginName first`,
    )
  }
}

function refusePrivileged(name: string, facts: RoleFacts, what: string): void {
  if (facts.privileged.length === 0) return
  throw new LoginProvisionError(
    'privileged-role',
    `Refusing to ${what} the role ${quoteIdent(name)}: it has ${facts.privileged.join(', ')}. Sign-on only manages roles without these attributes.`,
  )
}

/** The PASSWORD operand: a verifier computed here when the server stores SCRAM, else the clear text. */
function passwordLiteral(password: string, encryption: string): string {
  if (password.includes('\0'))
    throw new LoginProvisionError('invalid-password', 'A password cannot contain a NUL character')
  if (password === '') throw new LoginProvisionError('invalid-password', 'A password cannot be empty')
  return quoteLiteral(
    encryption === 'scram-sha-256' && saslprepIsIdentity(password) ? scramVerifier(password) : password,
  )
}

/** The stored password, when the creator account may read pg_authid (a superuser). */
async function storedPassword(s: Session, name: string): Promise<string | null> {
  try {
    const rows = await run(s, 'SELECT rolpassword FROM pg_catalog.pg_authid WHERE rolname = $1', [name])
    const v = rows[0]?.[0]
    return typeof v === 'string' ? v : null
  } catch (e) {
    if (stateOf(e) === '42501') return null
    throw e
  }
}

export function createLoginProvisioner(): PgLoginProvisioner {
  async function alterPassword(
    s: Session,
    login: ProvisionLogin,
    facts: RoleFacts,
  ): Promise<EnsureLoginResult> {
    refusePrivileged(login.name, facts, 'change the password of')
    if (!facts.canLogin) {
      throw new LoginProvisionError(
        'not-a-login',
        `The role ${quoteIdent(login.name)} exists but cannot log in (a group role, or a locked login). It is left as it is.`,
      )
    }
    const stored = await storedPassword(s, login.name)
    if (stored !== null && storedPasswordMatches(stored, login.name, login.password) === true) {
      return { created: false, passwordChanged: false, outcome: 'unchanged' }
    }
    await run(
      s,
      `ALTER ROLE ${quoteIdent(login.name)} PASSWORD ${passwordLiteral(login.password, facts.encryption)}`,
    )
    return { created: false, passwordChanged: true, outcome: 'updated' }
  }

  return {
    loginName: pgLoginName,

    async ensureLogin(s, login) {
      checkName(login.name)
      const facts = await roleFacts(s, login.name)
      if (facts !== null) return alterPassword(s, login, facts)
      const encryption = String(
        (await run(s, "SELECT pg_catalog.current_setting('password_encryption')"))[0]?.[0] ?? '',
      )
      try {
        await run(
          s,
          `CREATE ROLE ${quoteIdent(login.name)} LOGIN PASSWORD ${passwordLiteral(login.password, encryption)}`,
        )
      } catch (e) {
        // another sign-on of the same identity created it meanwhile
        if (stateOf(e) !== '42710') throw e
        const now = await roleFacts(s, login.name)
        if (now === null) throw e
        return alterPassword(s, login, now)
      }
      return { created: true, passwordChanged: true, outcome: 'created' }
    },

    async lockLogin(s, name) {
      checkName(name)
      const facts = await roleFacts(s, name)
      if (facts === null) throw new LoginProvisionError('not-found', `There is no role ${quoteIdent(name)}`)
      refusePrivileged(name, facts, 'lock')
      if (facts.canLogin) await run(s, `ALTER ROLE ${quoteIdent(name)} NOLOGIN`, [], 'signon.lock')
      let terminated: number | null = null
      try {
        const rows = await run(
          s,
          `SELECT pg_catalog.pg_terminate_backend(pid)::text FROM pg_catalog.pg_stat_activity
            WHERE usename = $1 AND pid <> pg_catalog.pg_backend_pid()`,
          [name],
          'signon.lock',
        )
        terminated = rows.filter((r) => r[0] === 'true').length
      } catch (e) {
        if (stateOf(e) !== '42501') throw e
      }
      return { changed: facts.canLogin, terminated }
    },

    async unlockLogin(s, name) {
      checkName(name)
      const facts = await roleFacts(s, name)
      if (facts === null) throw new LoginProvisionError('not-found', `There is no role ${quoteIdent(name)}`)
      refusePrivileged(name, facts, 'unlock')
      if (facts.canLogin) return { changed: false }
      // from PostgreSQL 16 the creator holds ADMIN OPTION on each role it made: that is not a member
      const members = await run(
        s,
        `SELECT count(*)::text FROM pg_catalog.pg_auth_members m
           JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
          WHERE r.rolname = $1 AND NOT m.admin_option`,
        [name],
        'signon.unlock',
      )
      if (members[0]?.[0] !== '0') {
        throw new LoginProvisionError(
          'not-a-login',
          `The role ${quoteIdent(name)} has members: it is a group role, not a locked login. It is left as it is.`,
        )
      }
      await run(s, `ALTER ROLE ${quoteIdent(name)} LOGIN`, [], 'signon.unlock')
      return { changed: true }
    },
  }
}

/**
 * The accounts port as far as sign-on needs it: the provisioner and the names of the roles. Role
 * management (attributes, memberships, privileges) is a later port and its capabilities stay off.
 */
export function createProvisioningAccountsPort(): AccountsPort & { provision: PgLoginProvisioner } {
  return {
    provision: createLoginProvisioner(),
    async list(s) {
      const rows = await run(
        s,
        "SELECT rolname, rolcanlogin::text FROM pg_catalog.pg_roles WHERE rolname !~ '^pg_' ORDER BY rolname",
        [],
        'accounts.list',
      )
      return rows.map((r) => ({ name: String(r[0]), canLogin: r[1] === 'true', native: {} }))
    },
  }
}
