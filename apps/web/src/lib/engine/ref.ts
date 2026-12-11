import { type ObjectRef, type RefSegment, refDatabase, refName, refSchema } from '@bettermyadmin/engine-api'

/**
 * The two encodings of an `ObjectRef` the web app uses: the API path below `/api` and the address
 * of a page (docs/architecture/18-multi-engine.md#contracts-paths-and-pages). An engine without a
 * schema level gets exactly the paths the app has always had; a schema adds one segment.
 *
 *   API   /servers/1/databases/shop/tables/orders
 *         /servers/1/databases/shop/schemas/public/tables/orders
 *   page  /s/1/db/shop/t/orders
 *         /s/1/db/shop/schema/public/t/orders
 */

const enc = encodeURIComponent

/** Path words of the API for the segment kinds that have routes. */
const API_WORD: Readonly<Record<string, string>> = {
  database: 'databases',
  schema: 'schemas',
  table: 'tables',
}
/** Path words of the pages. */
const PAGE_WORD: Readonly<Record<string, string>> = { database: 'db', schema: 'schema', table: 't' }
const PAGE_KIND: Readonly<Record<string, string>> = { db: 'database', schema: 'schema', t: 'table' }

/** A ref that has no address: a segment kind without a route, or segments out of order. */
export class UnaddressableRefError extends Error {
  constructor(what: string) {
    super(`this object has no address: ${what}`)
    this.name = 'UnaddressableRefError'
  }
}

/**
 * database, then an optional schema, then an optional table: the shapes that have routes. Names are
 * not judged here (a page asked for an empty name gets the server's answer, as it always did).
 */
function addressable(ref: ObjectRef): readonly RefSegment[] {
  const order = ['database', 'schema', 'table']
  let at = -1
  for (const seg of ref.path) {
    const i = order.indexOf(seg.kind)
    if (i === -1) throw new UnaddressableRefError(`no route for a ${seg.kind}`)
    if (i <= at) throw new UnaddressableRefError(`a ${seg.kind} cannot follow a ${order[at]}`)
    at = i
  }
  if (ref.path.length > 0 && ref.path[0]?.kind !== 'database')
    throw new UnaddressableRefError(`a ${ref.path[0]?.kind} outside a database`)
  return ref.path
}

/** The API path of a ref below `/api`: the one place API paths of databases and tables are built. */
export function refPath(ref: ObjectRef): string {
  let path = `/servers/${ref.server}`
  for (const seg of addressable(ref)) path += `/${API_WORD[seg.kind]}/${enc(seg.name)}`
  return path
}

/** The page address of a ref (the scope root: tabs and pages are below it). */
export function refHref(ref: ObjectRef): string {
  let path = `/s/${ref.server}`
  for (const seg of addressable(ref)) path += `/${PAGE_WORD[seg.kind]}/${enc(seg.name)}`
  return path
}

const dec = (s: string): string => {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/**
 * The ref a page address is about and what follows it (`rest`, without a leading slash); null when
 * the address is not below a server. `/s/1/db/a/schema/b/t/c/structure` → [a, b, c] + 'structure'.
 *
 * A schema segment is only read where the server has a schema level (`schemas`): without one,
 * `/s/1/db/a/schema/…` is a page of the database, as it always was.
 */
export function refFromPathname(
  pathname: string,
  opts: { schemas?: boolean } = {},
): { ref: ObjectRef; rest: string } | null {
  const m = pathname.match(/^\/s\/(\d+)(?:\/(.*))?$/)
  if (m === null) return null
  const parts = (m[2] ?? '').split('/')
  const path: RefSegment[] = []
  const expect = ['db', ...(opts.schemas === true ? ['schema'] : []), 't']
  let i = 0
  for (const word of expect) {
    const name = parts[i + 1]
    if (parts[i] !== word || name === undefined || name === '') {
      // the schema is optional (a database page), the levels after a missing one are not read
      if (word === 'schema') continue
      break
    }
    path.push({ kind: PAGE_KIND[word] as string, name: dec(name) })
    i += 2
  }
  return { ref: { server: Number(m[1]), path }, rest: parts.slice(i).join('/') }
}

/** `(server, db, schema?, table?)` as a ref; empty and undefined names end the path. */
export function scopeRef(server: number, db?: string, schema?: string, table?: string): ObjectRef {
  const path: RefSegment[] = []
  if (db !== undefined && db !== '') {
    path.push({ kind: 'database', name: db })
    if (schema !== undefined && schema !== '') path.push({ kind: 'schema', name: schema })
    if (table !== undefined && table !== '') path.push({ kind: 'table', name: table })
  }
  return { server, path }
}

/** The names the MySQL pages work with; '' where the ref has no such level. */
export function refNames(ref: ObjectRef): { server: number; db: string; schema: string; table: string } {
  return {
    server: ref.server,
    db: refDatabase(ref) ?? '',
    schema: refSchema(ref) ?? '',
    table: refName(ref, 'table') ?? '',
  }
}

/**
 * The page of an object that is no record container (a sequence, a function, a type): below its
 * namespace, `o/<kind>/<name>`. The name is whatever the catalog calls it — a function's carries
 * its argument list — so it is one encoded segment.
 *
 *   /s/1/db/shop/schema/public/o/sequence/orders_id_seq
 */
export function objectHref(ref: ObjectRef): string | null {
  const leaf = ref.path.at(-1)
  if (leaf === undefined || leaf.kind === 'database' || leaf.kind === 'schema' || leaf.kind === 'table')
    return null
  const ns: ObjectRef = { server: ref.server, path: ref.path.slice(0, -1) }
  // only an object directly in a database or a schema has a page (not a column or an index of a table)
  if (ns.path.length === 0 || ns.path.some((s) => s.kind !== 'database' && s.kind !== 'schema')) return null
  try {
    return `${refHref(ns)}/o/${enc(leaf.kind)}/${enc(leaf.name)}`
  } catch (e) {
    if (e instanceof UnaddressableRefError) return null
    throw e
  }
}

/**
 * The object an `o/<kind>/<name>[/page]` rest names, below `ns`; null when the rest is something
 * else. `rest` is the undecoded remainder of the address, as `refFromPathname` returns it.
 */
export function objectFromRest(ns: ObjectRef, rest: string): { ref: ObjectRef; page: string } | null {
  const m = rest.match(/^o\/([^/]+)\/([^/]+)(?:\/(.*))?$/)
  if (m === null || ns.path.length === 0) return null
  return {
    ref: { server: ns.server, path: [...ns.path, { kind: dec(m[1] as string), name: dec(m[2] as string) }] },
    page: dec(m[3] ?? '').replace(/\/+$/, ''),
  }
}
