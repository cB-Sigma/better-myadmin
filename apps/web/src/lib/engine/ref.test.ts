import type { ObjectRef } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import {
  UnaddressableRefError,
  objectFromRest,
  objectHref,
  refFromPathname,
  refHref,
  refNames,
  refPath,
  scopeRef,
} from './ref.ts'

const HOSTILE = [
  'a/b',
  'a b',
  'ä→',
  '%2F',
  '..',
  'a?b#c',
  'schema',
  't',
  'db',
  'o\'r`"',
  '100%',
  ' ',
  '\u0000x',
]

describe('refPath', () => {
  it('builds the paths MySQL has always had', () => {
    expect(refPath(scopeRef(1))).toBe('/servers/1')
    expect(refPath(scopeRef(1, 'shop'))).toBe('/servers/1/databases/shop')
    expect(refPath(scopeRef(2, 'shop', '', 'orders'))).toBe('/servers/2/databases/shop/tables/orders')
    for (const n of HOSTILE) {
      expect(refPath(scopeRef(1, n))).toBe(`/servers/1/databases/${encodeURIComponent(n)}`)
      expect(refPath(scopeRef(1, n, undefined, n))).toBe(
        `/servers/1/databases/${encodeURIComponent(n)}/tables/${encodeURIComponent(n)}`,
      )
    }
  })

  it('adds one segment for a schema', () => {
    expect(refPath(scopeRef(1, 'shop', 'public'))).toBe('/servers/1/databases/shop/schemas/public')
    expect(refPath(scopeRef(1, 'shop', 'public', 'orders'))).toBe(
      '/servers/1/databases/shop/schemas/public/tables/orders',
    )
    expect(refPath(scopeRef(1, 'a/b', 'c d', 'e?f'))).toBe(
      '/servers/1/databases/a%2Fb/schemas/c%20d/tables/e%3Ff',
    )
  })

  it('refuses refs that have no route', () => {
    const bad: ObjectRef[] = [
      { server: 1, path: [{ kind: 'table', name: 't' }] },
      { server: 1, path: [{ kind: 'schema', name: 's' }] },
      {
        server: 1,
        path: [
          { kind: 'database', name: 'd' },
          { kind: 'sequence', name: 's' },
        ],
      },
      {
        server: 1,
        path: [
          { kind: 'database', name: 'd' },
          { kind: 'table', name: 't' },
          { kind: 'schema', name: 's' },
        ],
      },
      {
        server: 1,
        path: [
          { kind: 'database', name: 'd' },
          { kind: 'database', name: 'e' },
        ],
      },
    ]
    for (const r of bad) {
      expect(() => refPath(r)).toThrow(UnaddressableRefError)
      expect(() => refHref(r)).toThrow(UnaddressableRefError)
    }
  })
})

describe('refHref and refFromPathname', () => {
  it('builds the page addresses MySQL has always had', () => {
    expect(refHref(scopeRef(1))).toBe('/s/1')
    expect(refHref(scopeRef(1, 'shop'))).toBe('/s/1/db/shop')
    expect(refHref(scopeRef(1, 'shop', '', 'orders'))).toBe('/s/1/db/shop/t/orders')
    expect(refHref(scopeRef(1, 'shop', 'public', 'orders'))).toBe('/s/1/db/shop/schema/public/t/orders')
  })

  it('round-trips every shape, hostile names included', () => {
    for (const db of HOSTILE)
      for (const schema of ['', ...HOSTILE.slice(0, 8)])
        for (const table of ['', ...HOSTILE.slice(0, 8)]) {
          const r = scopeRef(3, db, schema, table)
          const back = refFromPathname(`${refHref(r)}/structure/change`, { schemas: true })
          expect(back).toEqual({ ref: r, rest: 'structure/change' })
          if (schema === '') {
            // without a schema level the same address reads the same
            expect(refFromPathname(`${refHref(r)}/structure/change`)).toEqual({
              ref: r,
              rest: 'structure/change',
            })
          }
        }
  })

  it('reads a schema segment only where the server has schemas', () => {
    // a MySQL database page that happens to be called "schema" stays a page of the database
    expect(refFromPathname('/s/1/db/shop/schema/public/t/orders')).toEqual({
      ref: scopeRef(1, 'shop'),
      rest: 'schema/public/t/orders',
    })
    expect(refFromPathname('/s/1/db/shop/schema/public/t/orders', { schemas: true })).toEqual({
      ref: scopeRef(1, 'shop', 'public', 'orders'),
      rest: '',
    })
    // a database page of a server with schemas
    expect(refFromPathname('/s/1/db/shop/sql', { schemas: true })).toEqual({
      ref: scopeRef(1, 'shop'),
      rest: 'sql',
    })
    // a table directly below a database is not read where tables live in schemas' sibling position
    expect(refFromPathname('/s/1/db/shop/t/orders/browse', { schemas: true })).toEqual({
      ref: scopeRef(1, 'shop', '', 'orders'),
      rest: 'browse',
    })
  })

  it('reads the server pages and refuses other addresses', () => {
    expect(refFromPathname('/s/1')).toEqual({ ref: scopeRef(1), rest: '' })
    expect(refFromPathname('/s/1/databases')).toEqual({ ref: scopeRef(1), rest: 'databases' })
    expect(refFromPathname('/s/1/db')).toEqual({ ref: scopeRef(1), rest: 'db' })
    expect(refFromPathname('/s/1/db/a/t')).toEqual({ ref: scopeRef(1, 'a'), rest: 't' })
    expect(refFromPathname('/setup')).toBeNull()
    expect(refFromPathname('/s/x/db/a')).toBeNull()
    // a malformed escape is kept as written, like currentScope
    expect(refFromPathname('/s/1/db/%E0%A4%A')?.ref).toEqual(scopeRef(1, '%E0%A4%A'))
  })

  it('refNames gives the names the pages work with', () => {
    expect(refNames(scopeRef(1, 'a', 'b', 'c'))).toEqual({ server: 1, db: 'a', schema: 'b', table: 'c' })
    expect(refNames(scopeRef(1))).toEqual({ server: 1, db: '', schema: '', table: '' })
  })
})

describe('object pages', () => {
  const ns = scopeRef(1, 'shop', 'public')
  const fn = { server: 1, path: [...ns.path, { kind: 'function', name: 'add(a integer, b/c integer)' }] }
  it('addresses an object of a namespace and reads the address back', () => {
    const href = objectHref(fn)
    expect(href).toBe('/s/1/db/shop/schema/public/o/function/add(a%20integer%2C%20b%2Fc%20integer)')
    const parsed = refFromPathname(`${href}/definition`, { schemas: true })
    expect(parsed?.ref).toEqual(ns)
    expect(objectFromRest(ns, parsed?.rest ?? '')).toEqual({ ref: fn, page: 'definition' })
    expect(objectFromRest(ns, 'o/sequence/s')).toEqual({
      ref: { server: 1, path: [...ns.path, { kind: 'sequence', name: 's' }] },
      page: '',
    })
  })
  it('has no page for namespaces, tables, table parts and server-level refs', () => {
    expect(objectHref(ns)).toBeNull()
    expect(objectHref(scopeRef(1, 'shop', 'public', 'orders'))).toBeNull()
    expect(
      objectHref({
        server: 1,
        path: [...scopeRef(1, 'shop', 'public', 'orders').path, { kind: 'index', name: 'i' }],
      }),
    ).toBeNull()
    expect(objectHref({ server: 1, path: [{ kind: 'role', name: 'r' }] })).toBeNull()
    expect(objectFromRest(ns, 'structure')).toBeNull()
    expect(objectFromRest(ns, 'o/sequence')).toBeNull()
    expect(objectFromRest(scopeRef(1), 'o/sequence/s')).toBeNull()
  })
})
