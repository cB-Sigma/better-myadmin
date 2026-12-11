import type { ObjectRef, RefSegment } from '@bettermyadmin/engine-api'

/**
 * The recently visited and the favourite tables of a server whose pages are the engine-neutral
 * ones (docs/architecture/18-multi-engine.md#recent-and-favourite-tables). The MySQL pages keep
 * theirs in the configuration storage; here they are kept in this browser, per server, by the
 * page address of the table: the names of its database, its schema where the engine has schemas,
 * and the table. It is a convenience of one browser: bounded, never sent anywhere, and every
 * access is guarded, because storage can be absent, full or blocked.
 */

export type Shelf = 'recent' | 'favorite'

export interface ShelfEntry {
  /** The table's page address as an object reference path (database, schema?, table). */
  path: RefSegment[]
  /** Milliseconds since the epoch: when it was visited or made a favourite. */
  at: number
}

/** As many as phpMyAdmin keeps by default (NumRecentTables, NumFavoriteTables). */
export const SHELF_MAX: Readonly<Record<Shelf, number>> = { recent: 10, favorite: 10 }

export const shelfKey = (shelf: Shelf, server: number): string => `bma.engine.${shelf}.${server}`

/** One text per table, whatever the names hold. */
export const entryKey = (path: readonly RefSegment[]): string =>
  JSON.stringify(path.map((s) => [s.kind, s.name]))

const ADDRESS = ['database', 'schema', 'table']

/** A path that names a table's page: a database, maybe a schema, then the table. */
export function isTablePath(path: unknown): path is RefSegment[] {
  if (!Array.isArray(path) || path.length < 2 || path.length > 3) return false
  let at = -1
  for (const seg of path as unknown[]) {
    if (seg === null || typeof seg !== 'object') return false
    const { kind, name } = seg as Record<string, unknown>
    if (typeof kind !== 'string' || typeof name !== 'string' || name === '') return false
    const i = ADDRESS.indexOf(kind)
    if (i <= at) return false
    at = i
  }
  return (path[0] as RefSegment).kind === 'database' && (path.at(-1) as RefSegment).kind === 'table'
}

const isEntry = (v: unknown): v is ShelfEntry =>
  v !== null &&
  typeof v === 'object' &&
  typeof (v as ShelfEntry).at === 'number' &&
  isTablePath((v as ShelfEntry).path)

/** What the stored text holds; anything unreadable is an empty shelf. */
export function parseShelf(raw: string | null, shelf: Shelf): ShelfEntry[] {
  if (raw === null) return []
  try {
    const v: unknown = JSON.parse(raw)
    if (!Array.isArray(v)) return []
    const seen = new Set<string>()
    const out: ShelfEntry[] = []
    for (const e of v) {
      if (!isEntry(e)) continue
      const key = entryKey(e.path)
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ path: e.path.map((s) => ({ kind: s.kind, name: s.name })), at: e.at })
    }
    return out.slice(0, SHELF_MAX[shelf])
  } catch {
    return []
  }
}

/** The shelf with the table at the front; one already there moves up instead of repeating. */
export function withEntry(
  list: readonly ShelfEntry[],
  path: readonly RefSegment[],
  at: number,
  shelf: Shelf,
): ShelfEntry[] {
  if (!isTablePath(path)) return [...list]
  const key = entryKey(path)
  const entry: ShelfEntry = { path: path.map((s) => ({ kind: s.kind, name: s.name })), at }
  return [entry, ...list.filter((e) => entryKey(e.path) !== key)].slice(0, SHELF_MAX[shelf])
}

export const withoutEntry = (list: readonly ShelfEntry[], path: readonly RefSegment[]): ShelfEntry[] => {
  const key = entryKey(path)
  return list.filter((e) => entryKey(e.path) !== key)
}

export const hasEntry = (list: readonly ShelfEntry[], path: readonly RefSegment[]): boolean => {
  const key = entryKey(path)
  return list.some((e) => entryKey(e.path) === key)
}

/** The names of an entry as one label: `database.schema.table`, each name as it is. */
export const entryLabel = (path: readonly RefSegment[]): string => path.map((s) => s.name).join('.')

export const entryRef = (server: number, e: ShelfEntry): ObjectRef => ({ server, path: e.path })

// ── the store ───────────────────────────────────────────────────────────────────────────────────

const listeners = new Set<() => void>()
const cache = new Map<string, { raw: string | null; list: ShelfEntry[] }>()
const EMPTY: ShelfEntry[] = []

function read(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

/** The shelf as stored; the same array as long as the stored text is the same. */
export function loadShelf(shelf: Shelf, server: number): ShelfEntry[] {
  const key = shelfKey(shelf, server)
  const raw = read(key)
  const hit = cache.get(key)
  if (hit !== undefined && hit.raw === raw) return hit.list
  const list = raw === null ? EMPTY : parseShelf(raw, shelf)
  cache.set(key, { raw, list })
  return list
}

function save(shelf: Shelf, server: number, list: readonly ShelfEntry[]): void {
  const key = shelfKey(shelf, server)
  try {
    if (list.length === 0) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(list))
  } catch {
    // storage unavailable or full: the shelf is a convenience
  }
  for (const l of listeners) l()
}

/** Tells when a shelf changed, in this page or in another one of this browser. */
export function subscribeShelves(listener: () => void): () => void {
  listeners.add(listener)
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key.startsWith('bma.engine.')) listener()
  }
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(listener)
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage)
  }
}

/** A table's page was opened: it goes to the front of Recent. */
export function visitTable(ref: ObjectRef, now: number = Date.now()): void {
  if (!isTablePath(ref.path)) return
  const list = loadShelf('recent', ref.server)
  if (list[0] !== undefined && entryKey(list[0].path) === entryKey(ref.path)) return
  save('recent', ref.server, withEntry(list, ref.path, now, 'recent'))
}

/** Adds the table to Favorites or takes it out; answers whether it is a favourite now. */
export function toggleFavorite(ref: ObjectRef, now: number = Date.now()): boolean {
  const list = loadShelf('favorite', ref.server)
  if (hasEntry(list, ref.path)) {
    save('favorite', ref.server, withoutEntry(list, ref.path))
    return false
  }
  if (!isTablePath(ref.path)) return false
  save('favorite', ref.server, withEntry(list, ref.path, now, 'favorite'))
  return true
}

/** A table that is gone (dropped, renamed) leaves both shelves. */
export function forgetTable(ref: ObjectRef): void {
  for (const shelf of ['recent', 'favorite'] as const) {
    const list = loadShelf(shelf, ref.server)
    if (hasEntry(list, ref.path)) save(shelf, ref.server, withoutEntry(list, ref.path))
  }
}
