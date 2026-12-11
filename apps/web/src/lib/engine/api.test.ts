import { describe, expect, it } from 'vitest'
import { containerPath, nsPath, treeChildrenPath } from './api.ts'
import { kindPlural, kindSingular } from './kinds.ts'

const ref = (...path: [string, string][]) => ({
  server: 3,
  path: path.map(([kind, name]) => ({ kind, name })),
})

describe('the paths of the engine-neutral API', () => {
  it('names a namespace by its database and schema', () => {
    expect(nsPath(ref())).toBe('/servers/3')
    expect(nsPath(ref(['database', 'shop']))).toBe('/servers/3/databases/shop')
    expect(nsPath(ref(['database', 'a/b'], ['schema', 'ü x'], ['table', 't']))).toBe(
      '/servers/3/databases/a%2Fb/schemas/%C3%BC%20x',
    )
  })

  it('names a record container by its own kind', () => {
    const ns: [string, string][] = [
      ['database', 'd'],
      ['schema', 's'],
    ]
    expect(containerPath(ref(...ns, ['table', 'orders']))).toBe(
      '/servers/3/databases/d/schemas/s/tables/orders',
    )
    expect(containerPath(ref(...ns, ['view', 'v?']))).toBe('/servers/3/databases/d/schemas/s/views/v%3F')
    expect(containerPath(ref(...ns, ['matview', 'm']))).toBe('/servers/3/databases/d/schemas/s/matviews/m')
    expect(containerPath(ref(...ns, ['foreign-table', 'f']))).toBe(
      '/servers/3/databases/d/schemas/s/foreign-tables/f',
    )
    expect(() => containerPath(ref())).toThrow()
  })

  it('asks for children with the parent as a JSON path and only what differs from the defaults', () => {
    expect(treeChildrenPath(ref())).toBe('/servers/3/tree')
    expect(treeChildrenPath(ref(), { pos: 0, limit: 500 })).toBe('/servers/3/tree?limit=500')
    const q = treeChildrenPath(ref(['database', 'd']), { kinds: ['table', 'view'], search: 'a b', pos: 500 })
    const p = new URL(q, 'http://x').searchParams
    expect(JSON.parse(p.get('parent') ?? '')).toEqual([{ kind: 'database', name: 'd' }])
    expect(p.get('kinds')).toBe('table,view')
    expect(p.get('search')).toBe('a b')
    expect(p.get('pos')).toBe('500')
  })
})

describe('the names of object kinds', () => {
  it('has a heading and a name for the kinds of the catalog, and falls back to the kind itself', () => {
    expect(kindPlural('table')).toBe('Tables')
    expect(kindPlural('matview')).toBe('Materialized views')
    expect(kindSingular('view')).toBe('View')
    expect(kindPlural('something-new')).toBe('something-new')
    expect(kindSingular('something-new')).toBe('something-new')
  })
})
