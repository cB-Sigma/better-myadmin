import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { LocalSharedStore, containerKey, containerNames } from '../src/local-shared.ts'
import { LocalMetadataStore } from '../src/sqlite-driver.ts'

/**
 * The part of the local store that describes databases (central columns, transformations,
 * tracking) for servers without a phpMyAdmin configuration storage.
 */
const stores: LocalMetadataStore[] = []
function open(file = ':memory:'): LocalMetadataStore {
  const st = new LocalMetadataStore(file)
  stores.push(st)
  return st
}
afterEach(() => {
  for (const st of stores.splice(0)) st.close()
})

const col = (name: string, type = 'integer') => ({
  name,
  type,
  nullable: false,
  default: null,
  collation: '',
  extra: '',
})
const ORDERS = containerKey(['public', 'orders'])

describe('container keys', () => {
  it('round-trip the names, whatever they hold', () => {
    const names = ['we"ird', 'a,b]']
    expect(containerNames(containerKey(names))).toEqual(names)
    expect(containerNames('not json')).toEqual([])
  })
})

describe('central columns', () => {
  it('adds once, reports what was there, lists by name with a filter and paging', () => {
    const s = open().shared(1)
    expect(s.addCentralColumns('shop', [col('id'), col('name', 'text'), col('id')])).toEqual({
      added: ['id', 'name'],
      existing: [],
    })
    expect(s.addCentralColumns('shop', [col('id', 'bigint'), col('price', 'numeric(10,2)')])).toEqual({
      added: ['price'],
      existing: ['id'],
    })
    // the column that was there is left as it was
    expect(s.centralColumn('shop', 'id')?.type).toBe('integer')
    expect(s.centralColumns('shop').columns.map((c) => c.name)).toEqual(['id', 'name', 'price'])
    expect(s.centralColumns('shop', { filter: 'i' }).columns.map((c) => c.name)).toEqual(['id', 'price'])
    expect(s.centralColumns('shop', { pos: 1, limit: 1 })).toMatchObject({
      total: 3,
      columns: [{ name: 'name' }],
    })
  })

  it('a filter is the text itself: wildcards are not', () => {
    const s = open().shared(1)
    s.addCentralColumns('shop', [col('a_b'), col('axb'), col('100%')])
    expect(s.centralColumns('shop', { filter: '_' }).columns.map((c) => c.name)).toEqual(['a_b'])
    expect(s.centralColumns('shop', { filter: '%' }).columns.map((c) => c.name)).toEqual(['100%'])
  })

  it('updates and renames, refusing a name that is taken', () => {
    const s = open().shared(1)
    s.addCentralColumns('shop', [col('id'), col('name')])
    expect(s.updateCentralColumn('shop', 'id', { ...col('id', 'bigint'), nullable: true })).toBe('ok')
    expect(s.centralColumn('shop', 'id')).toMatchObject({ type: 'bigint', nullable: true })
    expect(s.updateCentralColumn('shop', 'id', col('name'))).toBe('taken')
    expect(s.updateCentralColumn('shop', 'gone', col('x'))).toBe('missing')
    expect(s.updateCentralColumn('shop', 'id', col('ident'))).toBe('ok')
    expect(s.deleteCentralColumns('shop', ['ident', 'nothing'])).toEqual(['ident'])
    expect(s.centralColumns('shop').total).toBe(1)
  })

  it('belongs to one server and one database', () => {
    const st = open()
    st.shared(1).addCentralColumns('shop', [col('id')])
    expect(st.shared(2).centralColumns('shop').total).toBe(0)
    expect(st.shared(1).centralColumns('other').total).toBe(0)
  })
})

describe('transformations', () => {
  const T = {
    mimetype: 'text/plain',
    transformation: 'Output/Text_Plain_Json',
    transformationOptions: '',
    inputTransformation: '',
    inputTransformationOptions: '',
  }

  it('stores per column, removes a column that has nothing set, prunes dropped columns', () => {
    const s = open().shared(1)
    s.setTransformation('shop', ORDERS, 'doc', T)
    s.setTransformation('shop', ORDERS, 'note', { ...T, transformation: 'Text_Plain_Substring' })
    expect(Object.keys(s.transformations('shop', ORDERS))).toEqual(['doc', 'note'])
    s.setTransformation('shop', ORDERS, 'doc', {
      mimetype: '',
      transformation: '',
      transformationOptions: '',
      inputTransformation: '',
      inputTransformationOptions: '',
    })
    expect(Object.keys(s.transformations('shop', ORDERS))).toEqual(['note'])
    s.pruneTransformations('shop', ORDERS, ['id'])
    expect(s.transformations('shop', ORDERS)).toEqual({})
  })

  it('a table of the same name in another schema has its own', () => {
    const s = open().shared(1)
    s.setTransformation('shop', ORDERS, 'doc', T)
    expect(s.transformations('shop', containerKey(['audit', 'orders']))).toEqual({})
  })
})

describe('tracking', () => {
  let tick = 0
  const clock = () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++))
  const fresh = () => {
    tick = 0
    return new LocalSharedStore(open(), 1, clock)
  }
  const v = { structure: true, data: true, snapshot: '{}', definition: 'CREATE TABLE …', user: 'ann' }

  it('numbers versions from 1 and records into the newest while it is active', () => {
    const s = fresh()
    expect(s.tracksAnything('shop')).toBe(false)
    expect(s.createTrackingVersion('shop', ORDERS, v)).toBe(1)
    expect(s.tracksAnything('shop')).toBe(true)
    const e = { kind: 'data' as const, username: 'bob', operation: 'INSERT', statement: 'INSERT …' }
    expect(s.recordTracked('shop', ORDERS, e)).toBe(1)
    expect(s.createTrackingVersion('shop', ORDERS, v)).toBe(2)
    expect(s.recordTracked('shop', ORDERS, { ...e, params: '["1"]' })).toBe(2)
    expect(s.trackingEntries('shop', ORDERS, 1)).toHaveLength(1)
    expect(s.trackingEntries('shop', ORDERS, 2)).toMatchObject([{ params: '["1"]', username: 'bob' }])
    // the newest version decides: switched off, nothing is recorded although version 1 is active
    expect(s.setTrackingActive('shop', ORDERS, 2, false)).toBe(true)
    expect(s.recordTracked('shop', ORDERS, e)).toBeNull()
    expect(s.trackingHead('shop', ORDERS)).toBeNull()
    expect(s.setTrackingActive('shop', ORDERS, 9, false)).toBe(false)
  })

  it('records only the kinds the version was made for', () => {
    const s = fresh()
    s.createTrackingVersion('shop', ORDERS, { ...v, data: false })
    expect(
      s.recordTracked('shop', ORDERS, { kind: 'data', username: 'a', operation: 'UPDATE', statement: 'x' }),
    ).toBeNull()
    expect(
      s.recordTracked('shop', ORDERS, {
        kind: 'structure',
        username: 'a',
        operation: 'ALTER TABLE',
        statement: 'y',
      }),
    ).toBe(1)
  })

  it('a record moves the version’s time of change', () => {
    const s = fresh()
    s.createTrackingVersion('shop', ORDERS, v)
    const before = s.trackingVersions('shop', ORDERS)[0]
    s.recordTracked('shop', ORDERS, { kind: 'data', username: 'a', operation: 'DELETE', statement: 'x' })
    const after = s.trackingVersions('shop', ORDERS)[0]
    expect(before?.updatedAt).toBe(before?.createdAt)
    expect(after?.updatedAt).not.toBe(after?.createdAt)
  })

  it('filters the report by kind, time and user; deletes one entry', () => {
    const s = fresh()
    s.createTrackingVersion('shop', ORDERS, v) // 00:00:00
    const add = (kind: 'structure' | 'data', username: string) =>
      s.recordTracked('shop', ORDERS, { kind, username, operation: 'X', statement: `${kind} by ${username}` })
    add('data', 'ann') // :01 (entry), :02 (version)
    add('structure', 'bob') // :03
    add('data', 'bob') // :05
    const all = s.trackingEntries('shop', ORDERS, 1)
    expect(all.map((e) => e.statement)).toEqual(['data by ann', 'structure by bob', 'data by bob'])
    expect(s.trackingEntries('shop', ORDERS, 1, { kind: 'data' })).toHaveLength(2)
    expect(s.trackingEntries('shop', ORDERS, 1, { users: ['bob'] })).toHaveLength(2)
    expect(s.trackingEntries('shop', ORDERS, 1, { users: ['*'] })).toHaveLength(3)
    expect(
      s.trackingEntries('shop', ORDERS, 1, { from: all[1]?.at as string, to: all[1]?.at as string }),
    ).toMatchObject([{ statement: 'structure by bob' }])
    expect(s.deleteTrackingEntry('shop', ORDERS, 1, all[0]?.id as number)).toBe(true)
    expect(s.deleteTrackingEntry('shop', ORDERS, 1, all[0]?.id as number)).toBe(false)
    expect(s.trackingEntries('shop', ORDERS, 1)).toHaveLength(2)
  })

  it('lists the newest version of each tracked container; deleting a version takes its log', () => {
    const s = fresh()
    const items = containerKey(['public', 'items'])
    s.createTrackingVersion('shop', ORDERS, v)
    s.createTrackingVersion('shop', ORDERS, v)
    s.createTrackingVersion('shop', items, v)
    s.setTrackingActive('shop', items, 1, false)
    expect(s.trackedContainers('shop')).toMatchObject([
      { names: ['public', 'items'], version: 1, active: false },
      { names: ['public', 'orders'], version: 2, active: true },
    ])
    s.recordTracked('shop', ORDERS, { kind: 'data', username: 'a', operation: 'X', statement: 'x' })
    expect(s.deleteTracking('shop', ORDERS, 2)).toBe(1)
    expect(s.trackingEntries('shop', ORDERS, 2)).toEqual([])
    expect(s.trackingVersions('shop', ORDERS).map((x) => x.version)).toEqual([1])
    expect(s.deleteTracking('shop', ORDERS)).toBe(1)
    expect(s.trackedContainers('shop').map((x) => x.names[1])).toEqual(['items'])
  })

  it('keeps the snapshot and the definition a version was created with', () => {
    const s = fresh()
    s.createTrackingVersion('shop', ORDERS, {
      ...v,
      snapshot: '{"fields":[]}',
      definition: 'CREATE TABLE o ()',
    })
    expect(s.trackingVersion('shop', ORDERS, 1)).toMatchObject({
      snapshot: '{"fields":[]}',
      definition: 'CREATE TABLE o ()',
      createdBy: 'ann',
    })
    expect(s.trackingVersion('shop', ORDERS, 2)).toBeNull()
  })
})

describe('the file', () => {
  it('survives a restart: another process opening the same file reads what was written', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bma-shared-'))
    try {
      const file = join(dir, 'local-metadata.sqlite')
      const first = new LocalMetadataStore(file)
      first.shared(3).addCentralColumns('shop', [col('id')])
      first.shared(3).createTrackingVersion('shop', ORDERS, {
        structure: true,
        data: false,
        snapshot: '',
        definition: '',
        user: 'ann',
      })
      first.close()
      const second = open(file)
      expect(second.shared(3).centralColumns('shop').total).toBe(1)
      expect(second.shared(3).trackingHead('shop', ORDERS)).toMatchObject({ version: 1, data: false })
    } finally {
      for (const st of stores.splice(0)) st.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
