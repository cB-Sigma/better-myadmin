import { describe, expect, it } from 'vitest'
import {
  type EngineDescriptor,
  type Filter,
  MAX_FILTER_TEXT_FIELDS,
  capabilitySet,
  descriptorIssues,
  filterFields,
  filterHasRaw,
  filterHasText,
  filterIssues,
  isFilterTest,
  isFilterText,
  normaliseFilter,
  searchKindsOf,
} from '../src/index.ts'

/** Interface revision 5: a text search as a filter node, and the kinds a search form offers. */

const text: Filter = { text: 'ada', fields: [['name'], ['address', 'city']] }

describe('a text search in a filter', () => {
  it('is a well-formed filter node', () => {
    expect(filterIssues(text)).toEqual([])
    expect(filterIssues({ and: [text, { field: ['id'], op: 'eq', value: '1' }] })).toEqual([])
    expect(isFilterText(text)).toBe(true)
    expect(isFilterTest(text)).toBe(false)
  })
  it('needs a text and at least one field', () => {
    const messages = (v: unknown) => filterIssues(v).map((i) => `${i.path}: ${i.message}`)
    expect(messages({ text: '', fields: [['a']] })).toEqual(['text: must be a text that is not empty'])
    expect(messages({ text: 7, fields: [['a']] })).toEqual(['text: must be a text that is not empty'])
    expect(messages({ text: 'x', fields: [] })).toEqual(['fields: must be a non-empty list of field paths'])
    expect(messages({ text: 'x' })).toEqual(['fields: must be a non-empty list of field paths'])
    expect(messages({ text: 'x', fields: [['a'], []] })).toEqual([
      'fields: must be a non-empty list of field paths',
    ])
    expect(messages({ text: 'x', fields: [['a']], op: 'eq' })).toEqual(['(filter): unexpected op'])
    expect(
      messages({
        text: 'x',
        fields: Array.from({ length: MAX_FILTER_TEXT_FIELDS + 1 }, (_v, i) => [`f${i}`]),
      }),
    ).toEqual([`fields: must have at most ${MAX_FILTER_TEXT_FIELDS} fields`])
  })
  it('cannot be mixed with another form in one node', () => {
    expect(filterIssues({ text: 'x', fields: [['a']], field: ['a'] })).toHaveLength(1)
  })
  it('is found anywhere, lists its fields and is kept by the simplifier', () => {
    expect(filterHasText(null)).toBe(false)
    expect(filterHasText({ field: ['a'], op: 'isNull' })).toBe(false)
    expect(filterHasText({ or: [{ not: text }] })).toBe(true)
    expect(filterHasRaw(text)).toBe(false)
    expect(filterFields({ and: [{ field: ['name'], op: 'isNull' }, text] })).toEqual([
      ['name'],
      ['address', 'city'],
    ])
    expect(normaliseFilter({ and: [{ and: [] }, { or: [text] }] })).toBe(text)
  })
})

describe('the kinds a search form offers', () => {
  const descriptor: EngineDescriptor = {
    id: 'sample',
    label: 'Sample',
    namespaces: ['database', 'schema'],
    containers: ['table', 'view'],
    searchKinds: ['sequence', 'function', 'procedure', 'type', 'widget'],
    defaultPort: 1,
    connectionSettings: [],
    languages: [{ id: 'sql:sample', label: 'SQL', editor: 'sql-postgresql' }],
    staticCapabilities: [],
  }
  it('are the descriptor’s, as far as the connection has such objects', () => {
    expect(
      searchKindsOf(descriptor, capabilitySet(['objects.sequence', 'objects.routine', 'objects.type'])),
    ).toEqual(['sequence', 'function', 'procedure', 'type', 'widget'])
    // a kind no capability speaks of is offered; one whose capability is off is not
    expect(searchKindsOf(descriptor, capabilitySet(['objects.routine']))).toEqual([
      'function',
      'procedure',
      'widget',
    ])
    expect(searchKindsOf({}, capabilitySet(['objects.routine']))).toEqual([])
  })
  it('are neither record containers nor namespaces, and do not repeat', () => {
    expect(descriptorIssues(descriptor)).toEqual([])
    expect(descriptorIssues({ ...descriptor, searchKinds: ['type', 'type'] })).toEqual(['searchKinds repeat'])
    expect(descriptorIssues({ ...descriptor, searchKinds: ['view'] })).toHaveLength(1)
    expect(descriptorIssues({ ...descriptor, searchKinds: ['schema'] })).toHaveLength(1)
  })
})
