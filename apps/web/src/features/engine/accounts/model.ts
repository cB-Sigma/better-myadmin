import { type ObjectRef, refDatabase } from '@bettermyadmin/engine-api'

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
  /** Made and changed where its identity lives (a Windows or Entra login), or shipped with the server. */
  readOnly: boolean
  /** How it signs in, where the engine says (SQL Server: sql, windows, entra, role, ...). */
  authentication: string | null
  /** SQL Server: the login follows the password policy, and its password expires. */
  checkPolicy: boolean
  checkExpiration: boolean
  defaultDatabase: string | null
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
    readOnly: bool(n.readOnly) || bool(n.predefined),
    authentication: typeof n.authentication === 'string' ? n.authentication : null,
    checkPolicy: bool(n.checkPolicy),
    checkExpiration: bool(n.checkExpiration),
    defaultDatabase: typeof n.defaultDatabase === 'string' ? n.defaultDatabase : null,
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

/** Flags of an engine whose logins follow a password policy (revision 6: `AccountsPort.attributes`). */
export const POLICY_FLAGS = ['checkPolicy', 'checkExpiration'] as const
export type PolicyFlag = (typeof POLICY_FLAGS)[number]
/** What only an engine that names it has: an engine without `attributes` has the role model of PostgreSQL. */
const NAMED_ONLY = new Set<string>([...POLICY_FLAGS, 'defaultDatabase'])

/** Whether the engine's role model has an attribute; without a list, the pages' original role model. */
export const hasAttribute = (attributes: readonly string[] | undefined, a: string): boolean =>
  attributes === undefined ? !NAMED_ONLY.has(a) : attributes.includes(a)

export interface RoleForm extends Record<RoleFlag | PolicyFlag, boolean> {
  name: string
  /** '' is no limit. */
  connectionLimit: string
  validUntil: string
  /** '' leaves the password as it is. */
  password: string
  comment: string
  memberOf: string[]
  /** '' is the server's default. */
  defaultDatabase: string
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
    // a new login follows the policy, as CREATE LOGIN does
    checkPolicy: role?.checkPolicy ?? true,
    checkExpiration: role?.checkExpiration ?? false,
    defaultDatabase: role?.defaultDatabase ?? '',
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
export function roleChange(
  before: Role | null,
  form: RoleForm,
  /** The engine's attributes (`AccountsPort.attributes`): nothing outside them is sent. */
  attributes?: readonly string[],
): Record<string, unknown> | null {
  const has = (a: string) => hasAttribute(attributes, a)
  const flags = [...ROLE_FLAGS, ...POLICY_FLAGS].filter(has)
  if (before === null) {
    const role: Record<string, unknown> = { name: form.name }
    for (const f of flags) role[f] = form[f]
    if (has('connectionLimit') && form.connectionLimit.trim() !== '')
      role.connectionLimit = limitOf(form.connectionLimit)
    if (has('validUntil') && form.validUntil.trim() !== '') role.validUntil = form.validUntil.trim()
    if (form.password !== '') role.password = form.password
    if (has('comment') && form.comment !== '') role.comment = form.comment
    if (has('memberOf') && form.memberOf.length > 0) role.memberOf = form.memberOf
    if (has('defaultDatabase') && form.defaultDatabase.trim() !== '')
      role.defaultDatabase = form.defaultDatabase.trim()
    return { kind: 'create-role', role }
  }
  const change: Record<string, unknown> = {}
  for (const f of flags) if (form[f] !== before[f]) change[f] = form[f]
  if (has('connectionLimit') && limitOf(form.connectionLimit) !== before.connectionLimit)
    change.connectionLimit = limitOf(form.connectionLimit)
  if (has('validUntil') && form.validUntil.trim() !== (before.validUntil ?? ''))
    change.validUntil = form.validUntil.trim() === '' ? null : form.validUntil.trim()
  if (form.password !== '') change.password = form.password
  if (has('comment') && form.comment !== (before.comment ?? ''))
    change.comment = form.comment === '' ? null : form.comment
  if (
    has('defaultDatabase') &&
    form.defaultDatabase.trim() !== (before.defaultDatabase ?? '') &&
    form.defaultDatabase.trim() !== ''
  )
    change.defaultDatabase = form.defaultDatabase.trim()
  if (form.name !== before.name && form.name !== '') change.rename = form.name
  return Object.keys(change).length === 0 ? null : { kind: 'alter-role', name: before.name, change }
}

// ── privileges ─────────────────────────────────────────────────────────────────────────────────

export interface AclEntry {
  /** null is everyone (PUBLIC). */
  grantee: string | null
  grantor: string
  /** `denied`: a DENY (SQL Server), which wins over any grant of the same privilege. */
  privileges: { privilege: string; grantable: boolean; denied?: boolean }[]
}

/** What privileges are read and changed of, in the engine's own shape: the server makes it of the page's object. */
export type PrivilegeTarget = { kind: string } & Record<string, unknown>

export interface GranteeRow {
  grantee: string | null
  /** privilege → who granted it and whether it may be granted on */
  held: Map<string, { grantable: boolean; grantors: string[] }>
  /** Privileges denied to the grantee: not held, whatever else grants them. */
  denied: Set<string>
}

/** The entries of a report as one row per grantee: everyone first, then by name. */
export function granteeRows(entries: readonly AclEntry[]): GranteeRow[] {
  const rows = new Map<string | null, GranteeRow>()
  for (const e of entries) {
    const row = rows.get(e.grantee) ?? { grantee: e.grantee, held: new Map(), denied: new Set<string>() }
    for (const p of e.privileges) {
      if (p.denied === true) {
        row.denied.add(p.privilege)
        continue
      }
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
  want: ReadonlyMap<string, { grantable: boolean; denied?: boolean }>,
  /** What is denied now (an engine with DENY): a GRANT or a REVOKE of it replaces the denial. */
  denied: ReadonlySet<string> = new Set(),
): Record<string, unknown>[] {
  const grant: string[] = []
  const grantWith: string[] = []
  const revoke: string[] = []
  const revokeOption: string[] = []
  const deny: string[] = []
  for (const [p, w] of want) {
    const h = held.get(p)
    if (w.denied === true) {
      if (!denied.has(p)) deny.push(p)
    } else if (h === undefined) (w.grantable ? grantWith : grant).push(p)
    else if (w.grantable && !h.grantable) grantWith.push(p)
    else if (!w.grantable && h.grantable) revokeOption.push(p)
  }
  for (const p of held.keys()) if (!want.has(p)) revoke.push(p)
  for (const p of denied) if (!want.has(p)) revoke.push(p)
  const base = { kind: 'privilege', target, grantees: [grantee] }
  return [
    ...(revoke.length > 0 ? [{ ...base, action: 'revoke', privileges: revoke }] : []),
    ...(deny.length > 0 ? [{ ...base, action: 'deny', privileges: deny }] : []),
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

/** A class of future object default privileges are set for, as the server describes it. */
export interface DefaultPrivilegeClass {
  key: string
  label: string
  targetKind: string
  privileges: string[]
  /** The class can be limited to one schema; false for one that is of the database. */
  perNamespace: boolean
}

/**
 * What the account of the connection may not change although the engine has a form for it: the
 * kinds the server left out of `changeKinds`, among those a page offers.
 */
export function withheldKinds(
  accounts: { changeKinds: readonly string[]; allChangeKinds?: readonly string[] } | undefined,
  offered: readonly string[],
): string[] {
  if (accounts === undefined) return []
  const may = new Set(accounts.changeKinds)
  const all = new Set(accounts.allChangeKinds ?? [])
  return offered.filter((k) => all.has(k) && !may.has(k))
}

/** A kind of object of a grant on many objects, as the engine describes it. */
export interface GrantableKind {
  kind: string
  label: string
  privileges: string[]
  /** What names every object of the kind in the schema at once; null when nothing does. */
  wholeKind: string | null
}
export interface GrantableObject {
  target: { kind: string } & Record<string, unknown>
  name: string
  type: string
}

/** The privileges every kind of the selection has: only those can be granted on all of it at once. */
export function sharedPrivileges(kinds: readonly GrantableKind[], chosen: ReadonlySet<string>): string[] {
  const of = kinds.filter((k) => chosen.has(k.kind))
  if (of.length === 0) return []
  return (of[0]?.privileges ?? []).filter((p) => of.every((k) => k.privileges.includes(p)))
}

/**
 * The change of a grant on many objects. A kind whose every object is selected, where the engine
 * can name the whole kind at once, is sent as that (it also covers objects listed past a limit);
 * the other objects one by one.
 */
export function manyChange(
  action: 'grant' | 'revoke',
  schema: string,
  kinds: readonly GrantableKind[],
  objects: readonly GrantableObject[],
  selected: ReadonlySet<number>,
  privileges: string[] | 'ALL',
  grantees: (string | null)[],
  grantOption: boolean,
  complete: boolean,
): Record<string, unknown> {
  const whole = new Map<string, string>()
  if (complete) {
    for (const k of kinds) {
      if (k.wholeKind === null) continue
      const all = objects.map((o, i) => [o, i] as const).filter(([o]) => o.target.kind === k.kind)
      if (all.length > 0 && all.every(([, i]) => selected.has(i))) whole.set(k.kind, k.wholeKind)
    }
  }
  const named = objects.filter((o, i) => selected.has(i) && !whole.has(o.target.kind)).map((o) => o.target)
  return {
    kind: 'privilege-many',
    action,
    objects: named,
    ...(whole.size > 0 ? { allIn: { schema, kinds: [...whole.values()] } } : {}),
    privileges,
    grantees,
    ...(action === 'grant' ? { grantOption } : {}),
  }
}
