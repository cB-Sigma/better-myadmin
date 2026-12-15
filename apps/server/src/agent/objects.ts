import type { ObjectRef, RelationDescription, TreeNode, TriggerDescription } from '@bettermyadmin/engine-api'
import type { Catalog, DefinitionsPort, Session } from '@bettermyadmin/engine-api/server'
import { NotFoundError, ValidationError } from '../http/errors.ts'

/**
 * What a database holds beside its tables, and the statements that make an object: the two
 * operations of the agent API that read the engine's catalogue and its `definitions` port, the
 * same way for every engine. The MySQL service calls them on the MySQL engine's own catalogue and
 * the service over the engine interface on whichever engine the server has; nothing here names an
 * engine or writes a statement.
 */

/** How many names one list answers; beyond it the answer says `truncated`. */
export const AGENT_LIST_LIMIT = 5000
const PAGE = 1000

export const lastName = (ref: ObjectRef): string => ref.path[ref.path.length - 1]?.name ?? ''
export const fieldName = (path: readonly string[]): string => path.join('.')

/** The children of some kinds, page by page, up to the limit of a list. */
export async function listedChildren(
  catalog: Catalog,
  s: Session,
  parent: ObjectRef | null,
  kinds: readonly string[],
  facts = false,
): Promise<{ nodes: TreeNode[]; truncated: boolean }> {
  const nodes: TreeNode[] = []
  for (let pos = 0; nodes.length <= AGENT_LIST_LIMIT; pos += PAGE) {
    const page = await catalog.children(s, parent, { kinds, pos, limit: PAGE, ...(facts ? { facts } : {}) })
    for (const n of page) if (n.group === undefined && kinds.includes(n.kind)) nodes.push(n)
    if (page.length < PAGE) break
  }
  return { nodes: nodes.slice(0, AGENT_LIST_LIMIT), truncated: nodes.length > AGENT_LIST_LIMIT }
}

/** Where the objects of a server are: the levels of its engine, and the kinds there are. */
export interface ObjectPlaces {
  catalog: Catalog
  serverIndex: number
  /** The kind of the outermost namespace: a database. */
  top: string
  /** The level below the database that owns the objects (a schema); null when the database does. */
  owner: string | null
  /** The record container kinds: what `list_tables` lists. */
  containers: readonly string[]
  /** The other kinds a namespace holds, as this connection has them: what `list_objects` lists. */
  objectKinds: readonly string[]
}

export const databaseRef = (p: ObjectPlaces, db: string): ObjectRef => ({
  server: p.serverIndex,
  path: [{ kind: p.top, name: db }],
})

/** The namespace that owns objects: the schema when the engine has schemas and one is named. */
export function ownerRef(p: ObjectPlaces, db: string, schema: string | undefined): ObjectRef {
  if (p.owner === null || schema === undefined) return databaseRef(p, db)
  return {
    server: p.serverIndex,
    path: [
      { kind: p.top, name: db },
      { kind: p.owner, name: schema },
    ],
  }
}

export const schemaNames = async (p: ObjectPlaces, s: Session, db: string): Promise<string[]> =>
  p.owner === null
    ? []
    : (await listedChildren(p.catalog, s, databaseRef(p, db), [p.owner])).nodes.map((n) => lastName(n.ref))

/** The namespaces a request without a schema reads: every schema, or the database itself. */
async function owners(
  p: ObjectPlaces,
  s: Session,
  db: string,
  schema: string | undefined,
): Promise<(string | undefined)[]> {
  if (schema !== undefined && !(await p.catalog.exists(s, ownerRef(p, db, schema))))
    throw new NotFoundError(`Unknown schema: ${schema}`)
  return p.owner === null ? [undefined] : schema !== undefined ? [schema] : await schemaNames(p, s, db)
}

const oneOf = (kinds: readonly string[]): string => kinds.join(', ')

/**
 * The objects of a database that are not record containers (routines, sequences, types, events,
 * whatever the engine's namespaces hold), of one kind or of all of them.
 */
export async function listObjects(
  p: ObjectPlaces,
  s: Session,
  db: string,
  schema: string | undefined,
  kind: string | undefined,
): Promise<{ objects: unknown[]; truncated?: boolean }> {
  if (kind !== undefined && !p.objectKinds.includes(kind))
    throw new ValidationError(
      (p.containers.includes(kind)
        ? `A ${kind} is listed with the tables. `
        : `This server lists no objects of the kind "${kind}". `) + `The kinds are: ${oneOf(p.objectKinds)}.`,
    )
  const kinds = kind === undefined ? p.objectKinds : [kind]
  const objects: unknown[] = []
  let truncated = false
  for (const name of await owners(p, s, db, schema)) {
    const left = AGENT_LIST_LIMIT - objects.length
    if (left <= 0) {
      truncated = true
      break
    }
    const list = await listedChildren(p.catalog, s, ownerRef(p, db, name), kinds, true)
    if (list.truncated || list.nodes.length > left) truncated = true
    for (const n of list.nodes.slice(0, left)) {
      const notes = (n.badges ?? []).map((b) => b.text)
      objects.push({
        ...(name !== undefined ? { schema: name } : {}),
        name: lastName(n.ref),
        kind: n.kind,
        ...(notes.length > 0 ? { notes } : {}),
        ...(n.facts?.owner !== undefined && n.facts.owner !== null ? { owner: n.facts.owner } : {}),
        comment: n.facts?.comment ?? '',
      })
    }
  }
  return { objects, ...(truncated ? { truncated } : {}) }
}

/** The record container of a name, whatever its kind, in one namespace. */
export async function resolveContainer(
  p: ObjectPlaces,
  s: Session,
  namespace: ObjectRef,
  name: string,
): Promise<ObjectRef | null> {
  if (p.catalog.resolveContainer !== undefined) return p.catalog.resolveContainer(s, namespace, name)
  for (const kind of p.containers) {
    const candidate: ObjectRef = { server: namespace.server, path: [...namespace.path, { kind, name }] }
    if (await p.catalog.exists(s, candidate)) return candidate
  }
  return null
}

/**
 * The statements that make an object, as the engine's `definitions` port writes them. On a server
 * with schemas and without one named, the object is looked for in every schema and must be in one.
 */
export async function definitionOf(
  p: ObjectPlaces,
  definitions: DefinitionsPort,
  s: Session,
  db: string,
  schema: string | undefined,
  kind: string,
  name: string,
): Promise<unknown> {
  const known = [...p.containers, ...p.objectKinds]
  if (!known.includes(kind))
    throw new ValidationError(
      `This server writes no definition of the kind "${kind}". The kinds are: ${oneOf(known)}.`,
    )
  const matches: ObjectRef[] = []
  for (const at of await owners(p, s, db, schema)) {
    const namespace = ownerRef(p, db, at)
    const ref: ObjectRef = { server: namespace.server, path: [...namespace.path, { kind, name }] }
    if (await p.catalog.exists(s, ref)) matches.push(ref)
    else if (p.objectKinds.includes(kind)) {
      // an engine that lets one name have several routines lists each with its arguments,
      // `name(arguments)`: the name alone stands for the routine when it has only one
      const signed = (await listedChildren(p.catalog, s, namespace, [kind])).nodes
        .map((n) => n.ref)
        .filter((r) => lastName(r).startsWith(`${name}(`))
      if (signed.length > 1)
        throw new ValidationError(
          `More than one ${kind} is named "${name}": ${signed.map(lastName).join(', ')}. Give the name with its arguments.`,
        )
      matches.push(...signed)
    }
  }
  if (matches.length > 1)
    throw new ValidationError(
      `More than one schema has a ${kind} "${name}": ${matches.map((m) => m.path[1]?.name ?? '').join(', ')}. Name the schema.`,
    )
  const found = matches[0]
  if (found === undefined) throw new NotFoundError(`Unknown ${kind}: ${name}`)
  const d = await definitions.definition(s, found)
  return {
    database: db,
    ...(p.owner !== null ? { schema: found.path[1]?.name ?? '' } : {}),
    kind,
    name: lastName(found),
    definition: d.query.text,
    ...(d.warnings.length > 0 ? { warnings: d.warnings } : {}),
  }
}

/** Where a record container is, by the names of its reference. */
export function tablePlace(p: ObjectPlaces, ref: ObjectRef) {
  const names = ref.path.map((x) => x.name)
  return p.owner === null
    ? { database: names[0] ?? '', table: names[1] ?? '' }
    : { database: names[0] ?? '', schema: names[1] ?? '', table: names[2] ?? '' }
}

/** A foreign key as `describe_table` gives it: its columns, and the table and columns at the other end. */
export const relationOf = (p: ObjectPlaces, r: RelationDescription, other: ObjectRef) => ({
  name: r.name,
  columns: r.fields.map(fieldName),
  ...tablePlace(p, other),
  referencedColumns: r.targetFields.map(fieldName),
  onUpdate: r.onUpdate,
  onDelete: r.onDelete,
})

/** A trigger as `describe_table` gives it. */
export const triggerOf = (t: TriggerDescription) => ({
  name: t.name,
  timing: t.timing,
  events: t.events,
  forEachRow: t.forEachRow,
  enabled: t.enabled,
  ...(t.routine !== null ? { routine: t.routine } : {}),
  definition: t.definition,
})
