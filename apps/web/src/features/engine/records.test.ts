import type { InsertFormField, TypeInfo } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import {
  buildChanges,
  buildFilter,
  emptyBrowseState,
  errorMarks,
  formatBrowseState,
  hexDump,
  initialEntry,
  insertValues,
  listValues,
  nextSort,
  parseBrowseState,
  prettyJson,
  previewText,
} from './records.ts'

const OPS: TypeInfo['operators'] = [
  { op: 'eq', label: '=', operands: 1 },
  { op: 'between', label: 'BETWEEN', operands: 2 },
  { op: 'in', label: 'IN (…)', operands: 'list' },
  { op: 'isNull', label: 'IS NULL', operands: 0 },
]
const ops = (field: string) => (field === 'unknown' ? undefined : OPS)

describe('the browse state in the address', () => {
  it('is empty for the default page', () => {
    expect(formatBrowseState(emptyBrowseState())).toBe('')
    expect(parseBrowseState('')).toEqual(emptyBrowseState())
  })

  it('round-trips page, order and filter, with names that need encoding', () => {
    const state = {
      pos: 50,
      limit: 100,
      sort: [
        { field: 'total', dir: 'desc' as const },
        { field: 'a,b -c', dir: 'asc' as const },
      ],
      match: 'any' as const,
      rows: [{ field: 'Ünï', op: 'between', values: ['1', '2'] }],
    }
    expect(parseBrowseState(formatBrowseState(state))).toEqual(state)
  })

  it('reads what is malformed as the default', () => {
    expect(parseBrowseState('?pos=-3&limit=abc&filter=%7Bnot-json&sort=,')).toEqual(emptyBrowseState())
    expect(parseBrowseState('?filter=[{"field":1},{"field":"a","op":"eq","values":["x"]}]').rows).toEqual([
      { field: 'a', op: 'eq', values: ['x'] },
    ])
    expect(parseBrowseState('?limit=99999999').limit).toBe(25)
  })
})

describe('the order after a click on a heading', () => {
  it('goes ascending, descending, none', () => {
    expect(nextSort([], 'a', false)).toEqual([{ field: 'a', dir: 'asc' }])
    expect(nextSort([{ field: 'a', dir: 'asc' }], 'a', false)).toEqual([{ field: 'a', dir: 'desc' }])
    expect(nextSort([{ field: 'a', dir: 'desc' }], 'a', false)).toEqual([])
    expect(nextSort([{ field: 'a', dir: 'desc' }], 'b', false)).toEqual([{ field: 'b', dir: 'asc' }])
  })

  it('adds to the order with Shift, keeping the place of a column already in it', () => {
    const two = nextSort([{ field: 'a', dir: 'asc' }], 'b', true)
    expect(two).toEqual([
      { field: 'a', dir: 'asc' },
      { field: 'b', dir: 'asc' },
    ])
    expect(nextSort(two, 'a', true)).toEqual([
      { field: 'a', dir: 'desc' },
      { field: 'b', dir: 'asc' },
    ])
    expect(nextSort([{ field: 'a', dir: 'desc' }, ...two.slice(1)], 'a', true)).toEqual([
      { field: 'b', dir: 'asc' },
    ])
  })
})

describe('the filter of the builder', () => {
  it('is nothing without a complete condition', () => {
    expect(buildFilter([], 'all', ops)).toBeNull()
    expect(buildFilter([{ field: 'unknown', op: 'eq', values: ['1'] }], 'all', ops)).toBeNull()
    expect(buildFilter([{ field: 'a', op: 'no-such', values: ['1'] }], 'all', ops)).toBeNull()
    expect(buildFilter([{ field: 'a', op: 'between', values: ['1', ''] }], 'all', ops)).toBeNull()
    expect(buildFilter([{ field: 'a', op: 'in', values: [' , '] }], 'all', ops)).toBeNull()
  })

  it('uses value for one operand and values for two or a list', () => {
    expect(buildFilter([{ field: 'a', op: 'eq', values: [''] }], 'all', ops)).toEqual({
      field: ['a'],
      op: 'eq',
      value: '',
    })
    expect(buildFilter([{ field: 'a', op: 'isNull', values: ['ignored'] }], 'all', ops)).toEqual({
      field: ['a'],
      op: 'isNull',
    })
    expect(
      buildFilter(
        [
          { field: 'a', op: 'between', values: ['1', '9'] },
          { field: 'b', op: 'in', values: ['x, y ,z'] },
        ],
        'all',
        ops,
      ),
    ).toEqual({
      and: [
        { field: ['a'], op: 'between', values: ['1', '9'] },
        { field: ['b'], op: 'in', values: ['x', 'y', 'z'] },
      ],
    })
    expect(
      buildFilter(
        [
          { field: 'a', op: 'eq', values: ['1'] },
          { field: 'a', op: 'eq', values: ['2'] },
        ],
        'any',
        ops,
      ),
    ).toHaveProperty('or')
  })

  it('reads a list one per line when there are lines, so values may hold commas', () => {
    expect(listValues('a, b\nc')).toEqual(['a, b', 'c'])
    expect(listValues('a,b,,c')).toEqual(['a', 'b', 'c'])
  })
})

describe('the change set of the grid', () => {
  it('orders updates, inserts, deletes and remembers where each came from', () => {
    const { changes, origins } = buildChanges({
      updates: new Map([
        [
          'tok1',
          new Map<string, string | null>([
            ['name', 'x'],
            ['email', null],
          ]),
        ],
        ['tok2', new Map()],
      ]),
      inserts: [new Map([['name', 'new']]), new Map()],
      deletes: ['tok9'],
    })
    expect(changes).toEqual([
      {
        op: 'update',
        id: 'tok1',
        set: [
          { field: ['name'], value: 'x' },
          { field: ['email'], value: null },
        ],
      },
      { op: 'insert', values: [{ field: ['name'], value: 'new' }] },
      { op: 'insert', values: [] },
      { op: 'delete', id: 'tok9' },
    ])
    expect(origins).toEqual([
      { kind: 'update', id: 'tok1' },
      { kind: 'insert', index: 0 },
      { kind: 'insert', index: 1 },
      { kind: 'delete', id: 'tok9' },
    ])
  })

  it('does not update a record that is deleted in the same set', () => {
    const { changes } = buildChanges({
      updates: new Map([['t', new Map([['a', '1']])]]),
      inserts: [],
      deletes: ['t'],
    })
    expect(changes).toEqual([{ op: 'delete', id: 't' }])
  })

  it('shows previewed statements with their parameters', () => {
    expect(
      previewText([
        { text: 'UPDATE t SET a = $1 WHERE id = $2;', params: ['x"y', null] },
        { text: 'DELETE FROM t' },
      ]),
    ).toBe('UPDATE t SET a = $1 WHERE id = $2;\n-- $1 = "x\\"y", $2 = NULL\nDELETE FROM t;')
  })
})

describe('the values of the insert form', () => {
  const field = (name: string, o: Partial<InsertFormField> = {}): InsertFormField => ({
    path: [name],
    nativeType: 'text',
    nullable: true,
    default: null,
    identity: null,
    generated: false,
    initial: 'null',
    editable: true,
    ...o,
  })
  const fns: TypeInfo['functions'] = [
    { name: 'md5', takesValue: true },
    { name: 'now()', takesValue: false },
  ]

  it('leaves defaults out, sends NULL and values, and applies functions', () => {
    const fields = [
      field('id', { editable: false, initial: 'default', identity: 'always' }),
      field('a', { initial: 'default', default: "'x'" }),
      field('b'),
      field('c', { initial: 'value', nullable: false }),
      field('d'),
      field('e'),
    ]
    const entries = {
      id: { mode: 'value' as const, text: '7', fn: '' },
      a: initialEntry(fields[1] as InsertFormField),
      b: initialEntry(fields[2] as InsertFormField),
      c: { mode: 'value' as const, text: '', fn: '' },
      d: { mode: 'value' as const, text: 'secret', fn: 'md5' },
      e: { mode: 'value' as const, text: 'ignored', fn: 'now()' },
    }
    expect(insertValues(fields, entries, () => fns)).toEqual([
      { field: ['b'], value: null },
      { field: ['c'], value: '' },
      { field: ['d'], value: 'secret', fn: 'md5' },
      { field: ['e'], value: null, fn: 'now()' },
    ])
  })
})

describe('the marks of a failed run', () => {
  it('cover the word at the place the server named, or the statement when it named none', () => {
    const script = 'select 1;\nselec 2;\nselect * from nowhere'
    expect(
      errorMarks(script, [
        { start: 0, end: 8, error: null },
        { start: 10, end: 17, error: { message: 'syntax error', scriptPosition: 10 } },
        { start: 19, end: 40, error: { message: 'no relation', scriptPosition: null } },
      ]),
    ).toEqual([
      { from: 10, to: 15, message: 'syntax error' },
      { from: 19, to: 40, message: 'no relation' },
    ])
    expect(errorMarks('a ;', [{ start: 0, end: 3, error: { message: 'm', scriptPosition: 2 } }])).toEqual([
      { from: 2, to: 3, message: 'm' },
    ])
    // a line and no offset (a T-SQL batch): the words of that line of the script
    expect(
      errorMarks('SELECT 1\n  SELECT nope\nGO', [
        { start: 0, end: 22, error: { message: 'm', scriptPosition: null, scriptLine: 2 } },
      ]),
    ).toEqual([{ from: 11, to: 22, message: 'm' }])
  })
})

describe('the value viewer', () => {
  it('dumps bytes as offset, hex and text', () => {
    expect(hexDump(btoa('Hello, world!\u0000ÿ12345'))).toBe(
      '00000000  48 65 6c 6c 6f 2c 20 77 6f 72 6c 64 21 00 ff 31  Hello, world!..1\n00000010  32 33 34 35                                      2345',
    )
    expect(hexDump('***')).toBe('')
    expect(hexDump(btoa('x'.repeat(40)), 16).endsWith('\n…')).toBe(true)
  })

  it('indents JSON and leaves what is not JSON alone', () => {
    expect(prettyJson('{"a": [1, 2]}')).toBe('{\n  "a": [\n    1,\n    2\n  ]\n}')
    expect(prettyJson('{"a": [1, 2')).toBe('{"a": [1, 2')
  })
})
