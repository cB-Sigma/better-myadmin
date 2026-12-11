import { type ObjectRef, refDatabase, refLeaf, refSchema } from '@bettermyadmin/engine-api'

/**
 * The accounts pages speak the role model an engine answers the generic account routes with
 * (`AccountSummary.native`, the change kinds of `AccountsPort.changeKinds`): roles with attributes,
 * memberships with options, privileges per grantee and grantor. A page part is shown only where
 * the engine lists the change kind it needs.
 */
export interface Membership {
  role: string
  member: string
  grantor: string | null
  admin: boolean
  inherit: boolean | null
  set: boolean | null
}
export interface Role {
  name: string
  superuser: boolean
  inherit: boolean
  createRole: boolean
  createDb: boolean
  login: boolean
  replication: boolean
  bypassRls: boolean
  connectionLimit: number
  validUntil: string | null
  comment: string | null
  predefined: boolean
  memberOf: Membership[]
  members: Membership[]
  settings: { database?: string | null; name: string; value: string }[]
}

const bool = (v: unknown): boolean => v === true
const list = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : [])

/** The role behind an account of the generic list; a field the engine did not send has its neutral value. */
export function roleOf(account: {
  name: string
  canLogin: boolean | null
  native: Record<string, unknown>
}): Role {
  const n = account.native
  return {
    name: account.name,
    superuser: bool(n.superuser),
    inherit: n.inherit === undefined ? true : bool(n.inherit),
    createRole: bool(n.createRole),
    createDb: bool(n.createDb),
    login: n.login === undefined ? account.canLogin === true : bool(n.login),
    replication: bool(n.replication),
    bypassRls: bool(n.bypassRls),
    connectionLimit: typeof n.connectionLimit === 'number' ? n.connectionLimit : -1,
    validUntil: typeof n.validUntil === 'string' ? n.validUntil : null,
    comment: typeof n.comment === 'string' ? n.comment : null,
    predefined: bool(n.predefined),
    memberOf: list<Membership>(n.memberOf),
    members: list<Membership>(n.members),
    settings: list<Role['settings'][number]>(n.settings),
  }
}

export const ROLE_FLAGS = [
  'login',
  'superuser',
  'createDb',
  'createRole',
  'inherit',
  'replication',
  'bypassRls',
] as const
export type RoleFlag = (typeof ROLE_FLAGS)[number]

export interface RoleForm extends Record<RoleFlag, boolean> {
  name: string
  /** '' is no limit. */
  connectionLimit: string
  validUntil: string
  /** '' leaves the password as it is. */
  password: string
  comment: string
  memberOf: string[]
}

export function roleFormOf(role: Role | null): RoleForm {
  return {
    name: role?.name ?? '',
    login: role?.login ?? true,
    superuser: role?.superuser ?? false,
    createDb: role?.createDb ?? false,
    createRole: role?.createRole ?? false,
    inherit: role?.inherit ?? true,
    replication: role?.replication ?? false,
    bypassRls: role?.bypassRls ?? false,
    connectionLimit: role === null || role.connectionLimit < 0 ? '' : String(role.connectionLimit),
    validUntil: role?.validUntil ?? '',
    password: '',
    comment: role?.comment ?? '',
    memberOf: [],
  }
}

const limitOf = (text: string): number => (text.trim() === '' ? -1 : Number(text))

/**
 * The change a role form asks for: the whole definition for a new role; for an existing one only
 * what differs from it (null when nothing does).
 */
export function roleChange(before: Role | null, form: RoleForm): Record<string, unknown> | null {
  if (before === null) {
    const role: Record<string, unknown> = { name: form.name }
    for (const f of ROLE_FLAGS) role[f] = form[f]
    if (form.connectionLimit.trim() !== '') role.connectionLimit = limitOf(form.connectionLimit)
    if (form.validUntil.trim() !== '') role.validUntil = form.validUntil.trim()
    if (form.password !== '') role.password = form.password
    if (form.comment !== '') role.comment = form.comment
    if (form.memberOf.length > 0) role.memberOf = form.memberOf
    return { kind: 'create-role', role }
  }
  const change: Record<string, unknown> = {}
  for (const f of ROLE_FLAGS) if (form[f] !== before[f]) change[f] = form[f]
  if (limitOf(form.connectionLimit) !== before.connectionLimit)
    change.connectionLimit = limitOf(form.connectionLimit)
  if (form.validUntil.trim() !== (before.validUntil ?? ''))
    change.validUntil = form.validUntil.trim() === '' ? null : form.validUntil.trim()
  if (form.password !== '') change.password = form.password
  if (form.comment !== (before.comment ?? '')) change.comment = form.comment === '' ? null : form.comment
  if (form.name !== before.name && form.name !== '') change.rename = form.name
  return Object.keys(change).length === 0 ? null : { kind: 'alter-role', name: before.name, change }
}

// ── privileges ─────────────────────────────────────────────────────────────────────────────────

export interface AclEntry {
  /** null is everyone (PUBLIC). */
  grantee: string | null
  grantor: string
  privileges: { privilege: string; grantable: boolean }[]
}

export type PrivilegeTarget = { kind: string } & Record<string, string>

/**
 * What the privileges of a page's object are read of. The address of a record container has one
 * segment for tables, views and the rest; they share one class of privileges.
 */
export function privilegeTarget(ref: ObjectRef): PrivilegeTarget | null {
  const leaf = refLeaf(ref)
  const schema = refSchema(ref)
  if (leaf === null) return null
  if (leaf.kind === 'database') return { kind: 'database', name: leaf.name }
  if (leaf.kind === 'schema') return { kind: 'schema', schema: leaf.name }
  if (schema === null) return null
  if (leaf.kind === 'sequence') return { kind: 'sequence', schema, name: leaf.name }
  return { kind: 'table', schema, name: leaf.name }
}

export interface GranteeRow {
  grantee: string | null
  /** privilege → who granted it and whether it may be granted on */
  held: Map<string, { grantable: boolean; grantors: string[] }>
}

/** The entries of a report as one row per grantee: everyone first, then by name. */
export function granteeRows(entries: readonly AclEntry[]): GranteeRow[] {
  const rows = new Map<string | null, GranteeRow>()
  for (const e of entries) {
    const row = rows.get(e.grantee) ?? { grantee: e.grantee, held: new Map() }
    for (const p of e.privileges) {
      const h = row.held.get(p.privilege) ?? { grantable: false, grantors: [] }
      h.grantable = h.grantable || p.grantable
      if (!h.grantors.includes(e.grantor)) h.grantors.push(e.grantor)
      row.held.set(p.privilege, h)
    }
    rows.set(e.grantee, row)
  }
  return [...rows.values()].sort((a, b) =>
    a.grantee === null ? -1 : b.grantee === null ? 1 : a.grantee.localeCompare(b.grantee),
  )
}

/**
 * The grants and revokes that take a grantee from what it holds to what the form says. A privilege
 * newly ticked is granted (with the grant option when asked for); one unticked is revoked; one kept
 * whose grant option changed is granted again with it, or has only the option revoked.
 */
export function privilegeChanges(
  target: PrivilegeTarget,
  grantee: string | null,
  held: GranteeRow['held'],
  want: ReadonlyMap<string, { grantable: boolean }>,
): Record<string, unknown>[] {
  const grant: string[] = []
  const grantWith: string[] = []
  const revoke: string[] = []
  const revokeOption: string[] = []
  for (const [p, w] of want) {
    const h = held.get(p)
    if (h === undefined) (w.grantable ? grantWith : grant).push(p)
    else if (w.grantable && !h.grantable) grantWith.push(p)
    else if (!w.grantable && h.grantable) revokeOption.push(p)
  }
  for (const p of held.keys()) if (!want.has(p)) revoke.push(p)
  const base = { kind: 'privilege', target, grantees: [grantee] }
  return [
    ...(revoke.length > 0 ? [{ ...base, action: 'revoke', privileges: revoke }] : []),
    ...(revokeOption.length > 0
      ? [{ ...base, action: 'revoke', privileges: revokeOption, grantOption: true }]
      : []),
    ...(grant.length > 0 ? [{ ...base, action: 'grant', privileges: grant }] : []),
    ...(grantWith.length > 0 ? [{ ...base, action: 'grant', privileges: grantWith, grantOption: true }] : []),
  ]
}

/** The database a ref is in, as a ref: where privileges of its objects are read and changed. */
export function databaseRefOf(ref: ObjectRef): ObjectRef {
  const db = refDatabase(ref)
  return { server: ref.server, path: db === null ? [] : [{ kind: 'database', name: db }] }
}

/**
 * The classes of object default privileges exist for, with the privileges each has. The generic
 * routes read and change default privileges but do not describe them, so the words are here.
 */
export const DEFAULT_PRIVILEGE_CLASSES: Record<string, readonly string[]> = {
  tables: ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'],
  sequences: ['USAGE', 'SELECT', 'UPDATE'],
  functions: ['EXECUTE'],
  types: ['USAGE'],
  schemas: ['USAGE', 'CREATE'],
}
