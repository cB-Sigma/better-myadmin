/**
 * Foreign data: wrappers, servers, user mappings, and what a foreign table has beyond a table (its
 * options and those of its columns). Options are a list of `key=value` in the order the server
 * keeps them; `ALTER … OPTIONS` adds at the end, sets in place and drops, so where the order wanted
 * cannot be reached that way the list is emptied and written again in one statement.
 */
import type {
  DbObject,
  ForeignDataWrapperObject,
  ServerObject,
  TableObject,
  UserMappingObject,
} from '@bettermyadmin/pg-ddl'
import { Phase, type PlanContext } from './context.ts'
import { pgLit, qi, qn } from './sql.ts'

const split = (o: string): [string, string] => {
  const at = o.indexOf('=')
  return at < 0 ? [o, ''] : [o.slice(0, at), o.slice(at + 1)]
}

/** The `OPTIONS (…)` clause that turns one list into the other; null when they are the same. */
export function optionChanges(before: string[], after: string[]): string | null {
  if (JSON.stringify(before) === JSON.stringify(after)) return null
  const old = new Map(before.map(split))
  const now = new Map(after.map(split))
  // what the list is after dropping, setting in place and adding at the end
  const reached = [
    ...before
      .map(split)
      .filter(([k]) => now.has(k))
      .map(([k]) => k),
  ]
  for (const [k] of now) if (!old.has(k)) reached.push(k)
  const inOrder = JSON.stringify(reached) === JSON.stringify([...now.keys()])
  const parts: string[] = []
  if (inOrder) {
    for (const [k] of old) if (!now.has(k)) parts.push(`DROP ${qi(k)}`)
    for (const [k, v] of now) {
      if (!old.has(k)) parts.push(`ADD ${qi(k)} ${pgLit(v)}`)
      else if (old.get(k) !== v) parts.push(`SET ${qi(k)} ${pgLit(v)}`)
    }
  } else {
    for (const [k] of old) parts.push(`DROP ${qi(k)}`)
    for (const [k, v] of now) parts.push(`ADD ${qi(k)} ${pgLit(v)}`)
  }
  return `OPTIONS (${parts.join(', ')})`
}

const OPTIONS_NOTE =
  'Options of the foreign data wrapper; its validator checks them. Sessions that already use the foreign server may keep their connection until they end.'

export function alterWrapper(
  ctx: PlanContext,
  cur: ForeignDataWrapperObject,
  want: ForeignDataWrapperObject,
): void {
  const A = `ALTER FOREIGN DATA WRAPPER ${qi(want.name)}`
  const parts: string[] = []
  if (cur.handler !== want.handler)
    parts.push(want.handler === null ? 'NO HANDLER' : `HANDLER ${want.handler}`)
  if (cur.validator !== want.validator)
    parts.push(want.validator === null ? 'NO VALIDATOR' : `VALIDATOR ${want.validator}`)
  const options = optionChanges(cur.options, want.options)
  if (options !== null) parts.push(options)
  if (parts.length > 0)
    ctx.add(
      Phase.alter,
      want,
      `${A} ${parts.join(' ')}`,
      'metadata',
      cur.handler !== want.handler || cur.validator !== want.validator
        ? 'Another handler or validator: foreign tables of the wrapper are read through the new one, and existing options are not checked again. Needs a superuser.'
        : `${OPTIONS_NOTE} Needs a superuser.`,
    )
}

export function alterServer(ctx: PlanContext, cur: ServerObject, want: ServerObject): void {
  if (cur.wrapper !== want.wrapper || cur.type !== want.type) {
    ctx.recreate.set(
      cur.key,
      'a foreign server is dropped and created again when its wrapper or type changes',
    )
    return
  }
  const parts: string[] = []
  if (cur.version !== want.version)
    parts.push(`VERSION ${want.version === null ? 'NULL' : pgLit(want.version)}`)
  const options = optionChanges(cur.options, want.options)
  if (options !== null) parts.push(options)
  if (parts.length > 0)
    ctx.add(Phase.alter, want, `ALTER SERVER ${qi(want.name)} ${parts.join(' ')}`, 'metadata', OPTIONS_NOTE)
}

export const mappingName = (o: Pick<UserMappingObject, 'user' | 'server'>): string =>
  `FOR ${o.user === null ? 'PUBLIC' : qi(o.user)} SERVER ${qi(o.server)}`

export function alterUserMapping(ctx: PlanContext, cur: UserMappingObject, want: UserMappingObject): void {
  if (cur.user !== want.user || cur.server !== want.server) {
    ctx.recreate.set(cur.key, 'a user mapping is for one role on one server: another is a new mapping')
    return
  }
  const options = optionChanges(cur.options, want.options)
  if (options !== null)
    ctx.add(
      Phase.alter,
      want,
      `ALTER USER MAPPING ${mappingName(want)} ${options}`,
      'metadata',
      'The credentials the role uses on the foreign server. They are stored readable by the mapped role and superusers.',
    )
}

/** What a foreign table has beyond a table: its server, its options and those of its columns. */
export function alterForeignTable(ctx: PlanContext, cur: TableObject, want: TableObject): void {
  const T = qn(want.schema, want.name)
  if (cur.server !== want.server) {
    ctx.refused.push(
      `${T}: a foreign table cannot move to another server. Drop it and create it on the other server; it holds no rows of its own.`,
    )
    return
  }
  const options = optionChanges(cur.foreignOptions, want.foreignOptions)
  if (options !== null)
    ctx.add(
      Phase.alter,
      want,
      `ALTER FOREIGN TABLE ${T} ${options}`,
      'metadata',
      'Where and how the wrapper finds the rows. Nothing is checked against the remote side until the table is read.',
    )
  for (const c of want.columns) {
    const before = cur.columns.find((x) => x.name === c.name)
    if (!before) continue
    const o = optionChanges(before.fdwOptions, c.fdwOptions)
    if (o !== null)
      ctx.add(
        Phase.alter,
        want,
        `ALTER FOREIGN TABLE ${T} ALTER COLUMN ${qi(c.name)} ${o}`,
        'metadata',
        'How the wrapper maps the column.',
      )
  }
}

/** After a wrapper or server was renamed: what names it by name follows in the current state. */
export function renamedForeign(
  cur: DbObject[],
  kind: 'foreignDataWrapper' | 'server',
  from: string,
  to: string,
): void {
  for (const x of cur) {
    if (kind === 'foreignDataWrapper' && x.kind === 'server' && x.wrapper === from) x.wrapper = to
    if (kind === 'server') {
      if (x.kind === 'userMapping' && x.server === from) {
        x.server = to
        x.name = `${x.user ?? 'PUBLIC'}@${to}`
      }
      if (x.kind === 'table' && x.server === from) x.server = to
    }
  }
}
