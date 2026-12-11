/**
 * Privileges as statements: what has to be revoked from, and granted on top of, the privileges an
 * object has when nobody ever touched them (acldefault for its owner).
 */
import { quoteIdent } from '@bettermyadmin/pg-sql'
import type { AclEntry } from './model.ts'

export interface AclOptions {
  /** e.g. `TABLE app.customers`, `SCHEMA app`, `TABLES` for default privileges */
  on: string
  /** the stored ACL; null: never changed, nothing to write */
  acl: AclEntry[] | null | undefined
  defaults: AclEntry[]
  owner?: string | null | undefined
  /** a column of the table named in `on` */
  column?: string
  /** written before GRANT and REVOKE, for ALTER DEFAULT PRIVILEGES */
  prefix?: string
  /**
   * Grant as the role that granted (SET SESSION AUTHORIZATION) when that is not the owner. Off when
   * the script does not set owners: the roles of the source are then not the ones that own.
   */
  asGrantor?: boolean
}

const role = (name: string | null) => (name === null ? 'PUBLIC' : quoteIdent(name))

export function aclStatements(o: AclOptions): string[] {
  if (o.acl == null) return []
  const prefix = o.prefix ?? ''
  const priv = (p: string) => (o.column === undefined ? p : `${p} (${quoteIdent(o.column)})`)
  const same = (a: AclEntry, b: AclEntry) =>
    a.grantor === b.grantor && a.grantee === b.grantee && a.privilege === b.privilege
  const out: string[] = []

  // what the defaults give and the object no longer has
  const revoked = new Map<string, { grantee: string | null; privileges: string[] }>()
  for (const d of o.defaults) {
    if (o.acl.some((a) => same(a, d))) continue
    const k = String(d.grantee)
    const g = revoked.get(k) ?? { grantee: d.grantee, privileges: [] }
    revoked.set(k, g)
    g.privileges.push(d.privilege)
  }
  for (const g of revoked.values()) {
    const all = o.defaults.filter((d) => d.grantee === g.grantee).length === g.privileges.length
    const list = all && o.column === undefined ? 'ALL' : g.privileges.map(priv).join(', ')
    out.push(`${prefix}REVOKE ${list} ON ${o.on} FROM ${role(g.grantee)};`)
  }

  // every privilege the object's kind has: the owner holds them all by default
  const every = o.defaults.filter((d) => d.grantee === o.owner).length
  const groups: Array<{ grantor: string; grantee: string | null; grantable: boolean; privileges: string[] }> =
    []
  for (const a of o.acl) {
    if (o.defaults.some((d) => same(a, d) && d.grantable === a.grantable)) continue
    let g = groups.find(
      (x) => x.grantor === a.grantor && x.grantee === a.grantee && x.grantable === a.grantable,
    )
    if (!g) {
      g = { grantor: a.grantor, grantee: a.grantee, grantable: a.grantable, privileges: [] }
      groups.push(g)
    }
    g.privileges.push(a.privilege)
  }
  for (const g of groups) {
    const all = every > 1 && g.privileges.length === every && o.column === undefined
    const list = all ? 'ALL' : g.privileges.map(priv).join(', ')
    const grant = `${prefix}GRANT ${list} ON ${o.on} TO ${role(g.grantee)}${g.grantable ? ' WITH GRANT OPTION' : ''};`
    if (o.asGrantor && o.owner != null && g.grantor !== o.owner && prefix === '') {
      out.push(`SET SESSION AUTHORIZATION ${quoteIdent(g.grantor)};`, grant, 'RESET SESSION AUTHORIZATION;')
    } else out.push(grant)
  }
  return out
}
