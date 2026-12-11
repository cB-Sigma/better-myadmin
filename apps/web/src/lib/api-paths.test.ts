import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, tablePath } from './api.ts'
import { qk } from './queryKeys.ts'

/** The paths the MySQL pages request are byte for byte what they were before refs built them. */
describe('API paths of databases and tables', () => {
  const calls: string[] = []
  afterEach(() => {
    calls.length = 0
    vi.unstubAllGlobals()
  })
  const stub = () =>
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(url)
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    })
  const enc = encodeURIComponent

  it('keeps the MySQL shape for every name', async () => {
    stub()
    for (const db of ['shop', 'a/b', 'ä b', '%2F', '', 'schema']) {
      for (const table of ['orders', 't/1', '', '?#']) {
        expect(tablePath({ server: 1, db, table })).toBe(
          `/servers/1/databases/${enc(db)}/tables/${enc(table)}`,
        )
      }
      await api.databaseScope({ server: 7, db })
      expect(calls.at(-1)).toBe(`/api/servers/7/databases/${enc(db)}`)
      await api.dbOperations({ server: 7, db })
      expect(calls.at(-1)).toBe(`/api/servers/7/databases/${enc(db)}/operations`)
    }
  })

  it('adds the schema segment when the ref has one', async () => {
    stub()
    expect(tablePath({ server: 1, db: 'shop', schema: 'public', table: 'orders' })).toBe(
      '/servers/1/databases/shop/schemas/public/tables/orders',
    )
    await api.databaseScope({ server: 1, db: 'a/b', schema: 'c d' })
    expect(calls.at(-1)).toBe('/api/servers/1/databases/a%2Fb/schemas/c%20d')
    // an empty schema is no schema
    expect(tablePath({ server: 1, db: 'shop', schema: '', table: 'orders' })).toBe(
      '/servers/1/databases/shop/tables/orders',
    )
  })

  it('keys a schema apart and leaves the keys without one alone', () => {
    expect(qk.db({ server: 1, db: 'shop' })).toEqual(['srv', 1, 'db', 'shop'])
    expect(qk.tbl({ server: 1, db: 'shop', table: 'o' })).toEqual(['srv', 1, 'db', 'shop', 'tbl', 'o'])
    expect(qk.tbl({ server: 1, db: 'shop', schema: 'public', table: 'o' })).toEqual([
      'srv',
      1,
      'db',
      'shop',
      'schema',
      'public',
      'tbl',
      'o',
    ])
    expect(qk.dbScope({ server: 1, db: 'shop', schema: '' })).toEqual(['srv', 1, 'db', 'shop', 'scope'])
  })
})
