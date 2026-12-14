/**
 * Roles, memberships and privileges (`engine.feature('accounts')`). Reading works for any role:
 * `pg_roles` and the catalogues' ACL columns are public. A change is a value: `preview` returns its
 * statements (passwords hidden) and `apply` runs the same statements; what the connected role may
 * not do, the server refuses, and the refusal comes back as a `permission` error.
 */
import { createHash } from 'node:crypto'
import type { AccountSummary, AccountsPort, Session } from '@bettermyadmin/engine-api/server'
import { PG_SQL } from '../../descriptor/index.ts'
import { PgEngineError } from '../errors.ts'
import { passwordVerifier } from '../password.ts'
import { pg } from '../session.ts'
import { atLeast, major } from '../version.ts'
import { type AclEntry, type AclObjectKind, parseAcl, privilegesOf } from './acl.ts'
import { ACCOUNT_CHANGE_KINDS, MANY_OBJECTS, readAccountChange, readPrivilegeTarget } from './check.ts'
import {
  type DefaultAclKind,
  type DefaultPrivilegeChange,
  type ManyPrivilegeChange,
  type MembershipChange,
  type PrivilegeChange,
  type PrivilegeTarget,
  type RoleAlteration,
  type RoleDefinition,
  type ScopedSetting,
  alterRoleSql,
  createRoleSql,
  defaultPrivilegeSql,
  dropOwnedSql,
  dropRoleSql,
  manyPrivilegeSql,
  membershipSql,
  privilegeSql,
  reassignOwnedSql,
  scopedSettingSql,
} from './role-sql.ts'
import { type AdminTable, adminTable, isTrue, parseTextArray, run, runAll } from './run.ts'

export interface PgMembership {
  /** The group. */
  role: string
  member: string
  grantor: string | null
  admin: boolean
  /** Null before PostgreSQL 16, where the member's own INHERIT attribute decides. */
  inherit: boolean | null
  /** Null before PostgreSQL 16, where SET ROLE is always allowed. */
  set: boolean | null
}

export interface PgRoleSetting {
  /** Null: in every database. */
  database: string | null
  name: string
  value: string
}

export interface PgRole {
  oid: string
  name: string
  superuser: boolean
  inherit: boolean
  createRole: boolean
  createDb: boolean
  login: boolean
  replication: boolean
  bypassRls: boolean
  connectionLimit: number
  /** As the server prints it; null when the password never expires. */
  validUntil: string | null
  comment: string | null
  /** One of the server's own roles (`pg_…`): not altered or dropped. */
  predefined: boolean
  /** The groups it is a member of. */
  memberOf: PgMembership[]
  /** Its members. */
  members: PgMembership[]
  settings: PgRoleSetting[]
}

export interface ObjectPrivileges {
  owner: string | null
  /** False when the object has no ACL of its own and `entries` are the built-in defaults. */
  explicit: boolean
  entries: AclEntry[]
  /** The privileges this kind of object has on this server. */
  available: string[]
}

export interface DefaultPrivileges {
  /** Objects this role creates. */
  role: string
  /** In this schema; null is everywhere. */
  schema: string | null
  objects: DefaultAclKind
  entries: AclEntry[]
}

/** A password in the changes below is the clear text; it is replaced by a verifier before it is sent. */
export type AccountChange =
  | { kind: 'create-role'; role: RoleDefinition }
  | { kind: 'alter-role'; name: string; change: RoleAlteration }
  | { kind: 'drop-roles'; names: readonly string[]; ifExists?: boolean }
  | ({ kind: 'membership' } & MembershipChange)
  | ({ kind: 'setting' } & ScopedSetting)
  | ({ kind: 'privilege' } & PrivilegeChange)
  | ({ kind: 'privilege-many' } & ManyPrivilegeChange)
  | ({ kind: 'default-privilege' } & DefaultPrivilegeChange)
  | { kind: 'reassign-owned'; from: readonly string[]; to: string }
  | { kind: 'drop-owned'; roles: readonly string[]; cascade?: boolean }

/**
 * The objects of one schema a grant on many objects can name: the schema itself, its relations,
 * sequences, routines (with the argument list the server prints, which names one of them) and
 * types (not the row type of a table, not an array type). $2 is one more than are returned.
 */
const GRANTABLE = `
  SELECT * FROM (
    SELECT 'schema', n.nspname, NULL, 'schema', 0
      FROM pg_catalog.pg_namespace n WHERE n.nspname = $1
    UNION ALL
    SELECT CASE WHEN c.relkind = 'S' THEN 'sequence' ELSE 'table' END, c.relname, NULL,
           CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned table' WHEN 'v' THEN 'view'
                          WHEN 'm' THEN 'materialized view' WHEN 'f' THEN 'foreign table' ELSE 'sequence' END,
           CASE WHEN c.relkind = 'S' THEN 2 ELSE 1 END
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    UNION ALL
    SELECT 'function', p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid),
           CASE p.prokind WHEN 'p' THEN 'procedure' WHEN 'a' THEN 'aggregate' WHEN 'w' THEN 'window function'
                          ELSE 'function' END,
           3
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = $1
    UNION ALL
    SELECT 'type', t.typname, NULL,
           CASE t.typtype WHEN 'd' THEN 'domain' WHEN 'e' THEN 'enum' WHEN 'r' THEN 'range'
                          WHEN 'c' THEN 'composite type' ELSE 'type' END,
           4
      FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
      LEFT JOIN pg_catalog.pg_class r ON r.oid = t.typrelid
     WHERE n.nspname = $1 AND t.typtype IN ('b', 'c', 'd', 'e', 'r')
       AND (t.typrelid = 0 OR r.relkind = 'c')
       AND NOT (t.typcategory = 'A' AND t.typelem <> 0)
  ) o (kind, name, args, type, rank)
  ORDER BY rank, name COLLATE "C", args COLLATE "C"
  LIMIT $2`

export interface PgAccountsPort
  extends Required<Omit<AccountsPort, 'privileges' | 'defaultPrivileges' | 'attributes' | 'grantees'>> {
  roles(s: Session): Promise<PgRole[]>
  role(s: Session, name: string): Promise<PgRole | null>
  /** The statements of a change, passwords hidden. */
  preview(s: Session, change: AccountChange): Promise<string[]>
  /** Runs a change in one transaction and returns what `preview` returns. */
  apply(s: Session, change: AccountChange): Promise<string[]>
  /** The connected role's own password. */
  changeOwnPassword(s: Session, password: string): Promise<void>
  privileges(s: Session, target: PrivilegeTarget): Promise<ObjectPrivileges>
  /** Every explicit grant to a role (or to PUBLIC, with null) in the connection's database. */
  grantsTo(s: Session, role: string | null): Promise<AdminTable>
  defaultPrivileges(s: Session): Promise<DefaultPrivileges[]>
}

const ROLES = `
SELECT r.oid, r.rolname, r.rolsuper, r.rolinherit, r.rolcreaterole, r.rolcreatedb, r.rolcanlogin,
       r.rolreplication, r.rolbypassrls, r.rolconnlimit, r.rolvaliduntil,
       pg_catalog.shobj_description(r.oid, 'pg_authid'),
       r.rolname OPERATOR(pg_catalog.~) '^pg_'
  FROM pg_catalog.pg_roles r`

const membershipsSql = (v16: boolean) => `
SELECT g.rolname, m.rolname, gr.rolname, am.admin_option,
       ${v16 ? 'am.inherit_option, am.set_option' : 'NULL::pg_catalog.bool, NULL::pg_catalog.bool'}
  FROM pg_catalog.pg_auth_members am
  JOIN pg_catalog.pg_roles g ON g.oid = am.roleid
  JOIN pg_catalog.pg_roles m ON m.oid = am.member
  LEFT JOIN pg_catalog.pg_roles gr ON gr.oid = am.grantor
 ORDER BY g.rolname, m.rolname, gr.rolname`

const ROLE_SETTINGS = `
SELECT r.rolname, d.datname, s.setconfig
  FROM pg_catalog.pg_db_role_setting s
  JOIN pg_catalog.pg_roles r ON r.oid = s.setrole
  LEFT JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase
 ORDER BY r.rolname, d.datname NULLS FIRST`

const bool3 = (v: string | null | undefined): boolean | null => (v == null ? null : v === 't')

async function loadRoles(session: Session, only: string | null): Promise<PgRole[]> {
  const s = pg(session)
  const rows = (
    await run(
      s,
      `${ROLES}${only !== null ? ' WHERE r.rolname = $1::pg_catalog.name' : ''} ORDER BY r.rolname`,
      only !== null ? [only] : [],
      'roles',
    )
  ).rows
  const roles = new Map<string, PgRole>()
  for (const r of rows) {
    roles.set(r[1] as string, {
      oid: r[0] as string,
      name: r[1] as string,
      superuser: isTrue(r[2]),
      inherit: isTrue(r[3]),
      createRole: isTrue(r[4]),
      createDb: isTrue(r[5]),
      login: isTrue(r[6]),
      replication: isTrue(r[7]),
      bypassRls: isTrue(r[8]),
      connectionLimit: Number(r[9]),
      validUntil: r[10] ?? null,
      comment: r[11] ?? null,
      predefined: isTrue(r[12]),
      memberOf: [],
      members: [],
      settings: [],
    })
  }
  if (roles.size === 0) return []
  for (const r of (await run(s, membershipsSql(atLeast(s.identity, major(16))), [], 'role memberships'))
    .rows) {
    const m: PgMembership = {
      role: r[0] as string,
      member: r[1] as string,
      grantor: r[2] ?? null,
      admin: isTrue(r[3]),
      inherit: bool3(r[4]),
      set: bool3(r[5]),
    }
    roles.get(m.member)?.memberOf.push(m)
    roles.get(m.role)?.members.push(m)
  }
  for (const r of (await run(s, ROLE_SETTINGS, [], 'role settings')).rows) {
    const role = roles.get(r[0] as string)
    if (role === undefined) continue
    for (const item of parseTextArray(r[2] ?? null)) {
      if (item === null) continue
      const eq = item.indexOf('=')
      role.settings.push({
        database: r[1] ?? null,
        name: eq === -1 ? item : item.slice(0, eq),
        value: eq === -1 ? '' : item.slice(eq + 1),
      })
    }
  }
  return [...roles.values()]
}

// ── passwords ──────────────────────────────────────────────────────────────────────────────────

/** What is written after PASSWORD: a verifier, never the clear text (../password.ts). */
export function passwordOperand(password: string, role: string, encryption: string): string {
  try {
    return passwordVerifier(password, role, encryption)
  } catch (e) {
    throw new PgEngineError('other', (e as Error).message)
  }
}

async function encryptionOf(s: Session): Promise<string> {
  return (
    (await run(s, "SELECT pg_catalog.current_setting('password_encryption')", [], 'accounts')).rows[0]?.[0] ??
    ''
  )
}

// ── privileges ─────────────────────────────────────────────────────────────────────────────────

const ACL = (col: string) => `ARRAY(SELECT a::pg_catalog.text FROM pg_catalog.unnest(${col}) a)`
const ROLE_OF = (col: string) => `pg_catalog.pg_get_userbyid(${col})`

interface AclQuery {
  text: string
  params: string[]
  what: string
}

function aclQuery(t: PrivilegeTarget): AclQuery {
  const acl = (col: string, type: string, owner: string) =>
    `${ROLE_OF(owner)}, ${col} IS NOT NULL, ${ACL(`coalesce(${col}, pg_catalog.acldefault('${type}', ${owner}))`)}`
  switch (t.kind) {
    case 'database':
      return {
        text: `SELECT ${acl('d.datacl', 'd', 'd.datdba')} FROM pg_catalog.pg_database d WHERE d.datname = $1::pg_catalog.name`,
        params: [t.name],
        what: `database "${t.name}"`,
      }
    case 'schema':
      return {
        text: `SELECT ${acl('n.nspacl', 'n', 'n.nspowner')} FROM pg_catalog.pg_namespace n WHERE n.nspname = $1::pg_catalog.name`,
        params: [t.schema],
        what: `schema "${t.schema}"`,
      }
    case 'table':
    case 'sequence':
      return {
        text: `SELECT ${acl('c.relacl', t.kind === 'sequence' ? 's' : 'r', 'c.relowner')}
                 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = $1::pg_catalog.name AND c.relname = $2::pg_catalog.name
                  AND c.relkind ${t.kind === 'sequence' ? "= 'S'" : "IN ('r', 'v', 'm', 'f', 'p')"}`,
        params: [t.schema, t.name],
        what: `${t.kind} "${t.schema}"."${t.name}"`,
      }
    case 'column':
      return {
        text: `SELECT ${ROLE_OF('c.relowner')}, a.attacl IS NOT NULL, ${ACL('a.attacl')}
                 FROM pg_catalog.pg_attribute a
                 JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = $1::pg_catalog.name AND c.relname = $2::pg_catalog.name
                  AND a.attname = $3::pg_catalog.name AND a.attnum > 0 AND NOT a.attisdropped`,
        params: [t.schema, t.table, t.column],
        what: `column "${t.column}" of "${t.schema}"."${t.table}"`,
      }
    case 'function':
      return {
        text: `SELECT ${acl('p.proacl', 'f', 'p.proowner')}
                 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = $1::pg_catalog.name AND p.proname = $2::pg_catalog.name
                  AND pg_catalog.pg_get_function_identity_arguments(p.oid) = $3`,
        params: [t.schema, t.name, t.args],
        what: `routine "${t.schema}"."${t.name}"(${t.args})`,
      }
    case 'type':
      return {
        text: `SELECT ${acl('y.typacl', 'T', 'y.typowner')}
                 FROM pg_catalog.pg_type y JOIN pg_catalog.pg_namespace n ON n.oid = y.typnamespace
                WHERE n.nspname = $1::pg_catalog.name AND y.typname = $2::pg_catalog.name`,
        params: [t.schema, t.name],
        what: `type "${t.schema}"."${t.name}"`,
      }
    case 'parameter':
      return {
        text: `SELECT NULL::pg_catalog.text, true, ${ACL('p.paracl')}
                 FROM pg_catalog.pg_parameter_acl p WHERE p.parname = pg_catalog.lower($1)`,
        params: [t.name],
        what: `parameter "${t.name}"`,
      }
  }
}

const DEFACL_KIND: Record<string, DefaultAclKind> = {
  r: 'tables',
  S: 'sequences',
  f: 'functions',
  T: 'types',
  n: 'schemas',
}

/** Explicit grants to one role across the kinds of object a database holds. */
const GRANTS_TO = `
WITH g(kind, schema, name, col, acl) AS (
  SELECT 'database', NULL::pg_catalog.name, d.datname, NULL::pg_catalog.name, d.datacl
    FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()
  UNION ALL
  SELECT 'schema', n.nspname, NULL, NULL, n.nspacl FROM pg_catalog.pg_namespace n
  UNION ALL
  SELECT CASE c.relkind WHEN 'S' THEN 'sequence' ELSE 'table' END, n.nspname, c.relname, NULL, c.relacl
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind IN ('r', 'v', 'm', 'f', 'p', 'S')
  UNION ALL
  SELECT 'column', n.nspname, c.relname, a.attname, a.attacl
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE a.attacl IS NOT NULL AND NOT a.attisdropped
  UNION ALL
  SELECT 'function', n.nspname,
         p.proname || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ')', NULL, p.proacl
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  UNION ALL
  SELECT 'type', n.nspname, y.typname, NULL, y.typacl
    FROM pg_catalog.pg_type y JOIN pg_catalog.pg_namespace n ON n.oid = y.typnamespace
)
SELECT g.kind, g.schema, g.name, g.col AS "column", x.privilege_type AS privilege,
       x.is_grantable AS grantable, pg_catalog.pg_get_userbyid(x.grantor) AS grantor
  FROM g, LATERAL pg_catalog.aclexplode(g.acl) x
 WHERE g.acl IS NOT NULL
   AND x.grantee = coalesce((SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = $1::pg_catalog.name), 0)
   AND ($1 IS NOT NULL OR x.grantee = 0)
   AND ($1 IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = $1::pg_catalog.name))
 ORDER BY 1, 2 NULLS FIRST, 3, 4 NULLS FIRST, 5`

/** What the person should know before a grant on many objects runs. */
function manyWarnings(c: ManyPrivilegeChange): string[] {
  const out: string[] = []
  if (c.allIn !== undefined && c.allIn.kinds.length > 0) {
    out.push(
      'ALL … IN SCHEMA covers the objects there when the statement runs; objects made later are not covered (default privileges do that).',
    )
  }
  if (c.action === 'revoke' && c.grantees.some((g) => g !== null)) {
    out.push(
      'A revoke takes away only what was granted directly; a role keeps what it has through PUBLIC, a group or ownership.',
    )
  }
  return out
}

export function createAccountsPort(): PgAccountsPort {
  /** The statements of a change; `redact` hides password operands. */
  async function statements(session: Session, change: AccountChange, redact: boolean): Promise<string[]> {
    const s = pg(session)
    const v = s.identity.versionInt
    switch (change.kind) {
      case 'create-role': {
        const role = { ...change.role }
        if (typeof role.password === 'string' && !redact) {
          role.password = passwordOperand(role.password, role.name, await encryptionOf(s))
        }
        return createRoleSql(role, { redact })
      }
      case 'alter-role': {
        const c = { ...change.change }
        if (typeof c.password === 'string' && !redact) {
          c.password = passwordOperand(c.password, change.name, await encryptionOf(s))
        }
        return alterRoleSql(change.name, c, { redact })
      }
      case 'drop-roles':
        return dropRoleSql(change.names, change.ifExists === true ? { ifExists: true } : {})
      case 'membership':
        return membershipSql(change, v)
      case 'setting':
        return scopedSettingSql(change)
      case 'privilege': {
        const t = change.target
        if (t.kind === 'parameter' && !atLeast(v, major(15))) {
          throw new PgEngineError('other', 'Privileges on configuration parameters need PostgreSQL 15')
        }
        if (t.kind === 'function') {
          // the argument list is written into the statement as it is: it must be one the server printed
          const q = aclQuery(t)
          if ((await run(s, q.text, q.params, 'privileges')).rows.length === 0) {
            throw new PgEngineError('not-found', `There is no ${q.what}`, { sqlState: '42883' })
          }
        }
        return privilegeSql(change, v)
      }
      case 'privilege-many': {
        // the argument lists are written into the statement as they are: each must be one the
        // server printed
        for (const t of change.objects) {
          if (t.kind !== 'function') continue
          const q = aclQuery(t)
          if ((await run(s, q.text, q.params, 'privileges')).rows.length === 0) {
            throw new PgEngineError('not-found', `There is no ${q.what}`, { sqlState: '42883' })
          }
        }
        return manyPrivilegeSql(change, v)
      }
      case 'default-privilege':
        return defaultPrivilegeSql(change, v)
      case 'reassign-owned':
        return reassignOwnedSql(change.from, change.to)
      case 'drop-owned':
        return dropOwnedSql(change.roles, change.cascade === true ? { cascade: true } : {})
    }
  }

  const guarded = async (session: Session, change: AccountChange, redact: boolean): Promise<string[]> => {
    try {
      return await statements(session, change, redact)
    } catch (e) {
      // a builder refuses a value it cannot write
      if (e instanceof RangeError) throw new PgEngineError('other', e.message)
      throw e
    }
  }

  return {
    async list(s) {
      return (await loadRoles(s, null)).map(
        (r): AccountSummary => ({
          name: r.name,
          canLogin: r.login,
          native: r as unknown as Record<string, unknown>,
        }),
      )
    },
    roles: (s) => loadRoles(s, null),
    role: async (s, name) => (await loadRoles(s, name))[0] ?? null,

    preview: (s, change) => guarded(s, change, true),

    async apply(s, change) {
      const shown = await guarded(s, change, true)
      await runAll(s, await guarded(s, change, false), 'accounts', shown)
      return shown
    },

    changeKinds: ACCOUNT_CHANGE_KINDS,
    async changeKindsFor(session) {
      const s = pg(session)
      // CREATEROLE (or a superuser) makes, alters and drops roles; the option to admit members is
      // per role from 16 on, and before it a role may admit members of itself
      const row = (
        await run(
          s,
          `SELECT r.rolsuper OR r.rolcreaterole,
                  EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m
                           WHERE m.member = r.oid AND m.admin_option)
             FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER`,
          [],
          'accounts',
        )
      ).rows[0]
      const manages = isTrue(row?.[0] ?? null)
      const admits = manages || isTrue(row?.[1] ?? null)
      return ACCOUNT_CHANGE_KINDS.filter((kind) => {
        if (kind === 'create-role' || kind === 'drop-roles') return manages
        if (kind === 'membership') return admits
        // its own password and settings, grants on what it owns, what it owns itself
        return true
      })
    },
    targetOf(ref) {
      const names = ref.path.map((p) => p.name)
      const last = ref.path[ref.path.length - 1]
      if (last === undefined) return null
      if (ref.path.length === 1)
        return last.kind === 'database' ? { kind: 'database', name: last.name } : null
      const schema = names[1] as string
      if (ref.path.length === 2) return last.kind === 'schema' ? { kind: 'schema', schema } : null
      if (ref.path.length === 4)
        return last.kind === 'column'
          ? { kind: 'column', schema, table: names[2] as string, column: last.name }
          : null
      if (ref.path.length !== 3) return null
      switch (last.kind) {
        case 'table':
        case 'view':
        case 'matview':
        case 'materialized-view':
        case 'foreign-table':
        case 'partitioned-table':
          return { kind: 'table', schema, name: last.name }
        case 'sequence':
          return { kind: 'sequence', schema, name: last.name }
        case 'type':
        case 'domain':
          return { kind: 'type', schema, name: last.name }
        case 'function':
        case 'procedure':
        case 'aggregate': {
          // a routine is named with its identity arguments: name(args)
          const open = last.name.indexOf('(')
          if (open <= 0 || !last.name.endsWith(')')) return null
          return {
            kind: 'function',
            schema,
            name: last.name.slice(0, open),
            args: last.name.slice(open + 1, -1),
          }
        }
        default:
          return null
      }
    },
    defaultPrivilegeClasses(session) {
      const version = pg(session).identity.versionInt
      const LABELS: Record<DefaultAclKind, string> = {
        tables: 'Tables',
        sequences: 'Sequences',
        functions: 'Functions',
        types: 'Types',
        schemas: 'Schemas',
      }
      const TARGET: Record<DefaultAclKind, AclObjectKind> = {
        tables: 'table',
        sequences: 'sequence',
        functions: 'function',
        types: 'type',
        schemas: 'schema',
      }
      return (Object.keys(LABELS) as DefaultAclKind[]).map((key) => ({
        key,
        label: LABELS[key],
        targetKind: TARGET[key],
        privileges: privilegesOf(TARGET[key], version),
        // the default privileges of schemas are of the database: no schema holds another
        perNamespace: key !== 'schemas',
      }))
    },
    async get(s, name) {
      const r = (await loadRoles(s, name))[0]
      return r === undefined
        ? null
        : { name: r.name, canLogin: r.login, native: r as unknown as Record<string, unknown> }
    },
    async previewChange(s, change) {
      const read = readAccountChange(change)
      const texts = await guarded(s, read, true)
      if (read.kind !== 'privilege-many') return texts.map((text) => ({ language: PG_SQL, text }))
      // a grant changes what roles may do, not what is stored: it takes a short lock on each object
      const note = 'Changes the access control list of each object named; no data is read or written.'
      return texts.map((text, i) => ({
        language: PG_SQL,
        text,
        step: { classes: ['metadata'], note, warnings: i === 0 ? manyWarnings(read) : [], statement: text },
      }))
    },
    async applyChange(s, change) {
      const read = readAccountChange(change)
      const shown = await guarded(s, read, true)
      await runAll(s, await guarded(s, read, false), 'accounts', shown)
      return shown.map((text) => ({ language: PG_SQL, text }))
    },

    async changeOwnPassword(session, password) {
      const s = pg(session)
      const me = (await run(s, 'SELECT CURRENT_USER', [], 'accounts')).rows[0]?.[0] ?? ''
      const [text] = alterRoleSql(me, { password: passwordOperand(password, me, await encryptionOf(s)) })
      const [shown] = alterRoleSql(me, { password }, { redact: true })
      await run(s, text as string, [], 'accounts', shown)
    },

    async privileges(session, given) {
      const s = pg(session)
      const target = readPrivilegeTarget(given)
      if (target.kind === 'parameter' && !atLeast(s.identity, major(15))) {
        return { owner: null, explicit: false, entries: [], available: [] }
      }
      const q = aclQuery(target)
      const row = (await run(s, q.text, q.params, 'privileges')).rows[0]
      const available = privilegesOf(target.kind as AclObjectKind, s.identity.versionInt)
      if (row === undefined) {
        // a parameter nobody was granted anything on has no row
        if (target.kind === 'parameter') return { owner: null, explicit: false, entries: [], available }
        throw new PgEngineError('not-found', `There is no ${q.what}`, { sqlState: '42704' })
      }
      return {
        owner: row[0] ?? null,
        explicit: isTrue(row[1]),
        entries: parseAcl(parseTextArray(row[2] ?? null)),
        available,
      }
    },

    grantsTo: (s, role) => adminTable(s, GRANTS_TO, [role], 'grants'),

    async grantable(session, schema) {
      const s = pg(session)
      const version = s.identity.versionInt
      const rows = (await run(s, GRANTABLE, [schema, String(MANY_OBJECTS + 1)], 'grantable objects')).rows
      const truncated = rows.length > MANY_OBJECTS
      const objects = rows.slice(0, MANY_OBJECTS).map((r) => {
        const kind = r[0] as 'schema' | 'table' | 'sequence' | 'function' | 'type'
        const name = r[1] as string
        const args = r[2] ?? ''
        const target =
          kind === 'schema'
            ? { kind, schema }
            : kind === 'function'
              ? { kind, schema, name, args }
              : { kind, schema, name }
        return { target, name: kind === 'function' ? `${name}(${args})` : name, type: r[3] as string }
      })
      const KINDS = [
        { kind: 'schema', label: 'Schema', wholeKind: null },
        { kind: 'table', label: 'Tables and views', wholeKind: 'tables' },
        { kind: 'sequence', label: 'Sequences', wholeKind: 'sequences' },
        { kind: 'function', label: 'Functions and procedures', wholeKind: 'routines' },
        { kind: 'type', label: 'Types and domains', wholeKind: null },
      ] as const
      return {
        kinds: KINDS.map((k) => ({ ...k, privileges: privilegesOf(k.kind, version) })),
        objects,
        truncated,
      }
    },

    async defaultPrivileges(s) {
      const rows = (
        await run(
          s,
          `SELECT ${ROLE_OF('d.defaclrole')}, n.nspname, d.defaclobjtype, ${ACL('d.defaclacl')}
             FROM pg_catalog.pg_default_acl d
             LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace
            ORDER BY 1, 2 NULLS FIRST, 3`,
          [],
          'default privileges',
        )
      ).rows
      const out: DefaultPrivileges[] = []
      for (const r of rows) {
        const objects = DEFACL_KIND[r[2] ?? '']
        if (objects === undefined) continue
        out.push({
          role: r[0] as string,
          schema: r[1] ?? null,
          objects,
          entries: parseAcl(parseTextArray(r[3] ?? null)),
        })
      }
      return out
    },
  }
}
