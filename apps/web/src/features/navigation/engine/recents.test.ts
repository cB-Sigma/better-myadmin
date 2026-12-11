import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SHELF_MAX,
  entryKey,
  entryLabel,
  forgetTable,
  hasEntry,
  isTablePath,
  loadShelf,
  parseShelf,
  shelfKey,
  subscribeShelves,
  toggleFavorite,
  visitTable,
  withEntry,
  withoutEntry,
} from './recents.ts'

const tbl = (db: string, schema: string | null, table: string) => [
  { kind: 'database', name: db },
  ...(schema === null ? [] : [{ kind: 'schema', name: schema }]),
  { kind: 'table', name: table },
]
const ref = (server: number, db: string, schema: string | null, table: string) => ({
  server,
  path: tbl(db, schema, table),
})

const stored = new Map<string, string>()
let full = false
vi.stubGlobal('localStorage', {
  getItem: (k: string) => stored.get(k) ?? null,
  setItem: (k: string, v: string) => {
    if (full) throw new Error('full')
    stored.set(k, v)
  },
  removeItem: (k: string) => void stored.delete(k),
})

beforeEach(() => {
  stored.clear()
  full = false
})

describe('the shelf of recent and favourite tables', () => {
  it('accepts only the address of a table', () => {
    expect(isTablePath(tbl('d', 's', 't'))).toBe(true)
    expect(isTablePath(tbl('d', null, 't'))).toBe(true)
    expect(isTablePath([{ kind: 'database', name: 'd' }])).toBe(false)
    expect(
      isTablePath([
        { kind: 'schema', name: 's' },
        { kind: 'table', name: 't' },
      ]),
    ).toBe(false)
    expect(
      isTablePath([
        { kind: 'table', name: 't' },
        { kind: 'database', name: 'd' },
      ]),
    ).toBe(false)
    expect(
      isTablePath([
        { kind: 'database', name: 'd' },
        { kind: 'view', name: 'v' },
      ]),
    ).toBe(false)
    expect(isTablePath(tbl('d', 's', ''))).toBe(false)
    expect(isTablePath('x')).toBe(false)
  })
  it('tells tables apart whatever their names hold', () => {
    expect(entryKey(tbl('a.b', null, 'c'))).not.toBe(entryKey(tbl('a', 'b', 'c')))
    expect(entryKey(tbl('a', 'b.c', 'd'))).not.toBe(entryKey(tbl('a', 'b', 'c.d')))
    expect(entryLabel(tbl('d', 's', 'my table'))).toBe('d.s.my table')
  })
  it('moves a table up instead of repeating it, and is bounded', () => {
    let list = withEntry([], tbl('d', 's', 'a'), 1, 'recent')
    list = withEntry(list, tbl('d', 's', 'b'), 2, 'recent')
    list = withEntry(list, tbl('d', 's', 'a'), 3, 'recent')
    expect(list.map((e) => e.path.at(-1)?.name)).toEqual(['a', 'b'])
    expect(list[0]?.at).toBe(3)
    for (let i = 0; i < 30; i++) list = withEntry(list, tbl('d', 's', `t${i}`), 10 + i, 'recent')
    expect(list).toHaveLength(SHELF_MAX.recent)
    expect(list[0]?.path.at(-1)?.name).toBe('t29')
    expect(hasEntry(withoutEntry(list, tbl('d', 's', 't29')), tbl('d', 's', 't29'))).toBe(false)
    expect(withEntry(list, [{ kind: 'database', name: 'd' }], 1, 'recent')).toEqual(list)
  })
  it('reads nothing from text it does not understand', () => {
    expect(parseShelf(null, 'recent')).toEqual([])
    expect(parseShelf('{', 'recent')).toEqual([])
    expect(parseShelf('{"a":1}', 'recent')).toEqual([])
    const stored = JSON.stringify([
      { path: tbl('d', 's', 't'), at: 5, extra: true },
      { path: tbl('d', 's', 't'), at: 6 },
      { path: [{ kind: 'database', name: 'd' }], at: 1 },
      { path: tbl('d', 's', 'u'), at: 'x' },
      null,
    ])
    expect(parseShelf(stored, 'favorite')).toEqual([{ path: tbl('d', 's', 't'), at: 5 }])
  })
  it('keeps a shelf per server and tells its readers', () => {
    const heard = vi.fn()
    const stop = subscribeShelves(heard)
    visitTable(ref(2, 'd', 's', 'a'), 1)
    visitTable(ref(2, 'd', 's', 'b'), 2)
    visitTable(ref(3, 'd', null, 'c'), 3)
    expect(heard).toHaveBeenCalledTimes(3)
    // the table already at the front is not written again
    visitTable(ref(2, 'd', 's', 'b'), 9)
    expect(heard).toHaveBeenCalledTimes(3)
    expect(loadShelf('recent', 2).map((e) => entryLabel(e.path))).toEqual(['d.s.b', 'd.s.a'])
    expect(loadShelf('recent', 3).map((e) => entryLabel(e.path))).toEqual(['d.c'])
    expect(loadShelf('recent', 4)).toEqual([])
    // the same array while nothing changed (a store read by useSyncExternalStore)
    expect(loadShelf('recent', 2)).toBe(loadShelf('recent', 2))
    stop()
    visitTable(ref(2, 'd', 's', 'z'), 10)
    expect(heard).toHaveBeenCalledTimes(3)
  })
  it('toggles a favourite and forgets a table that is gone', () => {
    expect(toggleFavorite(ref(1, 'd', 's', 'a'), 1)).toBe(true)
    expect(hasEntry(loadShelf('favorite', 1), tbl('d', 's', 'a'))).toBe(true)
    expect(toggleFavorite(ref(1, 'd', 's', 'a'), 2)).toBe(false)
    expect(localStorage.getItem(shelfKey('favorite', 1))).toBeNull()
    expect(toggleFavorite({ server: 1, path: [{ kind: 'database', name: 'd' }] })).toBe(false)
    toggleFavorite(ref(1, 'd', 's', 'a'), 3)
    visitTable(ref(1, 'd', 's', 'a'), 4)
    forgetTable(ref(1, 'd', 's', 'a'))
    expect(loadShelf('favorite', 1)).toEqual([])
    expect(loadShelf('recent', 1)).toEqual([])
  })
  it('lives without storage', () => {
    full = true
    expect(() => visitTable(ref(1, 'd', 's', 'a'))).not.toThrow()
    expect(loadShelf('recent', 1)).toEqual([])
  })
})
