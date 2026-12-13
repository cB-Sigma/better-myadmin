import { describe, expect, it } from 'vitest'
import {
  type Filter,
  filterFields,
  filterHasRaw,
  filterIssues,
  isFieldPath,
  normaliseFilter,
  taggedCell,
} from '../src/index.ts'

const a: Filter = { field: ['status'], op: '=', value: 'paid' }
const b: Filter = { field: ['total'], op: '>', value: '100' }
const c: Filter = { field: ['address', 'city'], op: 'in', values: ['Pune', 'Delhi'] }
const raw: Filter = { raw: { language: 'sql:mysql', text: '`a` = 1' } }

describe('filterIssues', () => {
  it('accepts well-formed trees', () => {
    for (const f of [
      a,
      c,
      { and: [a, { or: [b, { not: c }] }] },
      { and: [] },
      { or: [] },
      { field: ['x'], op: 'is null' },
    ]) {
      expect(filterIssues(f), JSON.stringify(f)).toEqual([])
    }
    expect(filterIssues({ field: ['_id'], op: '=', value: taggedCell('objectId', '65f0') })).toEqual([])
  })

  it('refuses raw unless allowed, and checks its shape', () => {
    expect(filterIssues(raw)).toEqual([{ path: 'raw', message: 'a raw filter is not allowed here' }])
    expect(filterIssues({ and: [a, raw] })).toEqual([
      { path: 'and[1].raw', message: 'a raw filter is not allowed here' },
    ])
    expect(filterIssues(raw, { allowRaw: true })).toEqual([])
    expect(filterIssues({ raw: 'a = 1' }, { allowRaw: true })).toEqual([
      { path: 'raw', message: 'must be a query with a language and a text' },
    ])
  })

  it('reports where a tree is malformed', () => {
    expect(filterIssues('status = 1')).toEqual([{ path: '(filter)', message: 'must be an object' }])
    expect(filterIssues({})).toEqual([
      { path: '(filter)', message: 'must be exactly one of and, or, not, a field test, a text search, raw' },
    ])
    expect(filterIssues({ and: [a], or: [b] })[0]?.message).toContain('exactly one')
    expect(filterIssues({ and: a })).toEqual([{ path: 'and', message: 'must be a list' }])
    expect(filterIssues({ or: [a, { not: { field: [], op: '' } }] })).toEqual([
      { path: 'or[1].not.field', message: 'must be a non-empty list of names' },
      { path: 'or[1].not.op', message: 'must name an operator' },
    ])
    expect(filterIssues({ field: 'status', op: '=' })[0]?.path).toBe('field')
    expect(filterIssues({ field: ['n'], op: '=', value: 5 })).toEqual([
      { path: 'value', message: 'must be a cell value' },
    ])
    expect(filterIssues({ field: ['n'], op: 'in', values: ['1', 2] })).toEqual([
      { path: 'values', message: 'must be a list of cell values' },
    ])
    expect(filterIssues({ field: ['n'], op: '=', value: '1', values: ['1'] })[0]?.message).toBe(
      'has both value and values',
    )
    expect(filterIssues({ field: ['n'], op: '=', sql: 'x' })).toEqual([
      { path: '(filter)', message: 'unexpected sql' },
    ])
  })

  it('bounds depth and size', () => {
    let deep: Filter = a
    for (let i = 0; i < 40; i++) deep = { not: deep }
    expect(filterIssues(deep).some((i) => i.message === 'nested deeper than 32')).toBe(true)
    expect(filterIssues(deep, { maxDepth: 64 })).toEqual([])
    const wide: Filter = { or: Array.from({ length: 1001 }, () => a) }
    expect(filterIssues(wide).map((i) => i.message)).toEqual(['more than 1000 conditions'])
    expect(filterIssues(wide, { maxNodes: 5000 })).toEqual([])
  })
})

describe('normaliseFilter', () => {
  it('keeps a single test and null as they are', () => {
    expect(normaliseFilter(null)).toBeNull()
    expect(normaliseFilter(a)).toBe(a)
    expect(normaliseFilter(raw)).toBe(raw)
  })
  it('flattens nested groups of the same kind and keeps the order', () => {
    expect(normaliseFilter({ and: [a, { and: [b, { and: [c] }] }] })).toEqual({ and: [a, b, c] })
    expect(normaliseFilter({ or: [{ or: [a, b] }, c] })).toEqual({ or: [a, b, c] })
    expect(normaliseFilter({ and: [a, { or: [b, c] }] })).toEqual({ and: [a, { or: [b, c] }] })
  })
  it('replaces a group of one by its member', () => {
    expect(normaliseFilter({ and: [a] })).toBe(a)
    expect(normaliseFilter({ or: [{ and: [a] }] })).toBe(a)
  })
  it('treats an empty and as true and an empty or as false', () => {
    expect(normaliseFilter({ and: [] })).toBeNull()
    expect(normaliseFilter({ or: [] })).toEqual({ or: [] })
    expect(normaliseFilter({ and: [a, { and: [] }] })).toBe(a)
    expect(normaliseFilter({ or: [a, { and: [] }] })).toBeNull()
    expect(normaliseFilter({ and: [a, { or: [] }] })).toEqual({ or: [] })
    expect(normaliseFilter({ or: [a, { or: [] }] })).toBe(a)
  })
  it('removes double negation and negates the constants', () => {
    expect(normaliseFilter({ not: { not: a } })).toBe(a)
    expect(normaliseFilter({ not: { not: { not: a } } })).toEqual({ not: a })
    expect(normaliseFilter({ not: { and: [] } })).toEqual({ or: [] })
    expect(normaliseFilter({ not: { or: [] } })).toBeNull()
    expect(normaliseFilter({ not: { and: [a] } })).toEqual({ not: a })
  })
  it('is idempotent', () => {
    const messy: Filter = {
      and: [{ and: [] }, { or: [{ or: [a] }, { not: { not: b } }] }, { and: [c, { not: { or: [a, b] } }] }],
    }
    const once = normaliseFilter(messy)
    expect(once).toEqual({ and: [{ or: [a, b] }, c, { not: { or: [a, b] } }] })
    expect(normaliseFilter(once)).toEqual(once)
  })
})

describe('reading a filter', () => {
  it('lists the fields it tests, once each, in order', () => {
    expect(filterFields({ and: [a, { or: [b, { not: c }, a] }] })).toEqual([
      ['status'],
      ['total'],
      ['address', 'city'],
    ])
    expect(filterFields(null)).toEqual([])
    expect(filterFields(raw)).toEqual([])
  })
  it('finds raw nodes anywhere', () => {
    expect(filterHasRaw(null)).toBe(false)
    expect(filterHasRaw({ and: [a, { not: { or: [b, raw] } }] })).toBe(true)
    expect(filterHasRaw({ and: [a, { not: b }] })).toBe(false)
  })
  it('checks field paths', () => {
    expect(isFieldPath(['a', 'b'])).toBe(true)
    for (const bad of [[], [''], ['a', 1], 'a', null]) expect(isFieldPath(bad)).toBe(false)
  })
})
