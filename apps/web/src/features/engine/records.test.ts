import { type Cell, type InsertFormField, type TypeInfo, engineError } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import { BYTES_KIND } from '../../lib/engine/grid.ts'
import {
  InvalidEntryError,
  buildChanges,
  buildFilter,
  buildRecordUpdate,
  editsAreStaged,
  emptyBrowseState,
  errorMarks,
  formatBrowseState,
  heldAfterReload,
  heldWithout,
  hexDump,
  initialEntry,
  insertChange,
  insertValues,
  isStaleConflict,
  isVersionConflict,
  listValues,
  nextSort,
  parseBrowseState,
  prettyJson,
  previewText,
  rowKeyOf,
  serialRunner,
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

describe('a record version in the change set', () => {
  it('goes with the update and the delete of a record that has one', () => {
    const { changes } = buildChanges({
      updates: new Map([
        ['a', new Map([['name', 'x']])],
        ['b', new Map([['name', 'y']])],
      ]),
      inserts: [new Map([['name', 'new']])],
      deletes: ['c', 'd'],
      versions: new Map([
        ['a', '0x00000000000007D1'],
        ['c', 'rev-3'],
      ]),
    })
    expect(changes).toEqual([
      { op: 'update', id: 'a', set: [{ field: ['name'], value: 'x' }], version: '0x00000000000007D1' },
      { op: 'update', id: 'b', set: [{ field: ['name'], value: 'y' }] },
      { op: 'insert', values: [{ field: ['name'], value: 'new' }] },
      { op: 'delete', id: 'c', version: 'rev-3' },
      { op: 'delete', id: 'd' },
    ])
  })

  it('is absent for an engine whose records have none', () => {
    const { changes } = buildChanges({
      updates: new Map([['a', new Map([['n', '1']])]]),
      inserts: [],
      deletes: ['b'],
      versions: new Map(),
    })
    expect(changes.every((c) => !('version' in c))).toBe(true)
  })

  it('tells a refusal for the version from any other', () => {
    const versioned = { op: 'update' as const, id: 'a', set: [], version: 'v1' }
    const plain = { op: 'update' as const, id: 'a', set: [] }
    expect(isVersionConflict(versioned, { kind: 'conflict' })).toBe(true)
    expect(isVersionConflict({ op: 'delete', id: 'a', version: 'v1' }, { kind: 'conflict' })).toBe(true)
    // a conflict of a change that carried no version is the server's own (a duplicate, a deadlock)
    expect(isVersionConflict(plain, { kind: 'conflict' })).toBe(false)
    expect(isVersionConflict(versioned, { kind: 'constraint' })).toBe(false)
    expect(isVersionConflict({ op: 'insert', values: [] }, { kind: 'conflict' })).toBe(false)
    expect(isVersionConflict(undefined, { kind: 'conflict' })).toBe(false)
  })

  it('tells a change whose record is no longer what was read, where the engine says so', () => {
    const update = { op: 'update' as const, id: 'a', set: [] }
    const conflict = { kind: 'conflict' as const }
    expect(isStaleConflict(update, { error: conflict, stale: true })).toBe(true)
    expect(isStaleConflict({ op: 'delete', id: 'a' }, { error: conflict, stale: true })).toBe(true)
    // an engine that does not say so keeps its own message on the row
    expect(isStaleConflict(update, { error: conflict })).toBe(false)
    expect(isStaleConflict(update, { error: { kind: 'constraint' }, stale: true })).toBe(false)
    expect(isStaleConflict({ op: 'insert', values: [] }, { error: conflict, stale: true })).toBe(false)
    expect(isStaleConflict(update, { stale: true })).toBe(false)
    expect(isStaleConflict(undefined, { error: conflict, stale: true })).toBe(false)
  })
})

describe('the values of the form by the kind chosen for them', () => {
  const kinds = { tags: ['integer', 'real', 'text'], bytes: 'blob' }
  const field = (name: string): InsertFormField => ({
    path: [name],
    nativeType: 'INTEGER',
    nullable: true,
    default: null,
    identity: null,
    generated: false,
    initial: 'null',
    editable: true,
    valueKinds: kinds,
  })
  const fields = [field('a'), field('b'), field('c'), field('d')]
  const none = () => []

  it('sends plain text unless a kind was chosen, and bytes from their digits', () => {
    const entries = {
      a: { mode: 'value' as const, text: '12', fn: '' },
      b: { mode: 'value' as const, text: '12', fn: '', kind: 'text' },
      c: { mode: 'value' as const, text: 'cafe', fn: '', kind: BYTES_KIND },
      d: { mode: 'null' as const, text: 'ignored', fn: '', kind: 'integer' },
    }
    expect(insertValues(fields, entries, none)).toEqual([
      { field: ['a'], value: '12' },
      { field: ['b'], value: { t: 'text', v: '12' } },
      { field: ['c'], value: { b64: 'yv4=', bytes: 2 } },
      { field: ['d'], value: null },
    ])
  })

  it('takes the kind a field starts as when none was chosen', () => {
    const entries = { a: { mode: 'value' as const, text: '00ff', fn: '' } }
    expect(insertValues(fields, entries, none, () => BYTES_KIND)).toEqual([
      { field: ['a'], value: { b64: 'AP8=', bytes: 2 } },
    ])
  })

  it('refuses bytes that are not hexadecimal digits, naming the field', () => {
    const entries = { c: { mode: 'value' as const, text: 'hello', fn: '', kind: BYTES_KIND } }
    expect(() => insertValues(fields, entries, none)).toThrow(InvalidEntryError)
    try {
      insertValues(fields, entries, none)
    } catch (e) {
      expect((e as InvalidEntryError).field).toBe('c')
    }
  })

  it('gives a function the typed text, whatever kind was chosen', () => {
    const entries = { a: { mode: 'value' as const, text: 'x', fn: 'upper', kind: 'integer' } }
    expect(insertValues(fields, entries, () => [{ name: 'upper', takesValue: true }])).toEqual([
      { field: ['a'], value: 'x', fn: 'upper' },
    ])
  })
})

describe('the insert of the form', () => {
  const field = (name: string, identity: InsertFormField['identity']): InsertFormField => ({
    path: [name],
    nativeType: 'int',
    nullable: false,
    default: null,
    identity,
    generated: false,
    initial: identity === null ? 'value' : 'default',
    editable: true,
  })
  const fields = [field('id', 'on-request'), field('n', null)]
  const none = () => []

  it('is a plain insert while the numbered field is left to the server', () => {
    const entries = {
      id: initialEntry(fields[0] as InsertFormField),
      n: { mode: 'value', text: '5', fn: '' },
    }
    expect(insertChange(fields, entries as never, none)).toEqual({
      op: 'insert',
      values: [{ field: ['n'], value: '5' }],
    })
  })

  it('asks for an explicit identity when the numbered field has a value', () => {
    const entries = {
      id: { mode: 'value', text: '900', fn: '' },
      n: { mode: 'value', text: '5', fn: '' },
    }
    expect(insertChange(fields, entries as never, none)).toEqual({
      op: 'insert',
      values: [
        { field: ['id'], value: '900' },
        { field: ['n'], value: '5' },
      ],
      explicitIdentity: true,
    })
  })

  it('does not for an identity the engine takes a value for anyway', () => {
    const other = [field('id', 'by-default'), field('n', null)]
    const entries = { id: { mode: 'value', text: '900', fn: '' }, n: { mode: 'value', text: '5', fn: '' } }
    expect(insertChange(other, entries as never, none)).not.toHaveProperty('explicitIdentity')
  })
})

describe('the marks of a batch that said its failures in order', () => {
  const script = 'SELECT 1\nGO\nPRINT 1\nSELECT 1/0\nSELECT * FROM nope\nGO 2'
  const at = (line: number) =>
    script
      .split('\n')
      .slice(0, line - 1)
      .join('\n').length + (line > 1 ? 1 : 0)
  it('marks every line a failure names, once', () => {
    const batch = {
      start: at(3),
      end: at(5) + 18,
      error: { message: 'Divide by zero', scriptPosition: null, scriptLine: 4 },
      messages: [
        { kind: 'info', text: '1' },
        { kind: 'error', text: 'Divide by zero', scriptLine: 4 },
        { kind: 'error', text: 'Invalid object name', scriptLine: 5 },
      ],
    }
    // the batch ran twice and failed the same way
    expect(errorMarks(script, [batch, batch])).toEqual([
      { from: at(4), to: at(4) + 10, message: 'Divide by zero' },
      { from: at(5), to: at(5) + 18, message: 'Invalid object name' },
    ])
  })

  it('falls back to the place of the error when no message names a line', () => {
    const batch = {
      start: at(3),
      end: script.length - 5,
      error: { message: 'boom', scriptPosition: null, scriptLine: null },
      messages: [{ kind: 'error', text: 'boom', scriptLine: null }],
    }
    expect(errorMarks(script, [batch])).toEqual([{ from: at(3), to: script.length - 5, message: 'boom' }])
  })
})

describe('when the grid saves an edit (SaveCellsAtOnce)', () => {
  const refused = engineError({
    engine: 'postgresql',
    kind: 'constraint',
    message: 'violates check',
    code: '23514',
  })
  const cells = (o: Record<string, Cell>) => new Map<string, Cell>(Object.entries(o))

  it('collects edits only when the setting is on: the default saves each cell at once', () => {
    expect(editsAreStaged(true)).toBe(true)
    expect(editsAreStaged(false)).toBe(false)
    // not answered yet, or not a boolean: the default
    expect(editsAreStaged(undefined)).toBe(false)
    expect(editsAreStaged('true')).toBe(false)
  })

  it('sends one record alone: its edited cells as one update, with the version it was read in', () => {
    const updates = new Map([
      ['a', cells({ name: 'x', email: null })],
      ['b', cells({ name: 'y' })],
      ['c', cells({})],
    ])
    expect(buildRecordUpdate('a', updates, '0x01')).toEqual({
      changes: [
        {
          op: 'update',
          id: 'a',
          set: [
            { field: ['name'], value: 'x' },
            { field: ['email'], value: null },
          ],
          version: '0x01',
        },
      ],
      origins: [{ kind: 'update', id: 'a' }],
    })
    // no version: the record is changed whatever it is now (none kept, or "save anyway")
    expect(buildRecordUpdate('b', updates).changes).toEqual([
      { op: 'update', id: 'b', set: [{ field: ['name'], value: 'y' }] },
    ])
    // nothing of the record is pending: nothing is sent
    expect(buildRecordUpdate('c', updates).changes).toEqual([])
    expect(buildRecordUpdate('gone', updates).changes).toEqual([])
  })

  it('names the row of a change', () => {
    expect(rowKeyOf({ kind: 'update', id: 'a' })).toBe('id:a')
    expect(rowKeyOf({ kind: 'delete', id: 'a' })).toBe('id:a')
    expect(rowKeyOf({ kind: 'insert', index: 2 })).toBe('new:2')
  })

  const held = {
    updates: new Map([
      ['a', cells({ name: '' })],
      ['b', cells({ qty: '7' })],
      ['c', cells({})],
    ]),
    errors: new Map([
      ['id:a', refused],
      ['id:b', refused],
      ['new:0', refused],
    ]),
    conflicts: { rows: new Set(['id:b']), versioned: new Set(['id:b']), deletes: ['b', 'z'] },
  }

  it('keeps a refused edit on its record when the rows are read again after another row was saved', () => {
    const kept = heldAfterReload(held, new Set(['a', 'x']))
    // a is still shown: its typed value and its error stay. b is gone, with all it held
    expect([...kept.updates.keys()]).toEqual(['a'])
    expect(kept.updates.get('a')?.get('name')).toBe('')
    // a new row is not a record of the page: what the server said of it stays
    expect([...kept.errors.keys()]).toEqual(['id:a', 'new:0'])
    expect(kept.conflicts).toEqual({ rows: new Set(), versioned: new Set(), deletes: [] })
    // every record still there: everything stays, but a row with no edited cell
    const all = heldAfterReload(held, new Set(['a', 'b', 'c', 'z']))
    expect([...all.updates.keys()]).toEqual(['a', 'b'])
    expect(all.errors.size).toBe(3)
    expect(all.conflicts).toEqual({
      rows: new Set(['id:b']),
      versioned: new Set(['id:b']),
      deletes: ['b', 'z'],
    })
  })

  it('lets go of the rows that were stored or given up, and of nothing else', () => {
    const rest = heldWithout(held, new Set(['id:b']))
    expect([...rest.updates.keys()]).toEqual(['a', 'c'])
    expect([...rest.errors.keys()]).toEqual(['id:a', 'new:0'])
    expect(rest.conflicts).toEqual({ rows: new Set(), versioned: new Set(), deletes: ['z'] })
    expect(heldWithout(held, new Set()).updates.size).toBe(3)
    // the given state is not changed
    expect(held.updates.size).toBe(3)
    expect(held.errors.size).toBe(3)
  })

  it('runs saves one at a time, in the order asked, also after one failed', async () => {
    const run = serialRunner()
    const log: string[] = []
    let release: () => void = () => {}
    const first = run(async () => {
      log.push('1 starts')
      await new Promise<void>((resolve) => {
        release = resolve
      })
      log.push('1 ends')
      return 1
    })
    const second = run(async () => {
      log.push('2 starts')
      throw new Error('refused')
    })
    const third = run(async () => {
      log.push('3 starts')
      return 3
    })
    await Promise.resolve()
    await Promise.resolve()
    // the second waits for the first, however long it takes
    expect(log).toEqual(['1 starts'])
    release()
    await expect(first).resolves.toBe(1)
    await expect(second).rejects.toThrow('refused')
    await expect(third).resolves.toBe(3)
    expect(log).toEqual(['1 starts', '1 ends', '2 starts', '3 starts'])
  })
})
