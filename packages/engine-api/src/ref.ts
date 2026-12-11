/**
 * Object addressing (docs/architecture/18-multi-engine.md#object-addressing).
 *
 * An `ObjectRef` is the address of anything below a server: a server index and an ordered path of
 * `{kind, name}` segments from the outermost namespace inwards.
 *
 *   MySQL       [database shop] [table orders]
 *   PostgreSQL  [database shop] [schema public] [table orders] [column total]
 *   documents   [database shop] [collection orders]
 */
export type NamespaceKind = 'database' | 'schema'
export const NAMESPACE_KINDS: readonly NamespaceKind[] = ['database', 'schema']

export interface RefSegment {
  readonly kind: string
  readonly name: string
}

export interface ObjectRef {
  readonly server: number
  readonly path: readonly RefSegment[]
}

const isNamespaceKind = (kind: string): kind is NamespaceKind => kind === 'database' || kind === 'schema'

/** `ref(1, ['database', 'shop'], ['table', 'orders'])` */
export function ref(
  server: number,
  ...segments: readonly (readonly [kind: string, name: string])[]
): ObjectRef {
  return { server, path: segments.map(([kind, name]) => ({ kind, name })) }
}

/** The server itself: the parent of its databases. */
export const serverRef = (server: number): ObjectRef => ({ server, path: [] })

export function refChild(parent: ObjectRef, kind: string, name: string): ObjectRef {
  return { server: parent.server, path: [...parent.path, { kind, name }] }
}

/** The enclosing object, or null for the server itself. */
export function refParent(r: ObjectRef): ObjectRef | null {
  return r.path.length === 0 ? null : { server: r.server, path: r.path.slice(0, -1) }
}

/** The innermost segment, or null for the server itself. */
export function refLeaf(r: ObjectRef): RefSegment | null {
  return r.path[r.path.length - 1] ?? null
}

/** The name of the first segment of a kind, or null. */
export function refName(r: ObjectRef, kind: string): string | null {
  return r.path.find((s) => s.kind === kind)?.name ?? null
}

export const refDatabase = (r: ObjectRef): string | null => refName(r, 'database')
export const refSchema = (r: ObjectRef): string | null => refName(r, 'schema')

/** The leading namespace segments (database, schema) as a ref of their own. */
export function refNamespace(r: ObjectRef): ObjectRef {
  let n = 0
  while (n < r.path.length && isNamespaceKind((r.path[n] as RefSegment).kind)) n++
  return { server: r.server, path: r.path.slice(0, n) }
}

/**
 * The record container a ref is, or is inside of: the first segment after the namespaces
 * (a table, a view, a collection), with its namespaces. Null when the ref stops at a namespace.
 */
export function refContainer(r: ObjectRef): ObjectRef | null {
  const n = refNamespace(r).path.length
  return r.path.length > n ? { server: r.server, path: r.path.slice(0, n + 1) } : null
}

export function refEquals(a: ObjectRef, b: ObjectRef): boolean {
  return (
    a.server === b.server &&
    a.path.length === b.path.length &&
    a.path.every((s, i) => s.kind === b.path[i]?.kind && s.name === b.path[i]?.name)
  )
}

/** True when `inner` is `outer` or lies below it. */
export function refWithin(inner: ObjectRef, outer: ObjectRef): boolean {
  return (
    inner.server === outer.server &&
    inner.path.length >= outer.path.length &&
    outer.path.every((s, i) => s.kind === inner.path[i]?.kind && s.name === inner.path[i]?.name)
  )
}

// '/' separates segments and ':' a kind from its name; '%' is the escape. Names are otherwise kept
// as they are (case, spaces, non-ASCII), so the key is readable and sorts by name.
const escapePart = (s: string) => s.replace(/[%/:]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
const unescapePart = (s: string) =>
  s.replace(/%([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))

/**
 * A canonical string for a ref: equal refs give equal keys and different refs different keys.
 * Used for map keys and as the key of the local metadata store. `1/database:shop/table:orders`.
 */
export function refKey(r: ObjectRef): string {
  return [String(r.server), ...r.path.map((s) => `${escapePart(s.kind)}:${escapePart(s.name)}`)].join('/')
}

/** The ref of a `refKey` string; null when the string is not one. */
export function parseRefKey(key: string): ObjectRef | null {
  const [head, ...parts] = key.split('/')
  if (head === undefined || !/^(0|[1-9]\d*)$/.test(head)) return null
  const path: RefSegment[] = []
  for (const part of parts) {
    const at = part.indexOf(':')
    if (at <= 0) return null
    const kind = unescapePart(part.slice(0, at))
    const name = unescapePart(part.slice(at + 1))
    if (kind === '' || name === '') return null
    path.push({ kind, name })
  }
  return { server: Number(head), path }
}

/** Whether a value has the shape of an ObjectRef (plain JSON, non-empty kinds and names). */
export function isObjectRef(value: unknown): value is ObjectRef {
  if (value === null || typeof value !== 'object') return false
  const r = value as { server?: unknown; path?: unknown }
  return (
    typeof r.server === 'number' &&
    Number.isInteger(r.server) &&
    r.server >= 0 &&
    Array.isArray(r.path) &&
    r.path.every(
      (s: unknown) =>
        s !== null &&
        typeof s === 'object' &&
        typeof (s as RefSegment).kind === 'string' &&
        (s as RefSegment).kind !== '' &&
        typeof (s as RefSegment).name === 'string' &&
        (s as RefSegment).name !== '',
    )
  )
}

/**
 * Checks a ref against an engine's namespace levels (`EngineDescriptor.namespaces`): the path must
 * start with those kinds in that order, as far as it goes, and must not use a namespace kind
 * anywhere else. Returns what is wrong, or null.
 *
 *   ['database']            accepts [database, table], refuses [database, schema, table]
 *   ['database', 'schema']  accepts [database, schema, table], refuses [database, table]
 */
export function refShapeError(r: ObjectRef, namespaces: readonly NamespaceKind[]): string | null {
  for (let i = 0; i < r.path.length; i++) {
    const seg = r.path[i] as RefSegment
    const expected = namespaces[i]
    if (expected !== undefined) {
      if (seg.kind !== expected) return `segment ${i + 1} must be a ${expected}, not a ${seg.kind}`
    } else if (isNamespaceKind(seg.kind)) {
      return `a ${seg.kind} cannot appear at segment ${i + 1}`
    }
  }
  return null
}
