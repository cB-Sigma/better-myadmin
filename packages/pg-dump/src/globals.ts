/**
 * What belongs to the server and not to one database, as a script: roles with their attributes,
 * settings and memberships, privileges on configuration parameters, and tablespaces. It is what
 * `pg_dumpall --globals-only` writes, statement for statement, so the two can be compared.
 *
 * Password hashes are read from pg_authid, which only a superuser can; any other role gets the
 * script without them and a warning. Settings a role has in one database (`ALTER ROLE … IN DATABASE`)
 * go with that database in pg_dump; they are written here only when asked for (`databaseSettings`),
 * and the databases they name must exist where the script is loaded. Security labels are not written.
 */
import { type AclEntry, aclStatements } from '@bettermyadmin/pg-ddl'
import { quoteIdent, quoteLiteral } from '@bettermyadmin/pg-sql'
import type { DumpConnection } from './conn.ts'

export interface GlobalsOptions {
  /** roles, their settings, memberships and parameter privileges (default true) */
  roles?: boolean
  /** tablespaces (default true) */
  tablespaces?: boolean
  /** `PASSWORD '<hash>'` (default true; left out with a warning when the role may not read them) */
  passwords?: boolean
  /** COMMENT ON (default true) */
  comments?: boolean
  /** GRANT / REVOKE on tablespaces and parameters (default true) */
  privileges?: boolean
  /**
   * `ALTER ROLE … IN DATABASE … SET` (default false: pg_dumpall writes these with each database,
   * not with the roles; a script of the roles alone loses them unless they are asked for here)
   */
  databaseSettings?: boolean
  /** only the roles and tablespaces whose name passes; a membership needs both of its roles to */
  only?: (name: string) => boolean
}

export interface GlobalsResult {
  script: string
  /** what the script leaves out and why */
  warnings: string[]
  roles: number
  tablespaces: number
}

type Query = Pick<DumpConnection, 'query'>

/** Settings whose value is a list of names, stored quoted name by name (GUC_LIST_QUOTE). */
const LIST_SETTINGS = new Set([
  'local_preload_libraries',
  'search_path',
  'session_preload_libraries',
  'shared_preload_libraries',
  'temp_tablespaces',
  'unix_socket_directories',
])

/** The names of a stored list value: `public, "x y"` → public, x y. */
export function splitList(value: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < value.length) {
    while (i < value.length && /\s/.test(value[i] as string)) i++
    if (i >= value.length) break
    let item = ''
    if (value[i] === '"') {
      i++
      while (i < value.length) {
        if (value[i] === '"') {
          if (value[i + 1] === '"') {
            item += '"'
            i += 2
            continue
          }
          i++
          break
        }
        item += value[i]
        i++
      }
    } else {
      while (i < value.length && value[i] !== ',') {
        item += value[i]
        i++
      }
      item = item.trimEnd()
    }
    out.push(item)
    while (i < value.length && value[i] !== ',') i++
    i++
  }
  return out
}

/** `name TO value` of one stored setting (`name=value`). */
export function settingClause(stored: string): string {
  const at = stored.indexOf('=')
  const name = at < 0 ? stored : stored.slice(0, at)
  const value = at < 0 ? '' : stored.slice(at + 1)
  const shown = LIST_SETTINGS.has(name.toLowerCase())
    ? splitList(value)
        .map((v) => quoteLiteral(v))
        .join(', ')
    : quoteLiteral(value)
  return `${quoteIdent(name)} TO ${shown}`
}

const parameterName = (name: string) => name.split('.').map(quoteIdent).join('.')

const aclJson = (expr: string) =>
  `(SELECT coalesce(pg_catalog.json_agg(pg_catalog.json_build_object(
     'grantor', pg_catalog.pg_get_userbyid(x.grantor),
     'grantee', CASE WHEN x.grantee = 0 THEN NULL ELSE pg_catalog.pg_get_userbyid(x.grantee) END,
     'privilege', x.privilege_type, 'grantable', x.is_grantable) ORDER BY x.ord), '[]'::pg_catalog.json)::pg_catalog.text
   FROM pg_catalog.aclexplode(${expr}) WITH ORDINALITY AS x(grantor, grantee, privilege_type, is_grantable, ord))`

const entries = (text: string | null | undefined): AclEntry[] | null =>
  text == null ? null : (JSON.parse(text) as AclEntry[])

interface Membership {
  role: string
  member: string
  grantor: string | null
  grantorSuper: boolean
  admin: boolean
  inherit: boolean | null
  set: boolean | null
}

/**
 * Memberships in an order that loads: a grant made by a role that is not a superuser needs that
 * role to hold the ADMIN option already (PostgreSQL 16 and later check it).
 */
function loadOrder(all: Membership[]): Membership[] {
  const out: Membership[] = []
  let rest = all
  while (rest.length > 0) {
    const ready = rest.filter(
      (m) =>
        m.grantor === null ||
        m.grantorSuper ||
        out.some((d) => d.role === m.role && d.member === m.grantor && d.admin),
    )
    if (ready.length === 0) break
    out.push(...ready)
    rest = rest.filter((m) => !ready.includes(m))
  }
  return [...out, ...rest]
}

function section(title: string, statements: string[]): string {
  if (statements.length === 0) return ''
  return `--\n-- ${title}\n--\n\n${statements.join('\n')}\n\n`
}

async function read(conn: Query, o: GlobalsOptions, versionNum: number): Promise<GlobalsResult> {
  const keep = o.only ?? (() => true)
  const warnings: string[] = []
  const parts: string[] = []
  let roleCount = 0
  let tablespaceCount = 0

  if (o.roles !== false) {
    let passwords = o.passwords !== false
    if (passwords) {
      const may = await conn.query(
        `SELECT pg_catalog.has_table_privilege('pg_catalog.pg_authid', 'SELECT')::pg_catalog.text`,
      )
      if (may[0]?.[0] !== 'true') {
        passwords = false
        warnings.push('Passwords are left out: only a superuser can read them.')
      }
    }
    const source = passwords ? 'pg_catalog.pg_authid' : 'pg_catalog.pg_roles'
    const rows = await conn.query(
      `SELECT r.rolname, r.rolsuper, r.rolinherit, r.rolcreaterole, r.rolcreatedb, r.rolcanlogin,
              r.rolreplication, r.rolbypassrls, r.rolconnlimit,
              ${passwords ? 'r.rolpassword' : 'NULL::pg_catalog.text'}, r.rolvaliduntil::pg_catalog.text,
              pg_catalog.shobj_description(r.oid, 'pg_authid')
         FROM ${source} r
        WHERE r.rolname !~ '^pg_'
        ORDER BY r.rolname`,
    )
    const statements: string[] = []
    for (const r of rows) {
      const name = r[0] as string
      if (!keep(name)) continue
      roleCount++
      const id = quoteIdent(name)
      const flag = (i: number, word: string) => (r[i] === 't' ? word : `NO${word}`)
      let alter = `ALTER ROLE ${id} WITH ${flag(1, 'SUPERUSER')} ${flag(2, 'INHERIT')} ${flag(3, 'CREATEROLE')} ${flag(4, 'CREATEDB')} ${flag(5, 'LOGIN')} ${flag(6, 'REPLICATION')} ${flag(7, 'BYPASSRLS')}`
      if (r[8] !== '-1') alter += ` CONNECTION LIMIT ${Number(r[8])}`
      if (r[9] != null) alter += ` PASSWORD ${quoteLiteral(r[9])}`
      if (r[10] != null) alter += ` VALID UNTIL ${quoteLiteral(r[10])}`
      statements.push(`CREATE ROLE ${id};`, `${alter};`)
      if (o.comments !== false && r[11] != null) {
        statements.push(`COMMENT ON ROLE ${id} IS ${quoteLiteral(r[11])};`)
      }
    }
    parts.push(section('Roles', statements))

    const settings = await conn.query(
      `SELECT r.rolname, s.setting
         FROM pg_catalog.pg_db_role_setting d
         JOIN pg_catalog.pg_roles r ON r.oid = d.setrole,
              LATERAL pg_catalog.unnest(d.setconfig) WITH ORDINALITY AS s(setting, ord)
        WHERE d.setdatabase = 0 AND r.rolname !~ '^pg_'
        ORDER BY r.rolname, s.ord`,
    )
    parts.push(
      section(
        'Role settings',
        settings
          .filter((s) => keep(s[0] as string))
          .map((s) => `ALTER ROLE ${quoteIdent(s[0] as string)} SET ${settingClause(s[1] as string)};`),
      ),
    )

    if (o.databaseSettings === true) {
      const perDatabase = await conn.query(
        `SELECT r.rolname, db.datname, s.setting
           FROM pg_catalog.pg_db_role_setting d
           JOIN pg_catalog.pg_roles r ON r.oid = d.setrole
           JOIN pg_catalog.pg_database db ON db.oid = d.setdatabase,
                LATERAL pg_catalog.unnest(d.setconfig) WITH ORDINALITY AS s(setting, ord)
          WHERE r.rolname !~ '^pg_'
          ORDER BY db.datname, r.rolname, s.ord`,
      )
      parts.push(
        section(
          'Role settings in one database',
          perDatabase
            .filter((s) => keep(s[0] as string))
            .map(
              (s) =>
                `ALTER ROLE ${quoteIdent(s[0] as string)} IN DATABASE ${quoteIdent(s[1] as string)} SET ${settingClause(s[2] as string)};`,
            ),
        ),
      )
    }

    const options = versionNum >= 160000 ? 'm.inherit_option, m.set_option' : 'NULL, NULL'
    const members = await conn.query(
      `SELECT ur.rolname, um.rolname, ug.rolname, coalesce(ug.rolsuper, false), m.admin_option, ${options}
         FROM pg_catalog.pg_auth_members m
         JOIN pg_catalog.pg_roles ur ON ur.oid = m.roleid
         JOIN pg_catalog.pg_roles um ON um.oid = m.member
         LEFT JOIN pg_catalog.pg_roles ug ON ug.oid = m.grantor
        WHERE ur.rolname !~ '^pg_' OR um.rolname !~ '^pg_'
        ORDER BY ur.rolname, um.rolname, ug.rolname`,
    )
    const bool = (v: string | null | undefined) => (v == null ? null : v === 't')
    const memberships = loadOrder(
      members
        .map((m) => ({
          role: m[0] as string,
          member: m[1] as string,
          grantor: m[2] ?? null,
          grantorSuper: m[3] === 't',
          admin: m[4] === 't',
          inherit: bool(m[5]),
          set: bool(m[6]),
        }))
        .filter((m) => (m.role.startsWith('pg_') || keep(m.role)) && keep(m.member)),
    )
    parts.push(
      section(
        'Role memberships',
        memberships.map((m) => {
          const withs: string[] = []
          if (m.admin) withs.push('ADMIN OPTION')
          if (m.inherit !== null) withs.push(`INHERIT ${m.inherit ? 'TRUE' : 'FALSE'}`)
          if (m.set === false) withs.push('SET FALSE')
          let text = `GRANT ${quoteIdent(m.role)} TO ${quoteIdent(m.member)}`
          if (withs.length > 0) text += ` WITH ${withs.join(', ')}`
          if (m.grantor !== null) text += ` GRANTED BY ${quoteIdent(m.grantor)}`
          return `${text};`
        }),
      ),
    )

    if (o.privileges !== false) {
      const params = await conn.query(
        `SELECT p.parname, ${aclJson('p.paracl')}, ${aclJson(`pg_catalog.acldefault('p', 10)`)},
                pg_catalog.pg_get_userbyid(10)
           FROM pg_catalog.pg_parameter_acl p
          WHERE p.paracl IS NOT NULL
          ORDER BY p.parname`,
      )
      const statements: string[] = []
      for (const p of params) {
        // the owner's own entries stay whatever the filter, or the script would revoke them
        const acl = (entries(p[1]) ?? []).filter(
          (a) => a.grantee === null || a.grantee === p[3] || keep(a.grantee),
        )
        statements.push(
          ...aclStatements({
            on: `PARAMETER ${parameterName(p[0] as string)}`,
            acl,
            defaults: entries(p[2]) ?? [],
            owner: p[3],
            asGrantor: true,
          }),
        )
      }
      parts.push(section('Role privileges on configuration parameters', statements))
    }
  }

  if (o.tablespaces !== false) {
    const rows = await conn.query(
      `SELECT t.spcname, pg_catalog.pg_get_userbyid(t.spcowner), pg_catalog.pg_tablespace_location(t.oid),
              pg_catalog.array_to_string(t.spcoptions, ', '),
              CASE WHEN t.spcacl IS NULL THEN NULL ELSE ${aclJson('t.spcacl')} END,
              ${aclJson(`pg_catalog.acldefault('t', t.spcowner)`)},
              pg_catalog.shobj_description(t.oid, 'pg_tablespace')
         FROM pg_catalog.pg_tablespace t
        WHERE t.spcname !~ '^pg_'
        ORDER BY t.spcname`,
    )
    const statements: string[] = []
    for (const t of rows) {
      const name = t[0] as string
      if (!keep(name)) continue
      tablespaceCount++
      const id = quoteIdent(name)
      statements.push(
        `CREATE TABLESPACE ${id} OWNER ${quoteIdent(t[1] as string)} LOCATION ${quoteLiteral(t[2] ?? '')};`,
      )
      if (t[3] != null && t[3] !== '') statements.push(`ALTER TABLESPACE ${id} SET (${t[3]});`)
      if (o.privileges !== false) {
        statements.push(
          ...aclStatements({
            on: `TABLESPACE ${id}`,
            acl: entries(t[4]),
            defaults: entries(t[5]) ?? [],
            owner: t[1],
            asGrantor: true,
            // a tablespace has one privilege: ALL says the same and is what pg_dumpall writes
          }).map((s) => s.replace(/^(GRANT|REVOKE) CREATE ON /, '$1 ALL ON ')),
        )
      }
      if (o.comments !== false && t[6] != null) {
        statements.push(`COMMENT ON TABLESPACE ${id} IS ${quoteLiteral(t[6])};`)
      }
    }
    parts.push(section('Tablespaces', statements))
  }

  const head = [
    '--',
    '-- PostgreSQL database cluster dump: roles and tablespaces',
    '--',
    '',
    `-- Dumped from database version ${Math.floor(versionNum / 10000)}.${versionNum % 10000}`,
    '-- Dumped by BetterMyAdmin',
    '',
    'SET default_transaction_read_only = off;',
    '',
    "SET client_encoding = 'UTF8';",
    'SET standard_conforming_strings = on;',
    '',
    '',
  ].join('\n')
  const script = `${head}${parts.join('')}--\n-- PostgreSQL database cluster dump complete\n--\n`
  return { script, warnings, roles: roleCount, tablespaces: tablespaceCount }
}

/**
 * The roles and tablespaces of the server the connection is on. Everything is read in one read-only
 * transaction, so the script is the server at one moment; the connection must not be in one already.
 */
export async function dumpGlobals(conn: Query, options: GlobalsOptions = {}): Promise<GlobalsResult> {
  await conn.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
  try {
    // timestamps (VALID UNTIL) in the one form every server reads back the same way
    await conn.query('SET LOCAL datestyle = ISO')
    const v = await conn.query(`SELECT pg_catalog.current_setting('server_version_num')`)
    return await read(conn, options, Number(v[0]?.[0] ?? 0))
  } finally {
    await conn.query('ROLLBACK')
  }
}
