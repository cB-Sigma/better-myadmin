/**
 * Logins, server roles, database users and roles, and permissions (`engine.feature('accounts')`).
 *
 * The accounts pages speak a role model (docs/architecture/18-multi-engine.md, accounts). On SQL
 * Server an account is a server principal:
 *
 *   a SQL login         login = enabled; password, CHECK_POLICY, CHECK_EXPIRATION, default database
 *   a Windows or Microsoft Entra login or group, a certificate or key login
 *                       listed, read only: they are made and changed where their identity lives
 *   a server role       a group (login = false); the fixed roles are predefined
 *
 * superuser, createDb and createRole are the memberships of sysadmin, dbcreator and securityadmin.
 * In a database the grantees are its users and roles: a login has a user in each database it may
 * enter (`database-user`), and database roles are made with `database-role`. Permissions are
 * granted, denied and revoked at the server, database, schema and object level; server
 * permissions are granted in master.
 */
import type { AccountAttribute, NativeQuery, ObjectRef } from '@bettermyadmin/engine-api'
import type {
  AccountChange,
  AccountSummary,
  AccountsPort,
  PrivilegeReport,
  PrivilegeTarget,
  Session,
} from '@bettermyadmin/engine-api/server'
import { quoteConstant, quoteName } from '@bettermyadmin/mssql-sql'
import { MSSQL_TSQL } from '../../descriptor/index.ts'
import { MssqlEngineError } from '../errors.ts'
import { type MssqlSession, ms } from '../session.ts'
import { type AdminTable, mssqlAdminTable, mssqlRecords, mssqlRunAll } from './run.ts'

/** What a password is shown as in every statement a person or a log sees. */
export const MASKED = "N'********'"

export const MSSQL_CHANGE_KINDS = [
  'create-role',
  'alter-role',
  'drop-roles',
  'membership',
  'privilege',
  'database-user',
  'database-role',
] as const

/** The attributes of an account the pages show and change, in the neutral role model. */
export const MSSQL_ACCOUNT_ATTRIBUTES: readonly AccountAttribute[] = [
  'login',
  'superuser',
  'createDb',
  'createRole',
  'password',
  'memberOf',
  'checkPolicy',
  'checkExpiration',
  'defaultDatabase',
]

/** The fixed server roles the attributes stand for. */
const FLAG_ROLES = { superuser: 'sysadmin', createDb: 'dbcreator', createRole: 'securityadmin' } as const
type FlagRole = keyof typeof FLAG_ROLES

/** sys.server_principals.type → what the account is, as the pages name it. */
const AUTHENTICATION: Record<string, string> = {
  S: 'sql',
  U: 'windows',
  G: 'windows-group',
  E: 'entra',
  X: 'entra-group',
  C: 'certificate',
  K: 'key',
  R: 'role',
}

// ── reading the change ─────────────────────────────────────────────────────────────────────────

const refuse = (what: string): never => {
  throw new MssqlEngineError('other', what)
}
const str = (v: unknown, what: string): string =>
  typeof v === 'string' && v !== '' ? v : refuse(`${what} is missing`)
const optStr = (v: unknown, what: string): string | undefined =>
  v === undefined || v === null ? undefined : typeof v === 'string' ? v : refuse(`${what} is text`)
const optBool = (v: unknown, what: string): boolean | undefined =>
  v === undefined || v === null ? undefined : typeof v === 'boolean' ? v : refuse(`${what} is true or false`)
const names = (v: unknown, what: string): string[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'string' && x !== '')
    ? (v as string[])
    : refuse(`${what} is a list of names`)

/** What SQL Server has no place for: refused, never ignored. A neutral value (the form's default) passes. */
function refuseUnsupported(o: Record<string, unknown>) {
  const neutral: Record<string, (v: unknown) => boolean> = {
    // a member always uses its roles' permissions
    inherit: (v) => v === true,
    replication: (v) => v === false,
    bypassRls: (v) => v === false,
    connectionLimit: (v) => v === -1,
    validUntil: (v) => v === '',
    comment: (v) => v === '',
    settings: (v) => Array.isArray(v) && v.length === 0,
  }
  for (const [k, ok] of Object.entries(neutral)) {
    const v = o[k]
    if (v !== undefined && v !== null && !ok(v)) refuse(`SQL Server accounts have no "${k}"`)
  }
}

const password = (v: string, redact: boolean) => (redact ? MASKED : quoteConstant(v))
const onOff = (v: boolean) => (v ? 'ON' : 'OFF')

/** The statements of a change as they run (`redact` false) or as they are shown. */
export interface Built {
  /** Each statement, and the database it runs in (null: where the session is). */
  statements: { text: string; shown: string; database: string | null }[]
}

const stmt = (text: string, shown = text, database: string | null = null) => ({ text, shown, database })

// ── logins and server roles ────────────────────────────────────────────────────────────────────

interface Principal {
  name: string
  type: string
}

function loginOptions(o: {
  password?: string | undefined
  oldPassword?: string | undefined
  unlock?: boolean | undefined
  defaultDatabase?: string | undefined
  checkPolicy?: boolean | undefined
  checkExpiration?: boolean | undefined
  rename?: string | undefined
}): { text: string[]; shown: string[] } {
  const text: string[] = []
  const shown: string[] = []
  const add = (t: string, s = t) => {
    text.push(t)
    shown.push(s)
  }
  if (o.password !== undefined) {
    const old = o.oldPassword !== undefined ? ` OLD_PASSWORD = ${quoteConstant(o.oldPassword)}` : ''
    const oldShown = o.oldPassword !== undefined ? ` OLD_PASSWORD = ${MASKED}` : ''
    const unlock = o.unlock === true ? ' UNLOCK' : ''
    add(
      `PASSWORD = ${password(o.password, false)}${old}${unlock}`,
      `PASSWORD = ${MASKED}${oldShown}${unlock}`,
    )
  }
  if (o.defaultDatabase !== undefined) add(`DEFAULT_DATABASE = ${quoteName(o.defaultDatabase)}`)
  if (o.checkPolicy !== undefined) add(`CHECK_POLICY = ${onOff(o.checkPolicy)}`)
  if (o.checkExpiration !== undefined) add(`CHECK_EXPIRATION = ${onOff(o.checkExpiration)}`)
  if (o.rename !== undefined) add(`NAME = ${quoteName(o.rename)}`)
  return { text, shown }
}

/** CHECK_EXPIRATION needs CHECK_POLICY: said before the server says it less clearly. */
function checkPolicyPair(policy: boolean | undefined, expiration: boolean | undefined) {
  if (expiration === true && policy === false) refuse('CHECK_EXPIRATION needs CHECK_POLICY')
}

export function createLoginSql(role: Record<string, unknown>): Built {
  refuseUnsupported(role)
  const name = str(role.name, 'The name')
  const isLogin = optBool(role.login, 'login') ?? true
  const out: Built['statements'] = []
  if (isLogin) {
    const pw = str(role.password, 'A SQL login needs a password; the password')
    const policy = optBool(role.checkPolicy, 'checkPolicy')
    const expiration = optBool(role.checkExpiration, 'checkExpiration')
    checkPolicyPair(policy ?? true, expiration)
    const o = loginOptions({
      password: pw,
      defaultDatabase: optStr(role.defaultDatabase, 'defaultDatabase'),
      checkPolicy: policy,
      checkExpiration: expiration,
    })
    out.push(
      stmt(
        `CREATE LOGIN ${quoteName(name)} WITH ${o.text.join(', ')}`,
        `CREATE LOGIN ${quoteName(name)} WITH ${o.shown.join(', ')}`,
      ),
    )
  } else {
    for (const k of ['password', 'checkPolicy', 'checkExpiration', 'defaultDatabase'])
      if (role[k] !== undefined && role[k] !== null && role[k] !== '') refuse(`A server role has no ${k}`)
    out.push(stmt(`CREATE SERVER ROLE ${quoteName(name)}`))
  }
  for (const [flag, fixed] of Object.entries(FLAG_ROLES))
    if (role[flag] === true)
      out.push(stmt(`ALTER SERVER ROLE ${quoteName(fixed)} ADD MEMBER ${quoteName(name)}`))
  for (const group of role.memberOf === undefined ? [] : names(role.memberOf, 'memberOf'))
    out.push(stmt(`ALTER SERVER ROLE ${quoteName(group)} ADD MEMBER ${quoteName(name)}`))
  return { statements: out }
}

export function alterLoginSql(p: Principal, change: Record<string, unknown>): Built {
  refuseUnsupported(change)
  const role = p.type === 'R'
  const out: Built['statements'] = []
  const enabled = optBool(change.login, 'login')
  const pw = optStr(change.password, 'The password')
  const policy = optBool(change.checkPolicy, 'checkPolicy')
  const expiration = optBool(change.checkExpiration, 'checkExpiration')
  const defaultDatabase = optStr(change.defaultDatabase, 'defaultDatabase')
  const rename = optStr(change.rename, 'The new name')
  const unlock = optBool(change.unlock, 'unlock')
  if (role) {
    if (enabled === true) refuse('A server role cannot log in; make a login instead')
    if (pw !== undefined || policy !== undefined || expiration !== undefined || defaultDatabase !== undefined)
      refuse('A server role has no password or login options')
  } else if (p.type !== 'S' && (pw !== undefined || policy !== undefined || expiration !== undefined)) {
    refuse('Only a SQL login has a password here; a Windows or Microsoft Entra login has its own')
  }
  checkPolicyPair(policy, expiration)
  if (unlock === true && pw === undefined) refuse('A login is unlocked with a new password')
  const name = quoteName(p.name)
  if (!role) {
    const o = loginOptions({
      password: pw,
      unlock,
      defaultDatabase,
      checkPolicy: policy,
      checkExpiration: expiration,
    })
    // CHECK_POLICY OFF before a password the policy would refuse; ON after it
    if (o.text.length > 0)
      out.push(
        stmt(
          `ALTER LOGIN ${name} WITH ${o.text.join(', ')}`,
          `ALTER LOGIN ${name} WITH ${o.shown.join(', ')}`,
        ),
      )
    if (enabled !== undefined) out.push(stmt(`ALTER LOGIN ${name} ${enabled ? 'ENABLE' : 'DISABLE'}`))
  }
  for (const [flag, fixed] of Object.entries(FLAG_ROLES) as [FlagRole, string][]) {
    const v = optBool(change[flag], flag)
    if (v !== undefined)
      out.push(stmt(`ALTER SERVER ROLE ${quoteName(fixed)} ${v ? 'ADD' : 'DROP'} MEMBER ${name}`))
  }
  if (rename !== undefined)
    out.push(
      stmt(
        role
          ? `ALTER SERVER ROLE ${name} WITH NAME = ${quoteName(rename)}`
          : `ALTER LOGIN ${name} WITH NAME = ${quoteName(rename)}`,
      ),
    )
  return { statements: out }
}

export const dropPrincipalSql = (p: Principal) =>
  stmt(p.type === 'R' ? `DROP SERVER ROLE ${quoteName(p.name)}` : `DROP LOGIN ${quoteName(p.name)}`)

// ── in a database ──────────────────────────────────────────────────────────────────────────────

function membershipSql(change: Record<string, unknown>): Built {
  const action =
    change.action === 'grant'
      ? 'ADD'
      : change.action === 'revoke'
        ? 'DROP'
        : refuse('A membership is granted or revoked')
  // a SQL Server membership has no options: inherit and set are what it always is
  if (change.admin === true || change.optionOnly !== undefined || change.grantedBy !== undefined)
    refuse('A SQL Server role membership has no options')
  const role = str(change.role, 'The role')
  const member = str(change.member, 'The member')
  const database = optStr(change.database, 'database')
  return {
    statements: [
      stmt(
        `ALTER ${database === undefined ? 'SERVER ROLE' : 'ROLE'} ${quoteName(role)} ${action} MEMBER ${quoteName(member)}`,
        undefined,
        database ?? null,
      ),
    ],
  }
}

export function databaseUserSql(change: Record<string, unknown>): Built {
  const database = str(change.database, 'The database')
  const action = change.action
  if (action === 'drop')
    return { statements: [stmt(`DROP USER ${quoteName(str(change.name, 'The user'))}`, undefined, database)] }
  if (action === 'alter') {
    // the schema its unqualified names are looked up in and created in
    const user = quoteName(str(change.name, 'The user'))
    const schema = str(change.defaultSchema, 'defaultSchema')
    return {
      statements: [
        stmt(`ALTER USER ${user} WITH DEFAULT_SCHEMA = ${quoteName(schema)}`, undefined, database),
      ],
    }
  }
  if (action !== 'create') refuse('A database user is created, changed or dropped')
  const login = optStr(change.login, 'The login')
  const name = optStr(change.name, 'The user') ?? login ?? refuse('The user is missing')
  const schema = optStr(change.defaultSchema, 'defaultSchema')
  const out = [
    stmt(
      `CREATE USER ${quoteName(name)}${login !== undefined ? ` FOR LOGIN ${quoteName(login)}` : ' WITHOUT LOGIN'}${
        schema !== undefined ? ` WITH DEFAULT_SCHEMA = ${quoteName(schema)}` : ''
      }`,
      undefined,
      database,
    ),
  ]
  for (const r of change.roles === undefined ? [] : names(change.roles, 'roles'))
    out.push(stmt(`ALTER ROLE ${quoteName(r)} ADD MEMBER ${quoteName(name)}`, undefined, database))
  return { statements: out }
}

export function databaseRoleSql(change: Record<string, unknown>): Built {
  const database = str(change.database, 'The database')
  const name = quoteName(str(change.name, 'The role'))
  if (change.action === 'create') return { statements: [stmt(`CREATE ROLE ${name}`, undefined, database)] }
  if (change.action === 'drop') return { statements: [stmt(`DROP ROLE ${name}`, undefined, database)] }
  return refuse('A database role is created or dropped')
}

// ── permissions ────────────────────────────────────────────────────────────────────────────────

/** A target of permissions as this engine reads it. */
export type MssqlTarget =
  | { kind: 'server' }
  | { kind: 'database'; name: string }
  | { kind: 'schema'; schema: string }
  | { kind: 'object'; schema: string; name: string; objectKind: string }
  | { kind: 'type'; schema: string; name: string }

const OBJECT_PERMISSIONS: Record<string, string[]> = {
  table: [
    'SELECT',
    'INSERT',
    'UPDATE',
    'DELETE',
    'REFERENCES',
    'ALTER',
    'CONTROL',
    'TAKE OWNERSHIP',
    'VIEW DEFINITION',
    'VIEW CHANGE TRACKING',
  ],
  view: [
    'SELECT',
    'INSERT',
    'UPDATE',
    'DELETE',
    'REFERENCES',
    'ALTER',
    'CONTROL',
    'TAKE OWNERSHIP',
    'VIEW DEFINITION',
    'VIEW CHANGE TRACKING',
  ],
  procedure: ['EXECUTE', 'ALTER', 'CONTROL', 'TAKE OWNERSHIP', 'VIEW DEFINITION'],
  function: ['EXECUTE', 'REFERENCES', 'ALTER', 'CONTROL', 'TAKE OWNERSHIP', 'VIEW DEFINITION'],
  'table-function': ['SELECT', 'REFERENCES', 'ALTER', 'CONTROL', 'TAKE OWNERSHIP', 'VIEW DEFINITION'],
  synonym: [
    'SELECT',
    'INSERT',
    'UPDATE',
    'DELETE',
    'EXECUTE',
    'CONTROL',
    'TAKE OWNERSHIP',
    'VIEW DEFINITION',
  ],
  sequence: ['UPDATE', 'REFERENCES', 'ALTER', 'CONTROL', 'TAKE OWNERSHIP', 'VIEW DEFINITION'],
}
const TYPE_PERMISSIONS = ['REFERENCES', 'EXECUTE', 'CONTROL', 'TAKE OWNERSHIP', 'VIEW DEFINITION']

/** The class of sys.fn_builtin_permissions of a target whose permissions the server lists itself. */
const BUILTIN_CLASS = { server: 'SERVER', database: 'DATABASE', schema: 'SCHEMA' } as const

export function readTarget(t: PrivilegeTarget): MssqlTarget {
  const s = (k: string) => str((t as Record<string, unknown>)[k], `The target's ${k}`)
  switch (t.kind) {
    case 'server':
      return { kind: 'server' }
    case 'database':
      return { kind: 'database', name: s('name') }
    case 'schema':
      return { kind: 'schema', schema: s('schema') }
    case 'object': {
      const objectKind = s('objectKind')
      if (OBJECT_PERMISSIONS[objectKind] === undefined)
        refuse(`Permissions of a ${objectKind} are not read here`)
      return { kind: 'object', schema: s('schema'), name: s('name'), objectKind }
    }
    case 'type':
      return { kind: 'type', schema: s('schema'), name: s('name') }
    default:
      return refuse(`"${t.kind}" is not a target of permissions on SQL Server`)
  }
}

const onClause = (t: MssqlTarget): string => {
  switch (t.kind) {
    case 'server':
    case 'database':
      return ''
    case 'schema':
      return ` ON SCHEMA::${quoteName(t.schema)}`
    case 'object':
      return ` ON OBJECT::${quoteName(t.schema)}.${quoteName(t.name)}`
    case 'type':
      return ` ON TYPE::${quoteName(t.schema)}.${quoteName(t.name)}`
  }
}

/** A permission name as GRANT takes it: words of capital letters. */
const PERMISSION = /^[A-Z]+( [A-Z]+)*$/

function privilegeSql(
  change: Record<string, unknown>,
  target: MssqlTarget,
  available: readonly string[],
): Built {
  const action = change.action
  if (action !== 'grant' && action !== 'revoke' && action !== 'deny')
    refuse('A permission is granted, denied or revoked')
  const list =
    change.privileges === 'ALL'
      ? [...available]
      : names(change.privileges, 'privileges').map((p) => {
          const u = p.toUpperCase()
          if (!PERMISSION.test(u) || (available.length > 0 && !available.includes(u)))
            refuse(`${p} is not a permission of this object`)
          return u
        })
  if (list.length === 0) refuse('No permission is named')
  const grantees = Array.isArray(change.grantees)
    ? (change.grantees as unknown[])
    : refuse('grantees is a list')
  if (grantees.length === 0) refuse('No grantee is named')
  const who = grantees
    .map((g) =>
      g === null
        ? 'public'
        : typeof g === 'string' && g !== ''
          ? quoteName(g)
          : refuse('A grantee is a name'),
    )
    .join(', ')
  const option = optBool(change.grantOption, 'grantOption') === true
  const cascade = optBool(change.cascade, 'cascade') === true
  const on = onClause(target)
  const text =
    action === 'grant'
      ? `GRANT ${list.join(', ')}${on} TO ${who}${option ? ' WITH GRANT OPTION' : ''}`
      : action === 'deny'
        ? `DENY ${list.join(', ')}${on} TO ${who}${cascade ? ' CASCADE' : ''}`
        : // a privilege held with the grant option is revoked only with CASCADE, which also takes it
          // from those the grantee granted it to: that is what revoking it means
          `REVOKE ${option ? 'GRANT OPTION FOR ' : ''}${list.join(', ')}${on} FROM ${who} CASCADE`
  // permissions of the server are granted in master
  return { statements: [stmt(text, undefined, target.kind === 'server' ? 'master' : null)] }
}

// ── reading ────────────────────────────────────────────────────────────────────────────────────

const PRINCIPALS = `
SELECT p.name, p.type,
       CONVERT(nvarchar(1), p.is_disabled) AS disabled,
       CONVERT(nvarchar(1), CASE WHEN p.type = 'R' AND (p.is_fixed_role = 1 OR p.name = N'public') OR p.name LIKE N'##%' THEN 1 ELSE 0 END) AS predefined,
       p.default_database_name AS default_database,
       CONVERT(nvarchar(1), l.is_policy_checked) AS policy, CONVERT(nvarchar(1), l.is_expiration_checked) AS expiration,
       CONVERT(nvarchar(1), CASE WHEN p.type = 'S' THEN LOGINPROPERTY(p.name, 'IsLocked') END) AS locked,
       CONVERT(nvarchar(1), CASE WHEN p.type = 'S' THEN LOGINPROPERTY(p.name, 'IsMustChange') END) AS must_change,
       CONVERT(nvarchar(1), CASE WHEN p.type = 'S' THEN LOGINPROPERTY(p.name, 'IsExpired') END) AS expired,
       CONVERT(nvarchar(30), p.create_date, 126) AS created
  FROM sys.server_principals p
  LEFT JOIN sys.sql_logins l ON l.principal_id = p.principal_id
 WHERE p.type IN ('S', 'U', 'G', 'E', 'X', 'C', 'K', 'R')
 ORDER BY p.name`

const MEMBERS = `
SELECT r.name AS role, m.name AS member
  FROM sys.server_role_members rm
  JOIN sys.server_principals r ON r.principal_id = rm.role_principal_id
  JOIN sys.server_principals m ON m.principal_id = rm.member_principal_id`

interface Membership {
  role: string
  member: string
  grantor: null
  admin: false
  inherit: null
  set: null
}

function summaries(
  rows: Awaited<ReturnType<typeof mssqlRecords>>,
  members: Awaited<ReturnType<typeof mssqlRecords>>,
): AccountSummary[] {
  const memberships: Membership[] = members.map((m) => ({
    role: m.role ?? '',
    member: m.member ?? '',
    grantor: null,
    admin: false,
    inherit: null,
    set: null,
  }))
  return rows.map((r) => {
    const name = r.name ?? ''
    const type = r.type ?? ''
    const memberOf = memberships.filter((m) => m.member === name)
    const inRole = (role: string) => memberOf.some((m) => m.role === role)
    const predefined = r.predefined === '1'
    const canLogin = type !== 'R' && r.disabled !== '1'
    return {
      name,
      canLogin,
      native: {
        login: canLogin,
        superuser: inRole('sysadmin'),
        createDb: inRole('dbcreator'),
        createRole: inRole('securityadmin'),
        inherit: true,
        predefined,
        authentication: AUTHENTICATION[type] ?? type,
        // made and changed where the identity lives, or shipped with the server
        readOnly: predefined || (type !== 'S' && type !== 'R'),
        disabled: r.disabled === '1',
        ...(type === 'S'
          ? {
              checkPolicy: r.policy === '1',
              checkExpiration: r.expiration === '1',
              locked: r.locked === '1',
              mustChange: r.must_change === '1',
              expired: r.expired === '1',
            }
          : {}),
        defaultDatabase: r.default_database ?? null,
        created: r.created ?? null,
        memberOf,
        members: memberships.filter((m) => m.role === name),
        settings: [],
      },
    }
  })
}

/** The users of a login in every database the session may enter, with their database roles. */
async function databasesOf(s: MssqlSession, login: string): Promise<Record<string, unknown>[]> {
  const dbs = await mssqlRecords(
    s,
    `SELECT d.name FROM sys.databases d
      WHERE d.state = 0 AND HAS_DBACCESS(d.name) = 1 AND d.is_in_standby = 0 ORDER BY d.name`,
    [],
    'accounts',
  )
  if (dbs.length === 0) return []
  const parts = dbs.map((d) => {
    const db = quoteName(d.name ?? '')
    return `SELECT ${quoteConstant(d.name ?? '')} AS [database], u.name AS [user], u.default_schema_name AS default_schema,
              (SELECT STRING_AGG(CONVERT(nvarchar(max), r.name), N'|') FROM ${db}.sys.database_role_members m
                 JOIN ${db}.sys.database_principals r ON r.principal_id = m.role_principal_id
                WHERE m.member_principal_id = u.principal_id) AS roles
         FROM ${db}.sys.database_principals u
        WHERE u.sid = SUSER_SID(@p0) AND u.type IN ('S', 'U', 'G', 'E', 'X')`
  })
  const rows = await mssqlRecords(s, parts.join('\nUNION ALL\n'), [login], 'accounts')
  return rows.map((r) => ({
    database: r.database,
    user: r.user,
    defaultSchema: r.default_schema,
    roles: r.roles === null || r.roles === undefined ? [] : r.roles.split('|'),
  }))
}

const ENTRIES = (scope: 'server' | 'database') =>
  scope === 'server'
    ? `SELECT g.name AS grantee, o.name AS grantor, p.permission_name AS permission, p.state
         FROM sys.server_permissions p
         JOIN sys.server_principals g ON g.principal_id = p.grantee_principal_id
         JOIN sys.server_principals o ON o.principal_id = p.grantor_principal_id
        WHERE p.class = 100`
    : `SELECT g.name AS grantee, o.name AS grantor, p.permission_name AS permission, p.state
         FROM sys.database_permissions p
         JOIN sys.database_principals g ON g.principal_id = p.grantee_principal_id
         JOIN sys.database_principals o ON o.principal_id = p.grantor_principal_id
        WHERE p.class = @p0 AND p.major_id = @p1 AND p.minor_id = 0`

/** A grant as the privileges page reads it: one entry per grantee and grantor. */
export interface MssqlAclEntry {
  /** null: everyone (the public role). */
  grantee: string | null
  grantor: string
  privileges: { privilege: string; grantable: boolean; denied: boolean }[]
}

export function aclEntries(rows: readonly Record<string, string | null | undefined>[]): MssqlAclEntry[] {
  const out = new Map<string, MssqlAclEntry>()
  for (const r of rows) {
    const grantee = r.grantee === 'public' ? null : (r.grantee ?? null)
    const key = `${grantee ?? ''}\u0000${r.grantor ?? ''}`
    const e = out.get(key) ?? { grantee, grantor: r.grantor ?? '', privileges: [] }
    e.privileges.push({ privilege: r.permission ?? '', grantable: r.state === 'W', denied: r.state === 'D' })
    out.set(key, e)
  }
  return [...out.values()]
}

export interface MssqlAccountsPort
  extends Required<Omit<AccountsPort, 'defaultPrivilegeClasses' | 'defaultPrivileges' | 'grantable'>> {
  attributes: readonly AccountAttribute[]
  grantees(s: Session): Promise<string[]>
}

export function createMssqlAccountsPort(): MssqlAccountsPort {
  async function principal(s: Session, name: string): Promise<Principal> {
    const r = await mssqlRecords(
      s,
      'SELECT p.name, p.type FROM sys.server_principals p WHERE p.name = @p0',
      [name],
      'accounts',
    )
    const p = r[0]
    if (p === undefined)
      throw new MssqlEngineError('not-found', `There is no login or server role named ${name}`)
    return { name: p.name ?? name, type: p.type ?? '' }
  }

  async function available(s: MssqlSession, t: MssqlTarget): Promise<string[]> {
    if (t.kind === 'object') return OBJECT_PERMISSIONS[t.objectKind] ?? []
    if (t.kind === 'type') return TYPE_PERMISSIONS
    const rows = await mssqlRecords(
      s,
      'SELECT DISTINCT b.permission_name FROM sys.fn_builtin_permissions(@p0) b ORDER BY b.permission_name',
      [BUILTIN_CLASS[t.kind]],
      'accounts',
    )
    return rows.map((r) => r.permission_name ?? '').filter((n) => n !== '')
  }

  async function build(session: Session, change: AccountChange): Promise<Built> {
    const s = ms(session)
    const c = change as Record<string, unknown>
    switch (change.kind) {
      case 'create-role':
        return createLoginSql((c.role ?? refuse('The account is missing')) as Record<string, unknown>)
      case 'alter-role': {
        const p = await principal(s, str(c.name, 'The account'))
        return alterLoginSql(p, (c.change ?? {}) as Record<string, unknown>)
      }
      case 'drop-roles': {
        const out: Built['statements'] = []
        for (const n of names(c.names, 'names')) out.push(dropPrincipalSql(await principal(s, n)))
        return { statements: out }
      }
      case 'membership':
        return membershipSql(c)
      case 'database-user':
        return databaseUserSql(c)
      case 'database-role':
        return databaseRoleSql(c)
      case 'privilege': {
        const target = readTarget((c.target ?? refuse('The target is missing')) as PrivilegeTarget)
        return privilegeSql(c, target, await available(s, target))
      }
      default:
        return refuse(`"${change.kind}" is not a change of SQL Server accounts`)
    }
  }

  /** A statement as it is sent from the session's database. */
  const located = (s: MssqlSession, x: Built['statements'][number]) =>
    x.database === null || x.database === s.database
      ? { text: x.text, shown: x.shown }
      : {
          text: `EXEC ${quoteName(x.database)}.sys.sp_executesql ${quoteConstant(x.text)}`,
          shown: `EXEC ${quoteName(x.database)}.sys.sp_executesql ${quoteConstant(x.shown)}`,
        }

  const shownOf = (s: MssqlSession, b: Built): NativeQuery[] =>
    b.statements.map((x) => ({ language: MSSQL_TSQL, text: located(s, x).shown }))

  return {
    changeKinds: MSSQL_CHANGE_KINDS,
    attributes: MSSQL_ACCOUNT_ATTRIBUTES,

    async list(s) {
      return summaries(
        await mssqlRecords(s, PRINCIPALS, [], 'accounts'),
        await mssqlRecords(s, MEMBERS, [], 'accounts'),
      )
    },

    async get(session, name) {
      const s = ms(session)
      const all = summaries(
        await mssqlRecords(s, PRINCIPALS.replace('ORDER BY p.name', 'AND p.name = @p0'), [name], 'accounts'),
        await mssqlRecords(s, MEMBERS, [], 'accounts'),
      )
      const a = all[0]
      if (a === undefined) return null
      if (a.native.authentication !== 'role') a.native.databases = await databasesOf(s, name)
      return a
    },

    async previewChange(session, change) {
      const s = ms(session)
      return shownOf(s, await build(s, change))
    },

    async applyChange(session, change) {
      const s = ms(session)
      const b = await build(s, change)
      const l = b.statements.map((x) => located(s, x))
      // CREATE LOGIN and the rest run one by one: a login is not made inside a user transaction
      await mssqlRunAll(
        s,
        l.map((x) => x.text),
        'accounts',
        { logAs: l.map((x) => x.shown), atomic: false },
      )
      return shownOf(s, b)
    },

    async changeOwnPassword(session, newPassword, current) {
      const s = ms(session)
      const me = (await mssqlRecords(s, 'SELECT SUSER_SNAME() AS me', [], 'accounts'))[0]?.me ?? ''
      // without ALTER ANY LOGIN the server asks for the password the login has now
      const any = await mssqlRecords(
        s,
        "SELECT CONVERT(nvarchar(1), ISNULL(HAS_PERMS_BY_NAME(NULL, NULL, 'ALTER ANY LOGIN'), 0)) AS ok",
        [],
        'accounts',
      )
      const old = any[0]?.ok === '1' ? undefined : current
      if (any[0]?.ok !== '1' && current === undefined)
        throw new MssqlEngineError('permission', 'The current password is needed to change it')
      const o = loginOptions({ password: newPassword, oldPassword: old })
      await mssqlRunAll(s, [`ALTER LOGIN ${quoteName(me)} WITH ${o.text.join(', ')}`], 'accounts', {
        logAs: [`ALTER LOGIN ${quoteName(me)} WITH ${o.shown.join(', ')}`],
      })
    },

    async changeKindsFor(s) {
      const r = (
        await mssqlRecords(
          s,
          `SELECT CONVERT(nvarchar(1), ISNULL(HAS_PERMS_BY_NAME(NULL, NULL, 'ALTER ANY LOGIN'), 0)) AS logins,
                  CONVERT(nvarchar(1), ISNULL(HAS_PERMS_BY_NAME(NULL, NULL, 'ALTER ANY SERVER ROLE'), 0)) AS roles,
                  CONVERT(nvarchar(1), ISNULL(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'ALTER ANY USER'), 0)) AS users,
                  CONVERT(nvarchar(1), ISNULL(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'ALTER ANY ROLE'), 0)) AS db_roles`,
          [],
          'accounts',
        )
      )[0]
      const kinds: string[] = []
      if (r?.logins === '1') kinds.push('create-role', 'alter-role', 'drop-roles')
      if (r?.roles === '1' || r?.db_roles === '1' || r?.logins === '1') kinds.push('membership')
      // whoever holds a permission with GRANT OPTION, or owns the object, may grant it
      kinds.push('privilege')
      if (r?.users === '1' || r?.logins === '1') kinds.push('database-user')
      if (r?.db_roles === '1') kinds.push('database-role')
      return kinds
    },

    async privileges(session, given): Promise<PrivilegeReport> {
      const s = ms(session)
      const t = readTarget(given)
      const avail = await available(s, t)
      let rows: Awaited<ReturnType<typeof mssqlRecords>> = []
      let owner: string | null = null
      if (t.kind === 'server') rows = await mssqlRecords(s, ENTRIES('server'), [], 'accounts')
      else if (t.kind === 'database') {
        if (t.name !== s.database) refuse('The permissions of a database are read on a connection to it')
        rows = await mssqlRecords(s, ENTRIES('database'), ['0', '0'], 'accounts')
        owner =
          (
            await mssqlRecords(
              s,
              'SELECT SUSER_SNAME(d.owner_sid) AS o FROM sys.databases d WHERE d.name = DB_NAME()',
              [],
              'accounts',
            )
          )[0]?.o ?? null
      } else {
        const id =
          t.kind === 'schema'
            ? await mssqlRecords(
                s,
                'SELECT CONVERT(nvarchar(20), SCHEMA_ID(@p0)) AS id, USER_NAME(s.principal_id) AS o FROM sys.schemas s WHERE s.name = @p0',
                [t.schema],
                'accounts',
              )
            : t.kind === 'type'
              ? await mssqlRecords(
                  s,
                  'SELECT CONVERT(nvarchar(20), t.user_type_id) AS id, USER_NAME(COALESCE(t.principal_id, s.principal_id)) AS o FROM sys.types t JOIN sys.schemas s ON s.schema_id = t.schema_id WHERE s.name = @p0 AND t.name = @p1',
                  [t.schema, t.name],
                  'accounts',
                )
              : await mssqlRecords(
                  s,
                  'SELECT CONVERT(nvarchar(20), o.object_id) AS id, USER_NAME(COALESCE(o.principal_id, s.principal_id)) AS o FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id WHERE s.name = @p0 AND o.name = @p1',
                  [t.schema, t.name],
                  'accounts',
                )
        const found = id[0]
        if (found?.id == null)
          throw new MssqlEngineError('not-found', 'The object is not there, or the login may not see it')
        owner = found.o ?? null
        const cls = t.kind === 'schema' ? '3' : t.kind === 'type' ? '6' : '1'
        rows = await mssqlRecords(s, ENTRIES('database'), [cls, found.id], 'accounts')
      }
      const entries = aclEntries(rows)
      return { owner, explicit: entries.length > 0, entries, available: avail, deny: true }
    },

    targetOf(ref: ObjectRef): PrivilegeTarget | null {
      const [d, sc, o, ...rest] = ref.path
      if (d === undefined) return { kind: 'server' }
      if (d.kind !== 'database' || rest.length > 0) return null
      if (sc === undefined) return { kind: 'database', name: d.name }
      if (sc.kind !== 'schema') return null
      if (o === undefined) return { kind: 'schema', schema: sc.name }
      const objectKind =
        o.kind === 'table' ||
        o.kind === 'view' ||
        o.kind === 'procedure' ||
        o.kind === 'synonym' ||
        o.kind === 'sequence'
          ? o.kind
          : o.kind === 'function'
            ? 'function'
            : null
      if (o.kind === 'type') return { kind: 'type', schema: sc.name, name: o.name }
      return objectKind === null ? null : { kind: 'object', schema: sc.name, name: o.name, objectKind }
    },

    async grantsTo(session, account): Promise<AdminTable> {
      const s = ms(session)
      const server = s.scope.level === 'server'
      if (server)
        return mssqlAdminTable(
          s,
          `SELECT p.class_desc AS class, p.permission_name AS permission, p.state_desc AS state, o.name AS grantor
             FROM sys.server_permissions p
             JOIN sys.server_principals g ON g.principal_id = p.grantee_principal_id
             JOIN sys.server_principals o ON o.principal_id = p.grantor_principal_id
            WHERE g.name = COALESCE(@p0, N'public')
            ORDER BY p.class_desc, p.permission_name`,
          [account],
          'accounts',
        )
      // a login's grants in a database are its user's there
      return mssqlAdminTable(
        s,
        `SELECT p.class_desc AS class,
                CASE p.class WHEN 1 THEN OBJECT_SCHEMA_NAME(p.major_id) + N'.' + OBJECT_NAME(p.major_id)
                             WHEN 3 THEN SCHEMA_NAME(p.major_id)
                             WHEN 6 THEN TYPE_NAME(p.major_id) END AS object,
                CASE WHEN p.minor_id > 0 THEN COL_NAME(p.major_id, p.minor_id) END AS [column],
                p.permission_name AS permission, p.state_desc AS state, o.name AS grantor
           FROM sys.database_permissions p
           JOIN sys.database_principals g ON g.principal_id = p.grantee_principal_id
           JOIN sys.database_principals o ON o.principal_id = p.grantor_principal_id
          WHERE g.name = COALESCE(@p0, N'public')
             OR (@p0 IS NOT NULL AND g.sid = SUSER_SID(@p0) AND g.type <> 'R')
          ORDER BY p.class, 2, p.permission_name`,
        [account],
        'accounts',
      )
    },

    async grantees(session) {
      const s = ms(session)
      const rows =
        s.scope.level === 'server'
          ? await mssqlRecords(
              s,
              "SELECT p.name FROM sys.server_principals p WHERE p.type IN ('S', 'U', 'G', 'E', 'X', 'R') AND p.name NOT LIKE N'##%' ORDER BY p.name",
              [],
              'accounts',
            )
          : await mssqlRecords(
              s,
              "SELECT p.name FROM sys.database_principals p WHERE p.type IN ('S', 'U', 'G', 'E', 'X', 'R', 'C', 'K') AND p.name NOT IN (N'sys', N'INFORMATION_SCHEMA') AND p.name NOT LIKE N'##%' ORDER BY p.name",
              [],
              'accounts',
            )
      return rows.map((r) => r.name ?? '').filter((n) => n !== '' && n !== 'public')
    },
  }
}
