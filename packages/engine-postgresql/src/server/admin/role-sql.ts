/**
 * The statements of the roles and privileges pages, as text: every change is built here, shown as
 * a preview and then run unchanged. Names are always quoted; values are string constants.
 */
import { quoteIdentAlways as ident, quoteLiteral, quoteQualifiedAlways } from '@bettermyadmin/pg-sql'
import { type AclObjectKind, privilegesOf } from './acl.ts'

const V16 = 160000

/** What a preview shows in place of a password or its verifier. */
export const REDACTED = '********'

export interface RoleAttributes {
  superuser?: boolean
  createDb?: boolean
  createRole?: boolean
  inherit?: boolean
  login?: boolean
  replication?: boolean
  bypassRls?: boolean
  /** -1 is no limit. */
  connectionLimit?: number
  /** A timestamp the server reads, 'infinity', or null for no expiry. */
  validUntil?: string | null
  /** The PASSWORD operand as it is to be written (a verifier, or the clear text); null removes the password. */
  password?: string | null
}

export interface RoleDefinition extends RoleAttributes {
  name: string
  comment?: string | null
  /** Roles the new role becomes a member of. */
  memberOf?: readonly string[]
}

export interface RoleAlteration extends RoleAttributes {
  comment?: string | null
  rename?: string
}

export interface SqlOptions {
  /** Write `REDACTED` instead of the password operand: for previews. */
  redact?: boolean
}

function attributeWords(a: RoleAttributes, opts: SqlOptions): string[] {
  const words: string[] = []
  const flag = (v: boolean | undefined, on: string) => {
    if (v !== undefined) words.push(v ? on : `NO${on}`)
  }
  flag(a.superuser, 'SUPERUSER')
  flag(a.createDb, 'CREATEDB')
  flag(a.createRole, 'CREATEROLE')
  flag(a.inherit, 'INHERIT')
  flag(a.login, 'LOGIN')
  flag(a.replication, 'REPLICATION')
  flag(a.bypassRls, 'BYPASSRLS')
  if (a.connectionLimit !== undefined) {
    if (!Number.isInteger(a.connectionLimit) || a.connectionLimit < -1) {
      throw new RangeError('A connection limit is -1 (none) or a count')
    }
    words.push(`CONNECTION LIMIT ${a.connectionLimit}`)
  }
  if (a.password !== undefined) {
    words.push(
      a.password === null
        ? 'PASSWORD NULL'
        : `PASSWORD ${quoteLiteral(opts.redact === true ? REDACTED : a.password)}`,
    )
  }
  if (a.validUntil !== undefined) words.push(`VALID UNTIL ${quoteLiteral(a.validUntil ?? 'infinity')}`)
  return words
}

const commentSql = (name: string, comment: string | null): string =>
  `COMMENT ON ROLE ${ident(name)} IS ${comment === null || comment === '' ? 'NULL' : quoteLiteral(comment)}`

export function createRoleSql(def: RoleDefinition, opts: SqlOptions = {}): string[] {
  const words = attributeWords(def, opts)
  if (def.memberOf !== undefined && def.memberOf.length > 0) {
    words.push(`IN ROLE ${def.memberOf.map(ident).join(', ')}`)
  }
  const out = [`CREATE ROLE ${ident(def.name)}${words.length > 0 ? ` WITH ${words.join(' ')}` : ''}`]
  if (def.comment != null && def.comment !== '') out.push(commentSql(def.name, def.comment))
  return out
}

/** Attributes first, the new name last: every statement but the last names the role as it is. */
export function alterRoleSql(name: string, change: RoleAlteration, opts: SqlOptions = {}): string[] {
  const out: string[] = []
  const words = attributeWords(change, opts)
  if (words.length > 0) out.push(`ALTER ROLE ${ident(name)} WITH ${words.join(' ')}`)
  if (change.comment !== undefined) out.push(commentSql(name, change.comment))
  if (change.rename !== undefined && change.rename !== name) {
    out.push(`ALTER ROLE ${ident(name)} RENAME TO ${ident(change.rename)}`)
  }
  return out
}

export function dropRoleSql(names: readonly string[], opts: { ifExists?: boolean } = {}): string[] {
  if (names.length === 0) return []
  return [`DROP ROLE ${opts.ifExists === true ? 'IF EXISTS ' : ''}${names.map(ident).join(', ')}`]
}

// ── memberships ────────────────────────────────────────────────────────────────────────────────

export interface MembershipChange {
  action: 'grant' | 'revoke'
  /** The group. */
  role: string
  member: string
  /** Grant: the options of the membership (INHERIT and SET from PostgreSQL 16). */
  admin?: boolean
  inherit?: boolean
  set?: boolean
  /** Revoke: take away only this option and keep the membership. */
  optionOnly?: 'admin' | 'inherit' | 'set'
  grantedBy?: string
  cascade?: boolean
}

export function membershipSql(c: MembershipChange, versionNum: number): string[] {
  const by = c.grantedBy !== undefined ? ` GRANTED BY ${ident(c.grantedBy)}` : ''
  if (c.action === 'grant') {
    if (versionNum < V16) {
      if (c.inherit !== undefined || c.set !== undefined) {
        throw new RangeError('INHERIT and SET options of a membership need PostgreSQL 16')
      }
      return [
        `GRANT ${ident(c.role)} TO ${ident(c.member)}${c.admin === true ? ' WITH ADMIN OPTION' : ''}${by}`,
      ]
    }
    const options = [
      c.admin !== undefined ? `ADMIN ${c.admin ? 'TRUE' : 'FALSE'}` : '',
      c.inherit !== undefined ? `INHERIT ${c.inherit ? 'TRUE' : 'FALSE'}` : '',
      c.set !== undefined ? `SET ${c.set ? 'TRUE' : 'FALSE'}` : '',
    ].filter((o) => o !== '')
    return [
      `GRANT ${ident(c.role)} TO ${ident(c.member)}${options.length > 0 ? ` WITH ${options.join(', ')}` : ''}${by}`,
    ]
  }
  if (c.optionOnly !== undefined && c.optionOnly !== 'admin' && versionNum < V16) {
    throw new RangeError('INHERIT and SET options of a membership need PostgreSQL 16')
  }
  const only = c.optionOnly !== undefined ? `${c.optionOnly.toUpperCase()} OPTION FOR ` : ''
  return [
    `REVOKE ${only}${ident(c.role)} FROM ${ident(c.member)}${by}${c.cascade === true ? ' CASCADE' : ''}`,
  ]
}

// ── settings of a role or database ─────────────────────────────────────────────────────────────

/** Parameters whose value is a list of names that are quoted one by one (GUC_LIST_QUOTE). */
const LIST_QUOTE = new Set([
  'search_path',
  'temp_tablespaces',
  'session_preload_libraries',
  'shared_preload_libraries',
  'local_preload_libraries',
  'unix_socket_directories',
])

/** `a.b` for an extension's parameter; each part a name. */
export function parameterName(name: string): string {
  const parts = name.split('.')
  if (!parts.every((p) => /^[A-Za-z_][A-Za-z0-9_$]*$/.test(p)) || parts.length > 2) {
    throw new RangeError(`"${name}" is not the name of a configuration parameter`)
  }
  return parts.map((p) => ident(p.toLowerCase())).join('.')
}

/** The elements of a list value as the server would split it: commas outside double quotes. */
function listElements(value: string): string[] {
  const out: string[] = []
  let cur = ''
  let quoted = false
  let wasQuoted = false
  const push = () => {
    const v = wasQuoted ? cur : cur.trim()
    if (v !== '' || wasQuoted) out.push(v)
    cur = ''
    wasQuoted = false
  }
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] as string
    if (quoted) {
      if (ch === '"') {
        if (value[i + 1] === '"') {
          cur += '"'
          i++
        } else quoted = false
      } else cur += ch
    } else if (ch === '"' && cur.trim() === '') {
      quoted = true
      wasQuoted = true
      cur = ''
    } else if (ch === ',') push()
    else if (!wasQuoted || ch.trim() !== '') cur += ch
  }
  push()
  return out
}

/** The right-hand side of `SET name TO …`. */
export function parameterValue(name: string, value: string): string {
  if (LIST_QUOTE.has(name.toLowerCase())) {
    const items = listElements(value)
    return items.length === 0 ? "''" : items.map((v) => quoteLiteral(v)).join(', ')
  }
  return quoteLiteral(value)
}

export interface ScopedSetting {
  role?: string
  database?: string
  name: string
  /** null resets the parameter for the scope. */
  value: string | null
}

/** `ALTER ROLE … [IN DATABASE …] SET`, or `ALTER DATABASE … SET` when no role is named. */
export function scopedSettingSql(c: ScopedSetting): string[] {
  const action =
    c.value === null
      ? `RESET ${parameterName(c.name)}`
      : `SET ${parameterName(c.name)} TO ${parameterValue(c.name, c.value)}`
  if (c.role !== undefined) {
    const inDb = c.database !== undefined ? ` IN DATABASE ${ident(c.database)}` : ''
    return [`ALTER ROLE ${ident(c.role)}${inDb} ${action}`]
  }
  if (c.database === undefined) throw new RangeError('A setting belongs to a role, a database or both')
  return [`ALTER DATABASE ${ident(c.database)} ${action}`]
}

// ── object privileges ──────────────────────────────────────────────────────────────────────────

export type PrivilegeTarget =
  | { kind: 'database'; name: string }
  | { kind: 'schema'; schema: string }
  | { kind: 'table'; schema: string; name: string }
  | { kind: 'column'; schema: string; table: string; column: string }
  | { kind: 'sequence'; schema: string; name: string }
  /** `args` as `pg_get_function_identity_arguments` prints them. */
  | { kind: 'function'; schema: string; name: string; args: string }
  | { kind: 'type'; schema: string; name: string }
  | { kind: 'parameter'; name: string }

export interface PrivilegeChange {
  action: 'grant' | 'revoke'
  target: PrivilegeTarget
  privileges: readonly string[] | 'ALL'
  /** null is PUBLIC. */
  grantees: readonly (string | null)[]
  /** Grant: the grantees may grant on. Revoke: take away only that right. */
  grantOption?: boolean
  grantedBy?: string
  cascade?: boolean
}

const grantee = (name: string | null): string => (name === null ? 'PUBLIC' : ident(name))

export function targetSql(t: PrivilegeTarget): string {
  switch (t.kind) {
    case 'database':
      return `DATABASE ${ident(t.name)}`
    case 'schema':
      return `SCHEMA ${ident(t.schema)}`
    case 'table':
      return `TABLE ${quoteQualifiedAlways(t.schema, t.name)}`
    case 'column':
      return `TABLE ${quoteQualifiedAlways(t.schema, t.table)}`
    case 'sequence':
      return `SEQUENCE ${quoteQualifiedAlways(t.schema, t.name)}`
    case 'function':
      return `ROUTINE ${quoteQualifiedAlways(t.schema, t.name)}(${t.args})`
    case 'type':
      return `TYPE ${quoteQualifiedAlways(t.schema, t.name)}`
    case 'parameter':
      return `PARAMETER ${parameterName(t.name)}`
  }
}

function privilegeList(
  kind: AclObjectKind,
  privileges: readonly string[] | 'ALL',
  versionNum: number,
  column: string | null,
): string {
  const suffix = column === null ? '' : ` (${ident(column)})`
  if (privileges === 'ALL') return `ALL PRIVILEGES${suffix}`
  const known = privilegesOf(kind, versionNum)
  if (privileges.length === 0) throw new RangeError('No privilege is named')
  return privileges
    .map((p) => {
      const name = p.toUpperCase() === 'TEMP' ? 'TEMPORARY' : p.toUpperCase()
      if (!known.includes(name)) throw new RangeError(`${name} is not a privilege of a ${kind}`)
      return `${name}${suffix}`
    })
    .join(', ')
}

export function privilegeSql(c: PrivilegeChange, versionNum: number): string[] {
  if (c.grantees.length === 0) throw new RangeError('No grantee is named')
  const list = privilegeList(
    c.target.kind,
    c.privileges,
    versionNum,
    c.target.kind === 'column' ? c.target.column : null,
  )
  const who = c.grantees.map(grantee).join(', ')
  const by = c.grantedBy !== undefined ? ` GRANTED BY ${ident(c.grantedBy)}` : ''
  if (c.action === 'grant') {
    return [
      `GRANT ${list} ON ${targetSql(c.target)} TO ${who}${c.grantOption === true ? ' WITH GRANT OPTION' : ''}${by}`,
    ]
  }
  return [
    `REVOKE ${c.grantOption === true ? 'GRANT OPTION FOR ' : ''}${list} ON ${targetSql(c.target)} FROM ${who}${by}${c.cascade === true ? ' CASCADE' : ''}`,
  ]
}

// ── privileges on many objects ─────────────────────────────────────────────────────────────────

/** The kinds a grant on many objects takes: those a schema holds, and schemas themselves. */
export type ManyTargetKind = 'schema' | 'table' | 'sequence' | 'function' | 'type'
/** A whole kind of a schema, as `ALL … IN SCHEMA` names it: the objects there now, not later ones. */
export type AllInSchemaKind = 'tables' | 'sequences' | 'routines'
const ALL_KIND: Record<AllInSchemaKind, AclObjectKind> = {
  tables: 'table',
  sequences: 'sequence',
  routines: 'function',
}
/** Objects named in one statement at most: a long list is split, the transaction keeps it one change. */
export const MANY_PER_STATEMENT = 200

export interface ManyPrivilegeChange {
  action: 'grant' | 'revoke'
  /** Single objects; of the kinds of `ManyTargetKind`. */
  objects: readonly PrivilegeTarget[]
  /** Every object of a kind in a schema, at the moment the statement runs. */
  allIn?: { schema: string; kinds: readonly AllInSchemaKind[] }
  /** Each must be a privilege of every kind named: the intersection of what the kinds have. */
  privileges: readonly string[] | 'ALL'
  grantees: readonly (string | null)[]
  grantOption?: boolean
  cascade?: boolean
}

const MANY_ORDER: readonly ManyTargetKind[] = ['schema', 'table', 'sequence', 'function', 'type']

/** The privileges valid for every kind given: what a grant on a mixed selection may name. */
export function commonPrivileges(kinds: readonly AclObjectKind[], versionNum: number): string[] {
  if (kinds.length === 0) return []
  const [first, ...rest] = kinds.map((k) => privilegesOf(k, versionNum))
  return (first ?? []).filter((p) => rest.every((list) => list.includes(p)))
}

/** One statement per kind (and per `MANY_PER_STATEMENT` objects), whole kinds of a schema first. */
export function manyPrivilegeSql(c: ManyPrivilegeChange, versionNum: number): string[] {
  if (c.grantees.length === 0) throw new RangeError('No grantee is named')
  const kinds = c.allIn?.kinds ?? []
  if (c.objects.length === 0 && kinds.length === 0) throw new RangeError('No object is named')
  const odd = c.objects.find((o) => !MANY_ORDER.includes(o.kind as ManyTargetKind))
  if (odd !== undefined) throw new RangeError(`A grant on many objects does not take a ${odd.kind}`)
  const who = c.grantees.map(grantee).join(', ')
  const by = (kind: AclObjectKind, on: string): string => {
    const list = privilegeList(kind, c.privileges, versionNum, null)
    if (c.action === 'grant') {
      return `GRANT ${list} ON ${on} TO ${who}${c.grantOption === true ? ' WITH GRANT OPTION' : ''}`
    }
    return `REVOKE ${c.grantOption === true ? 'GRANT OPTION FOR ' : ''}${list} ON ${on} FROM ${who}${c.cascade === true ? ' CASCADE' : ''}`
  }
  const out: string[] = []
  for (const k of kinds) {
    if (c.allIn === undefined) break
    out.push(by(ALL_KIND[k], `ALL ${k.toUpperCase()} IN SCHEMA ${ident(c.allIn.schema)}`))
  }
  for (const kind of MANY_ORDER) {
    const names = c.objects.filter((o) => o.kind === kind).map((o) => targetSql(o).replace(/^\S+ /, ''))
    for (let i = 0; i < names.length; i += MANY_PER_STATEMENT) {
      const head = kind === 'function' ? 'ROUTINE' : kind.toUpperCase()
      out.push(by(kind, `${head} ${names.slice(i, i + MANY_PER_STATEMENT).join(', ')}`))
    }
  }
  return out
}

// ── default privileges ─────────────────────────────────────────────────────────────────────────

export type DefaultAclKind = 'tables' | 'sequences' | 'functions' | 'types' | 'schemas'
const DEFAULT_KIND: Record<DefaultAclKind, AclObjectKind> = {
  tables: 'table',
  sequences: 'sequence',
  functions: 'function',
  types: 'type',
  schemas: 'schema',
}

export interface DefaultPrivilegeChange {
  action: 'grant' | 'revoke'
  /** Objects this role creates from now on; the current role when absent. */
  forRole?: string
  /** Only in this schema; everywhere when absent (never with `schemas`). */
  inSchema?: string
  objects: DefaultAclKind
  privileges: readonly string[] | 'ALL'
  grantees: readonly (string | null)[]
  grantOption?: boolean
  cascade?: boolean
}

export function defaultPrivilegeSql(c: DefaultPrivilegeChange, versionNum: number): string[] {
  if (c.grantees.length === 0) throw new RangeError('No grantee is named')
  if (c.objects === 'schemas' && c.inSchema !== undefined) {
    throw new RangeError('Default privileges of schemas are not set per schema')
  }
  const head = `ALTER DEFAULT PRIVILEGES${c.forRole !== undefined ? ` FOR ROLE ${ident(c.forRole)}` : ''}${
    c.inSchema !== undefined ? ` IN SCHEMA ${ident(c.inSchema)}` : ''
  }`
  const list = privilegeList(DEFAULT_KIND[c.objects], c.privileges, versionNum, null)
  const who = c.grantees.map(grantee).join(', ')
  const on = c.objects.toUpperCase()
  if (c.action === 'grant') {
    return [`${head} GRANT ${list} ON ${on} TO ${who}${c.grantOption === true ? ' WITH GRANT OPTION' : ''}`]
  }
  return [
    `${head} REVOKE ${c.grantOption === true ? 'GRANT OPTION FOR ' : ''}${list} ON ${on} FROM ${who}${c.cascade === true ? ' CASCADE' : ''}`,
  ]
}

// ── what a role owns ───────────────────────────────────────────────────────────────────────────

/** In the current database only: the statement is run in each database the role owns objects in. */
export function reassignOwnedSql(from: readonly string[], to: string): string[] {
  if (from.length === 0) return []
  return [`REASSIGN OWNED BY ${from.map(ident).join(', ')} TO ${ident(to)}`]
}

export function dropOwnedSql(roles: readonly string[], opts: { cascade?: boolean } = {}): string[] {
  if (roles.length === 0) return []
  return [`DROP OWNED BY ${roles.map(ident).join(', ')}${opts.cascade === true ? ' CASCADE' : ''}`]
}
