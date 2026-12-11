import { describe, expect, it } from 'vitest'
import {
  type ObjectRef,
  isObjectRef,
  parseRefKey,
  ref,
  refChild,
  refContainer,
  refDatabase,
  refEquals,
  refKey,
  refLeaf,
  refName,
  refNamespace,
  refParent,
  refSchema,
  refShapeError,
  refWithin,
  serverRef,
} from '../src/index.ts'

const mysqlTable = ref(1, ['database', 'shop'], ['table', 'orders'])
const pgColumn = ref(2, ['database', 'shop'], ['schema', 'public'], ['table', 'orders'], ['column', 'total'])
const collection = ref(3, ['database', 'shop'], ['collection', 'orders'])

describe('building and reading refs', () => {
  it('builds a path from pairs', () => {
    expect(mysqlTable).toEqual({
      server: 1,
      path: [
        { kind: 'database', name: 'shop' },
        { kind: 'table', name: 'orders' },
      ],
    })
    expect(serverRef(4)).toEqual({ server: 4, path: [] })
  })

  it('reads the namespaces of each engine shape', () => {
    expect(refDatabase(mysqlTable)).toBe('shop')
    expect(refSchema(mysqlTable)).toBeNull()
    expect(refSchema(pgColumn)).toBe('public')
    expect(refDatabase(serverRef(1))).toBeNull()
    expect(refName(pgColumn, 'column')).toBe('total')
    expect(refName(collection, 'collection')).toBe('orders')
  })

  it('finds the namespace part', () => {
    expect(refNamespace(mysqlTable)).toEqual(ref(1, ['database', 'shop']))
    expect(refNamespace(pgColumn)).toEqual(ref(2, ['database', 'shop'], ['schema', 'public']))
    expect(refNamespace(serverRef(1))).toEqual(serverRef(1))
  })

  it('finds the record container of a ref at or below it', () => {
    expect(refContainer(mysqlTable)).toEqual(mysqlTable)
    expect(refContainer(pgColumn)).toEqual(
      ref(2, ['database', 'shop'], ['schema', 'public'], ['table', 'orders']),
    )
    expect(refContainer(collection)).toEqual(collection)
    expect(refContainer(ref(2, ['database', 'shop'], ['schema', 'public']))).toBeNull()
    expect(refContainer(serverRef(1))).toBeNull()
  })

  it('walks up and down', () => {
    expect(refParent(mysqlTable)).toEqual(ref(1, ['database', 'shop']))
    expect(refParent(serverRef(1))).toBeNull()
    expect(refChild(ref(1, ['database', 'shop']), 'table', 'orders')).toEqual(mysqlTable)
    expect(refLeaf(pgColumn)).toEqual({ kind: 'column', name: 'total' })
    expect(refLeaf(serverRef(1))).toBeNull()
  })

  it('does not mutate the parent', () => {
    const parent = ref(1, ['database', 'shop'])
    refChild(parent, 'table', 't')
    expect(parent.path).toHaveLength(1)
  })
})

describe('refEquals and refWithin', () => {
  it('compares server, kinds and names', () => {
    expect(refEquals(mysqlTable, ref(1, ['database', 'shop'], ['table', 'orders']))).toBe(true)
    expect(refEquals(mysqlTable, ref(2, ['database', 'shop'], ['table', 'orders']))).toBe(false)
    expect(refEquals(mysqlTable, ref(1, ['database', 'shop'], ['view', 'orders']))).toBe(false)
    expect(refEquals(mysqlTable, ref(1, ['database', 'Shop'], ['table', 'orders']))).toBe(false)
    expect(refEquals(mysqlTable, ref(1, ['database', 'shop']))).toBe(false)
  })
  it('knows what lies below what', () => {
    expect(refWithin(pgColumn, ref(2, ['database', 'shop']))).toBe(true)
    expect(refWithin(pgColumn, pgColumn)).toBe(true)
    expect(refWithin(pgColumn, serverRef(2))).toBe(true)
    expect(refWithin(ref(2, ['database', 'shop']), pgColumn)).toBe(false)
    expect(refWithin(pgColumn, ref(1, ['database', 'shop']))).toBe(false)
  })
})

describe('refKey', () => {
  it('is readable for ordinary names', () => {
    expect(refKey(mysqlTable)).toBe('1/database:shop/table:orders')
    expect(refKey(pgColumn)).toBe('2/database:shop/schema:public/table:orders/column:total')
    expect(refKey(serverRef(7))).toBe('7')
  })

  const hostile: ObjectRef[] = [
    ref(1, ['database', 'a/b'], ['table', 'c:d']),
    ref(1, ['database', 'a'], ['table', 'b/table:c']),
    ref(1, ['database', '100%'], ['table', '%2F']),
    ref(1, ['database', 'Ünï cødé 日本'], ['table', ' leading and trailing ']),
    ref(1, ['database', 'x'], ['table', `simple_table_$%{}[]()&*^!@"'\`\\/#`]),
    ref(12, ['database', 'a:b/c'], ['schema', '/'], ['table', ':']),
  ]

  it('round-trips names with separators, escapes and non-ASCII characters', () => {
    for (const r of hostile) expect(parseRefKey(refKey(r))).toEqual(r)
  })

  it('gives different refs different keys', () => {
    const all = [
      mysqlTable,
      pgColumn,
      collection,
      serverRef(1),
      ...hostile,
      ref(1, ['database', 'a/table:b']),
    ]
    expect(new Set(all.map(refKey)).size).toBe(all.length)
    expect(refKey(ref(1, ['database', 'a'], ['table', 'b']))).not.toBe(
      refKey(ref(1, ['database', 'a/table:b'])),
    )
  })

  it('keeps case', () => {
    expect(refKey(ref(1, ['database', 'Shop']))).not.toBe(refKey(ref(1, ['database', 'shop'])))
  })

  it('refuses strings that are not keys', () => {
    for (const bad of [
      '',
      'x',
      '01/database:a',
      '1/',
      '1/database',
      '1/:a',
      '1/database:',
      '-1/database:a',
      '1.5',
    ]) {
      expect(parseRefKey(bad), bad).toBeNull()
    }
  })
})

describe('isObjectRef', () => {
  it('accepts well-formed refs and refuses the rest', () => {
    expect(isObjectRef(mysqlTable)).toBe(true)
    expect(isObjectRef(serverRef(0))).toBe(true)
    expect(isObjectRef(JSON.parse(JSON.stringify(pgColumn)))).toBe(true)
    for (const bad of [
      null,
      'x',
      { server: 1 },
      { server: '1', path: [] },
      { server: 1.5, path: [] },
      { server: -1, path: [] },
      { server: 1, path: [{ kind: 'table' }] },
      { server: 1, path: [{ kind: '', name: 'a' }] },
      { server: 1, path: [{ kind: 'table', name: '' }] },
      { server: 1, path: [null] },
    ]) {
      expect(isObjectRef(bad), JSON.stringify(bad)).toBe(false)
    }
  })
})

describe('refShapeError', () => {
  it('accepts each engine shape under its own namespaces', () => {
    expect(refShapeError(mysqlTable, ['database'])).toBeNull()
    expect(refShapeError(pgColumn, ['database', 'schema'])).toBeNull()
    expect(refShapeError(collection, ['database'])).toBeNull()
    expect(refShapeError(serverRef(1), ['database', 'schema'])).toBeNull()
    expect(refShapeError(ref(2, ['database', 'shop']), ['database', 'schema'])).toBeNull()
  })
  it('refuses a schema where the engine has none, and a missing one where it has', () => {
    expect(refShapeError(pgColumn, ['database'])).toBe('a schema cannot appear at segment 2')
    expect(refShapeError(mysqlTable, ['database', 'schema'])).toBe('segment 2 must be a schema, not a table')
    expect(refShapeError(ref(1, ['table', 't']), ['database'])).toBe(
      'segment 1 must be a database, not a table',
    )
  })
  it('accepts an engine without namespaces', () => {
    expect(refShapeError(ref(1, ['table', 't']), [])).toBeNull()
    expect(refShapeError(ref(1, ['database', 'd']), [])).toBe('a database cannot appear at segment 1')
  })
})
