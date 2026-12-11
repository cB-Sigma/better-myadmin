/**
 * Two snapshots name their objects by OID, and the OIDs of two databases have nothing to do with
 * each other. `align` gives the objects of a desired state the keys of the objects they stand for in
 * the current one, so that a plan can tell "the same table, changed" from "another table".
 */
import type { DbObject } from '@bettermyadmin/pg-ddl'

/** What an object is called: its kind and the name SQL addresses it by. */
export function objectIdentity(o: DbObject): string {
  const base = `${o.kind}:${o.schema ?? ''}.${o.name}`
  switch (o.kind) {
    case 'function':
      return `${base}(${o.identityArguments})`
    case 'constraint':
    case 'trigger':
    case 'rule':
    case 'policy':
      return `${o.kind}:${o.tableSchema}.${o.tableName}.${o.name}`
    case 'defaultPrivileges':
      return `${o.kind}:${o.role}:${o.schema ?? ''}:${o.objectType}`
    case 'operator':
      return `${base}(${o.left ?? ''},${o.right ?? ''})`
    case 'cast':
      return `${o.kind}:${o.source}:${o.target}`
    case 'transform':
      return `${o.kind}:${o.type}:${o.language}`
    default:
      return base
  }
}

/** An object that keeps its identity under another name: both are `objectIdentity` values. */
export interface ObjectRename {
  from: string
  to: string
}

const KEY = /^pg_[a-z_]+:\d+(:\d+)*$/

function rekey<T>(value: T, map: Map<string, string>): T {
  if (typeof value === 'string') {
    const to = map.get(value)
    if (to !== undefined) return to as T
    return (KEY.test(value) ? `other:${value}` : value) as T
  }
  if (Array.isArray(value)) return value.map((v) => rekey(v, map)) as T
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = rekey(v, map)
    return out as T
  }
  return value
}

/**
 * The desired objects with the keys of the current ones they match: by identity, by a rename given,
 * and for a constraint that only changed its name, by its table and definition. What matches nothing
 * gets a key of its own (`new:…`).
 */
export function align(current: DbObject[], desired: DbObject[], renames: ObjectRename[] = []): DbObject[] {
  const byIdentity = new Map<string, DbObject>()
  for (const o of current) byIdentity.set(objectIdentity(o), o)
  const renamedTo = new Map(renames.map((r) => [r.to, r.from]))
  const map = new Map<string, string>()
  const taken = new Set<string>()
  const unmatched: DbObject[] = []
  for (const o of desired) {
    const id = objectIdentity(o)
    const from = renamedTo.get(id)
    const match = from !== undefined ? byIdentity.get(from) : byIdentity.get(id)
    if (match && !taken.has(match.key) && (from !== undefined || !renames.some((r) => r.from === id))) {
      map.set(o.key, match.key)
      taken.add(match.key)
    } else unmatched.push(o)
  }
  // table names as the current state has them, for what hangs on a renamed table
  const tableOf = (o: DbObject): string | null => {
    if (!('tableSchema' in o) || o.kind === 'index') return null
    const id = `table:${o.tableSchema}.${o.tableName}`
    return renamedTo.get(id) ?? id
  }
  const schemaFrom = new Map<string, string>()
  for (const r of renames)
    if (r.from.startsWith('schema:.') && r.to.startsWith('schema:.'))
      schemaFrom.set(r.to.slice('schema:.'.length), r.from.slice('schema:.'.length))
  /** The identity the object had before its schema, or the table it belongs to, was renamed or moved. */
  const earlier = (o: DbObject): string | null => {
    const moved = (schema: string | null) => (schema !== null ? (schemaFrom.get(schema) ?? schema) : null)
    let copy: DbObject = { ...o, schema: moved(o.schema) } as DbObject
    if ('tableSchema' in copy) {
      const from =
        renamedTo.get(`table:${copy.tableSchema}.${copy.tableName}`) ??
        renamedTo.get(`materializedView:${copy.tableSchema}.${copy.tableName}`)
      const m = from === undefined ? null : /^[a-zA-Z]+:([^.]*)\.(.*)$/s.exec(from)
      if (m) {
        copy = { ...copy, tableSchema: m[1] as string, tableName: m[2] as string } as DbObject
        if (copy.kind === 'index' || copy.kind === 'constraint') copy.schema = m[1] as string
      } else copy = { ...copy, tableSchema: moved(copy.tableSchema) ?? '' } as DbObject
    } else if (copy.kind === 'sequence' && copy.ownedBy) {
      const from = renamedTo.get(`table:${copy.ownedBy.schema}.${copy.ownedBy.table}`)
      const m = from === undefined ? null : /^table:([^.]*)\./.exec(from)
      if (m) copy.schema = m[1] as string
    }
    const id = objectIdentity(copy)
    return id === objectIdentity(o) ? null : id
  }
  for (const o of unmatched) {
    let match: DbObject | undefined
    const before = earlier(o)
    if (before !== null) {
      match = byIdentity.get(before)
      if (match && !taken.has(match.key) && !desired.some((d) => objectIdentity(d) === before)) {
        map.set(o.key, match.key)
        taken.add(match.key)
        continue
      }
      match = undefined
    }
    const table = tableOf(o)
    if (table !== null) {
      const [, rest] = table.split(/:(.*)/s) as [string, string]
      // the same object on a renamed table
      match = byIdentity.get(`${o.kind}:${rest}.${o.name}`)
      if ((!match || taken.has(match.key)) && o.kind === 'constraint')
        match = current.find(
          (c) =>
            c.kind === 'constraint' &&
            !taken.has(c.key) &&
            `table:${c.tableSchema}.${c.tableName}` === table &&
            c.def === o.def &&
            c.variety === o.variety &&
            !desired.some((d) => d.kind === 'constraint' && objectIdentity(d) === objectIdentity(c)),
        )
    }
    if (match && !taken.has(match.key)) {
      map.set(o.key, match.key)
      taken.add(match.key)
    } else map.set(o.key, `new:${o.key}`)
  }
  return desired.map((o) => rekey(o, map))
}
