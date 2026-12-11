import type { Cell } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import {
  type Ejson,
  canonical,
  compileFilter,
  fromCell,
  parseRecordId,
  recordId,
  toCell,
} from '../src/index.ts'
import { createCommandLanguage } from '../src/language.ts'
import type { CollectionSchema } from '../src/schema.ts'

const open: CollectionSchema = {
  kind: 'collection',
  provenance: 'inferred',
  closed: false,
  fields: [
    { path: ['qty'], type: 'int', nullable: true, comment: null, native: {} },
    { path: ['name'], type: 'string', nullable: true, comment: null, native: {} },
    { path: ['address', 'city'], type: 'string', nullable: true, comment: null, native: {} },
  ],
  declared: new Set(),
  validator: null,
}

describe('cells and Extended JSON', () => {
  const values: [Ejson, Cell][] = [
    ['text', 'text'],
    [{ $numberInt: '5' }, { t: 'int', v: '5' }],
    [{ $numberLong: '9007199254740993' }, { t: 'long', v: '9007199254740993' }],
    [{ $numberDouble: 'NaN' }, { t: 'double', v: 'NaN' }],
    [{ $numberDecimal: '1.10' }, { t: 'decimal', v: '1.10' }],
    [{ $oid: '507f1f77bcf86cd799439011' }, { t: 'objectId', v: '507f1f77bcf86cd799439011' }],
    [{ $date: { $numberLong: '1709251199123' } }, { t: 'date', v: '2024-02-29T23:59:59.123Z' }],
    [true, { t: 'bool', v: 'true' }],
    [null, null],
    [{ $binary: { base64: 'AAEC', subType: '00' } }, { b64: 'AAEC', bytes: 3 }],
    [{ $regularExpression: { pattern: '^a', options: 'i' } }, { t: 'regex', v: '/^a/i' }],
    [{ $timestamp: { t: 1700000000, i: 1 } }, { t: 'timestamp', v: '1700000000:1' }],
    [{ $minKey: 1 }, { t: 'minKey', v: 'MinKey' }],
    [
      { a: { $numberInt: '1' }, b: ['x', null, { c: true }] },
      {
        map: { a: { t: 'int', v: '1' }, b: { list: ['x', null, { map: { c: { t: 'bool', v: 'true' } } }] } },
      },
    ],
  ]
  it('gives every value a cell that says its type, and reads the cell back as the same value', () => {
    for (const [value, cell] of values) {
      expect(toCell(value)).toEqual(cell)
      expect(fromCell(cell)).toEqual(value)
    }
  })

  it('writes bare text where the reader knows the type, and tags a string where it expects another', () => {
    expect(toCell({ $numberInt: '5' }, 'int')).toBe('5')
    expect(toCell('5', 'int')).toEqual({ t: 'string', v: '5' })
    expect(fromCell('5', 'int')).toEqual({ $numberInt: '5' })
    expect(fromCell('5')).toBe('5')
    expect(() => fromCell('five', 'int')).toThrow()
    expect(() => fromCell({ t: 'objectId', v: 'xyz' })).toThrow()
  })

  it('makes relaxed Extended JSON canonical', () => {
    expect(canonical({ a: 1, b: 1.5, c: { $oid: '507f1f77bcf86cd799439011' }, d: [2] })).toEqual({
      a: { $numberInt: '1' },
      b: { $numberDouble: '1.5' },
      c: { $oid: '507f1f77bcf86cd799439011' },
      d: [{ $numberInt: '2' }],
    })
  })
})

describe('filters', () => {
  it('compiles a tree to a query document with typed values', () => {
    expect(
      compileFilter(
        {
          and: [
            { field: ['qty'], op: 'ge', value: '100' },
            { not: { field: ['address', 'city'], op: 'startsWith', value: 'a.b' } },
          ],
        },
        open,
      ),
    ).toEqual({
      $and: [{ qty: { $gte: { $numberInt: '100' } } }, { $nor: [{ 'address.city': { $regex: '^a\\.b' } }] }],
    })
    // a field nothing describes: bare text is a string, a tagged value its own type
    expect(compileFilter({ field: ['other'], op: 'eq', value: '5' }, open)).toEqual({ other: { $eq: '5' } })
    expect(compileFilter({ field: ['other'], op: 'eq', value: { t: 'int', v: '5' } }, open)).toEqual({
      other: { $eq: { $numberInt: '5' } },
    })
    expect(compileFilter({ or: [] }, open)).toEqual({ $nor: [{}] })
  })

  it('refuses what it cannot address or will not run', () => {
    expect(() => compileFilter({ field: ['a.b'], op: 'eq', value: 'x' }, open)).toThrow()
    expect(() => compileFilter({ field: ['$where'], op: 'eq', value: 'x' }, open)).toThrow()
    expect(() => compileFilter({ field: ['qty'], op: 'contains', value: 'x' }, open)).toThrow()
    expect(() =>
      compileFilter({ raw: { language: 'mongodb:json', text: '{"$where": "true"}' } }, open),
    ).toThrow()
    expect(() =>
      compileFilter({ raw: { language: 'mongodb:json', text: '{"a": {"$function": {}}}' } }, open),
    ).toThrow()
    expect(() => compileFilter({ raw: { language: 'sql:mysql', text: '1=1' } }, open)).toThrow()
  })
})

describe('record identities', () => {
  it('keep the type of the key and refuse a token that was altered', () => {
    const asInt = recordId({ $numberInt: '5' })
    const asText = recordId('5')
    expect(asInt).not.toBe(asText)
    expect(parseRecordId(asInt)).toEqual({ $numberInt: '5' })
    expect(parseRecordId(asText)).toBe('5')
    for (const bad of ['', 'x', `${asInt}!`, asInt.slice(0, 12), asInt.replace('d1.', 'd1.A')]) {
      expect(() => parseRecordId(bad)).toThrow()
    }
  })
})

describe('command language', () => {
  const language = createCommandLanguage(() => 1)
  const s = { scope: { level: 'namespace', path: [{ kind: 'database', name: 'shop' }] } } as never

  it('splits a script into its JSON documents', () => {
    const script = '{"find": "a", "filter": {"x": "}{"}}\n\n{"ping": 1}  {"aggregate": "a", "pipeline": []'
    const parts = language.split(script, s)
    expect(parts.map((p) => p.text)).toEqual([
      '{"find": "a", "filter": {"x": "}{"}}',
      '{"ping": 1}',
      '{"aggregate": "a", "pipeline": []',
    ])
    for (const p of parts) expect(script.slice(p.start, p.end)).toBe(p.text)
  })

  it('classifies a command by its name', () => {
    expect(language.classify('{"find": "orders"}', s)).toMatchObject({
      type: 'find',
      returnsRows: true,
      pageable: true,
      effect: 'read',
      target: {
        server: 1,
        path: [
          { kind: 'database', name: 'shop' },
          { kind: 'collection', name: 'orders' },
        ],
      },
    })
    expect(language.classify('{"insert": "orders", "documents": []}', s).effect).toBe('data')
    expect(language.classify('{"drop": "orders"}', s)).toMatchObject({ effect: 'structure', reloads: true })
    expect(
      language.classify('{"aggregate": "a", "pipeline": [{"$out": "b"}], "cursor": {}}', s),
    ).toMatchObject({
      effect: 'data',
      pageable: false,
    })
    expect(language.classify('not json', s).type).toBe('')
  })

  it('adds a limit, an offset and an order to a find and to a pipeline', () => {
    expect(JSON.parse(language.rewrite('{"find": "a"}', { limit: 25, offset: 50 }, s) as string)).toEqual({
      find: 'a',
      limit: { $numberInt: '25' },
      skip: { $numberInt: '50' },
    })
    expect(
      JSON.parse(
        language.rewrite(
          '{"aggregate": "a", "pipeline": [{"$match": {}}], "cursor": {}}',
          { limit: 5, orderBy: [{ column: 'n', dir: 'desc' }] },
          s,
        ) as string,
      ).pipeline,
    ).toEqual([{ $match: {} }, { $sort: { n: { $numberInt: '-1' } } }, { $limit: { $numberInt: '5' } }])
    expect(language.rewrite('{"insert": "a", "documents": []}', { limit: 5 }, s)).toBeNull()
    expect(language.rewrite('{"ping": 1}', {}, s)).toBe('{"ping": 1}')
  })
})
