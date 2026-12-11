import { type CellMap, type Filter, type ObjectRef, type RecordData, ref } from '@bettermyadmin/engine-api'
import type { Scope, Session } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MONGO_JSON, createDocumentEngine } from '../src/index.ts'
import { Admin, named, request } from './support.ts'

/**
 * The engine as a document database is used: collections without a declared schema, documents as
 * records, values of any type in any field. This is what the conformance suite has no words for.
 */
const DB = named('documents')
const people: ObjectRef = ref(1, ['database', DB], ['collection', 'people'])
const scope: Scope = { level: 'namespace', path: [{ kind: 'database', name: DB }] }
const { engine, language, bridge } = createDocumentEngine()
const admin = new Admin()
let s: Session

const oid = (n: number) => ({ $oid: n.toString(16).padStart(24, '0') })
const page = { offset: 0, limit: 50 }
const browse = async (filter: Filter | null, sort: { field: string[]; dir: 'asc' | 'desc' }[] = []) =>
  (await engine.data.browse(s, { container: people, filter, sort, page })).records
const doc = (r: RecordData | null | undefined) => (r as RecordData).values as CellMap

beforeAll(async () => {
  await admin.command(DB, { dropDatabase: 1 })
  await admin.command(DB, {
    insert: 'people',
    documents: [
      { _id: oid(1), name: 'Ada', age: 36, address: { city: 'London', zip: 'N1' }, tags: ['a', 'b'] },
      { _id: oid(2), name: 'Bo', age: '36', address: { city: 'Oslo' } },
      { _id: oid(3), name: 'Cy', age: null, tags: [] },
      { _id: 'four', name: 'Di', age: { $numberLong: '9007199254740993' }, note: 'x'.repeat(300) },
      { _id: 5, name: 'Ed' },
    ],
  })
  await admin.command(DB, { create: 'empty' })
  s = await engine.connector.open(request(scope))
})

afterAll(async () => {
  await admin.command(DB, { dropDatabase: 1 })
  await admin.stop()
  await engine.connector.closeAll()
})

describe('a collection without a schema', () => {
  it('is described from a sample: nested fields, mixed types, how often a field is present', async () => {
    const d = await engine.catalog.describe(s, people)
    expect(d.provenance).toBe('inferred')
    const field = (...path: string[]) => d.fields.find((f) => JSON.stringify(f.path) === JSON.stringify(path))
    expect(d.fields[0]?.path).toEqual(['_id'])
    expect(field('_id')?.nativeType).toBe('mixed')
    expect(field('name')).toMatchObject({ nativeType: 'string', nullable: false })
    expect(field('age')).toMatchObject({ nativeType: 'mixed', nullable: true })
    expect(field('age')?.native.types).toEqual({ int: 1, string: 1, null: 1, long: 1 })
    expect(field('address', 'city')).toMatchObject({ nativeType: 'string', rep: 'text' })
    expect(field('address', 'zip')?.nullable).toBe(true)
    expect(field('tags')?.rep).toBe('array')
    expect(d.keys).toEqual([{ name: '_id_', primary: true, fields: [['_id']] }])
    expect(
      (await engine.catalog.describe(s, ref(1, ['database', DB], ['collection', 'empty']))).provenance,
    ).toBe('none')
  })

  it('gives each record as its document, every value with its type', async () => {
    const p = await engine.data.browse(s, {
      container: people,
      filter: null,
      sort: [{ field: ['name'], dir: 'asc' }],
      page,
    })
    expect(p.columns).toBeNull()
    expect(doc(p.records[0])).toEqual({
      _id: { t: 'objectId', v: '000000000000000000000001' },
      name: 'Ada',
      age: { t: 'int', v: '36' },
      address: { map: { city: 'London', zip: 'N1' } },
      tags: { list: ['a', 'b'] },
    })
    // a field the document does not have is absent, not null
    expect(Object.keys(doc(p.records[4]))).toEqual(['_id', 'name'])
    expect(doc(p.records[2]).age).toBeNull()
    expect(p.count).toEqual({ value: 5, quality: 'exact' })
  })

  it('tells the number 36 from the text "36", and keys of different types apart', async () => {
    const names = async (filter: Filter) =>
      (await browse(filter, [{ field: ['name'], dir: 'asc' }])).map((r) => doc(r).name)
    expect(await names({ field: ['age'], op: 'eq', value: { t: 'int', v: '36' } })).toEqual(['Ada'])
    expect(await names({ field: ['age'], op: 'eq', value: '36' })).toEqual(['Bo'])
    expect(await names({ field: ['age'], op: 'gt', value: { t: 'int', v: '35' } })).toEqual(['Ada', 'Di'])
    expect(await names({ field: ['address', 'city'], op: 'startsWith', value: 'O' })).toEqual(['Bo'])
    // bare text against an array field would be read as an array; an element needs its type said
    expect(await names({ field: ['tags'], op: 'eq', value: { t: 'string', v: 'a' } })).toEqual(['Ada'])
    // null or absent, and absent alone
    expect(await names({ field: ['age'], op: 'isNull' })).toEqual(['Cy', 'Ed'])
    expect(await names({ field: ['age'], op: 'notExists' })).toEqual(['Ed'])
    // a field no document has is a legal question with an empty answer
    expect(await names({ field: ['no_such_field'], op: 'eq', value: 'x' })).toEqual([])
    const ids = (await browse(null)).map((r) => r.id)
    expect(new Set(ids).size).toBe(5)
    const four = await browse({ field: ['_id'], op: 'eq', value: 'four' })
    expect(doc(await engine.data.get(s, people, four[0]?.id as string)).name).toBe('Di')
  })

  it('sorts by a nested field and cuts long text inside a document', async () => {
    const sorted = await browse({ field: ['address', 'city'], op: 'exists' }, [
      { field: ['address', 'city'], dir: 'desc' },
    ])
    expect(sorted.map((r) => doc(r).name)).toEqual(['Bo', 'Ada'])
    const p = await engine.data.browse(s, {
      container: people,
      filter: { field: ['name'], op: 'eq', value: 'Di' },
      sort: [],
      page,
      truncate: 10,
    })
    expect(p.records[0]?.truncated).toEqual([['note']])
    expect(doc(p.records[0]).note).toBe('xxxxxxxxxx')
  })
})

describe('changing documents', () => {
  it('sets and removes nested fields, replaces a document, and keeps its identity throughout', async () => {
    const [bo] = await browse({ field: ['name'], op: 'eq', value: 'Bo' })
    const id = bo?.id as string
    const res = await engine.data.apply(
      s,
      {
        container: people,
        changes: [
          {
            op: 'update',
            id,
            set: [
              { field: ['address', 'zip'], value: '0150' },
              { field: ['age'], value: { t: 'int', v: '37' } },
              { field: ['joined'], value: null, fn: 'now()' },
            ],
            unset: [['address', 'city']],
          },
        ],
      },
      { returning: true },
    )
    expect(res.results[0]?.error).toBeUndefined()
    expect(res.results[0]?.id).toBe(id)
    const after = doc(res.results[0]?.record)
    expect(after.address).toEqual({ map: { zip: '0150' } })
    expect(after.age).toEqual({ t: 'int', v: '37' })
    expect((after.joined as { t: string }).t).toBe('date')
    expect(JSON.parse(res.executed[0]?.text ?? '{}').updates[0].u.$unset).toEqual({ 'address.city': '' })

    const replaced = await engine.data.apply(s, {
      container: people,
      changes: [{ op: 'replace', id, record: { name: 'Bo', tags: { list: [{ t: 'int', v: '1' }] } } }],
    })
    expect(replaced.results[0]?.error).toBeUndefined()
    expect(doc(await engine.data.get(s, people, id))).toEqual({
      _id: { t: 'objectId', v: '000000000000000000000002' },
      name: 'Bo',
      tags: { list: [{ t: 'int', v: '1' }] },
    })
  })

  it('inserts a document with a new field and gives it an identity; reports a conflict for one that is gone', async () => {
    const res = await engine.data.apply(s, {
      container: people,
      changes: [
        {
          op: 'insert',
          values: [
            { field: ['name'], value: 'Flo' },
            { field: ['pets', 'cat'], value: { t: 'bool', v: 'true' } },
          ],
        },
      ],
    })
    const id = res.results[0]?.id as string
    expect(doc(await engine.data.get(s, people, id)).pets).toEqual({ map: { cat: { t: 'bool', v: 'true' } } })
    await engine.data.apply(s, { container: people, changes: [{ op: 'delete', id }] })
    const gone = await engine.data.apply(s, {
      container: people,
      changes: [{ op: 'update', id, set: [{ field: ['name'], value: 'x' }] }],
    })
    expect(gone.results[0]?.error?.kind).toBe('conflict')
    const immutable = await engine.data.apply(s, {
      container: people,
      changes: [
        {
          op: 'update',
          id: (await browse({ field: ['name'], op: 'eq', value: 'Ada' }))[0]?.id as string,
          set: [{ field: ['_id'], value: 'other' }],
        },
      ],
    })
    expect(immutable.results[0]?.error?.kind).toBe('constraint')
  })
})

describe('the console', () => {
  const run = async (text: string) => {
    const out = []
    for await (const item of s.execute({ language: MONGO_JSON, text })) out.push(item)
    return out
  }

  it('runs a command and yields documents; a write yields how many it changed', async () => {
    const found = await run(
      '{"find": "people", "filter": {"name": "Ada"}, "projection": {"_id": 0, "name": 1, "age": 1}}',
    )
    expect(found.map((i) => i.kind)).toEqual(['documents', 'done'])
    expect(found[0]).toEqual({ kind: 'documents', documents: [{ name: 'Ada', age: { t: 'int', v: '36' } }] })
    const grouped = await run(
      '{"aggregate": "people", "pipeline": [{"$group": {"_id": null, "n": {"$sum": 1}}}], "cursor": {}}',
    )
    expect(grouped[0]).toMatchObject({ documents: [{ _id: null, n: { t: 'int', v: '5' } }] })
    const written = await run(
      '{"update": "people", "updates": [{"q": {"name": "Ed"}, "u": {"$set": {"age": 1}}}]}',
    )
    expect(written).toMatchObject([{ kind: 'done', affected: 1 }])
    const stats = await run('{"ping": 1}')
    expect(stats.map((i) => i.kind)).toEqual(['documents', 'done'])
    const unknown = await run('{"noSuchCommand": 1}')
    expect(unknown[0]).toMatchObject({ kind: 'error', error: { kind: 'syntax' } })
  })

  it('pages a result with the rewrite of the language port, which the engine cannot register', async () => {
    expect(engine.feature('sqlLanguage')).toBeNull()
    const text = language.rewrite(
      '{"find": "people", "filter": {}}',
      { limit: 2, orderBy: [{ column: 'name', dir: 'desc' }] },
      s,
    ) as string
    const out = await run(text)
    expect(out[0]).toMatchObject({ documents: [{ name: 'Ed' }, { name: 'Di' }] })
    const d = await engine.catalog.describe(s, people)
    expect(
      JSON.parse(await language.compileFilter({ field: ['name'], op: 'eq', value: 'Ada' }, d, s)),
    ).toEqual({ name: { $eq: 'Ada' } })
  })
})

describe('the bridge', () => {
  it('answers out of order and costs little per round trip', async () => {
    const n = 300
    const started = performance.now()
    for (let i = 0; i < n; i++) await bridge.call('ping')
    const serial = (performance.now() - started) / n
    const burst = performance.now()
    await Promise.all(Array.from({ length: n }, () => bridge.call('ping')))
    const parallel = (performance.now() - burst) / n
    console.info(
      `[spike] bridge round trip: ${serial.toFixed(3)} ms one at a time, ${parallel.toFixed(3)} ms each in a burst of ${n}`,
    )
    expect(serial).toBeLessThan(5)
  })
})
