import type { Cell, ColumnMeta, InsertFormField, RelationDescription } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import { prefsTabsOf } from '../preferences/PrefsHeader.tsx'
import { shortcutHelp } from '../shell/hotkeys/shortcuts.ts'
import {
  columnViewKey,
  emptyColumnView,
  moveColumn,
  orderedNames,
  parseColumnView,
  shownNames,
  stepColumn,
  toggleColumn,
} from './columnView.ts'
import {
  columnReferences,
  containerHref,
  foreignHref,
  foreignRows,
  pickedValues,
  pickerFields,
  pickerFilter,
  referenceHref,
  referenceText,
  relationsOfField,
} from './foreign.ts'
import {
  COPY_URL_MAX,
  baseOfRecord,
  changedValues,
  copySelection,
  editTarget,
  entryOfCell,
  formValues,
  insertOf,
} from './recordForm.ts'
import {
  DEFAULT_LIMIT,
  MAX_LIMIT,
  defaultLimitOf,
  emptyBrowseState,
  formatBrowseState,
  pageSizeOf,
  parseBrowseState,
} from './records.ts'
import { cleared, consoleNamespace, historyMessages, nthLast, withRan } from './shell/consoleModel.ts'

const table = (schema: string, name: string) => ({
  server: 1,
  path: [
    { kind: 'database', name: 'db' },
    { kind: 'schema', name: schema },
    { kind: 'table', name },
  ],
})
const rel = (
  fields: string[],
  target: ReturnType<typeof table>,
  targetFields: string[],
): RelationDescription => ({
  name: null,
  fields: fields.map((f) => [f]),
  target,
  targetFields: targetFields.map((f) => [f]),
  onUpdate: null,
  onDelete: null,
  deferrable: null,
})
const single = rel(['customer_id'], table('shop', 'customers'), ['id'])
const pair = rel(['pair_region', 'pair_no'], table('other', 'pairs'), ['region', 'no'])

describe('references in the data pages', () => {
  it('finds the references a field is part of, the ones of fewest fields first', () => {
    const both = rel(['customer_id', 'x'], table('shop', 'cx'), ['a', 'b'])
    expect(relationsOfField([both, single, pair], 'customer_id')).toEqual([single, both])
    expect(relationsOfField([single, pair], 'pair_no')).toEqual([pair])
    expect(relationsOfField([single, pair], 'total')).toEqual([])
  })
  it('reads the text a filter compares with from a cell', () => {
    expect(referenceText('7')).toBe('7')
    expect(referenceText({ t: 'numeric', v: '1.5' } as Cell)).toBe('1.5')
    expect(referenceText(null)).toBeNull()
    expect(referenceText(undefined)).toBeNull()
    expect(referenceText({ b64: 'AA==', bytes: 1 } as Cell)).toBeNull()
  })
  it('links a value to the record it names, by equality on the field of the target', () => {
    const href = foreignHref(single, (f) => (f === 'customer_id' ? '7' : undefined))
    expect(href).toBe(
      `/s/1/db/db/schema/shop/t/customers/browse?filter=${encodeURIComponent('[{"field":"id","op":"eq","values":["7"]}]').replace(/%20/g, '+')}`,
    )
    expect(parseBrowseState(href?.slice(href.indexOf('?')) ?? '').rows).toEqual([
      { field: 'id', op: 'eq', values: ['7'] },
    ])
  })
  it('links a reference of several fields with every pair, into another schema, and not at all with a NULL part', () => {
    const values: Record<string, Cell> = { pair_region: 'north', pair_no: '2' }
    expect(foreignRows(pair, (f) => values[f])).toEqual([
      { field: 'region', op: 'eq', values: ['north'] },
      { field: 'no', op: 'eq', values: ['2'] },
    ])
    expect(foreignHref(pair, (f) => values[f])).toMatch(
      /^\/s\/1\/db\/db\/schema\/other\/t\/pairs\/browse\?filter=/,
    )
    expect(foreignRows(pair, (f) => (f === 'pair_no' ? null : 'north'))).toBeNull()
    expect(foreignHref(pair, () => undefined)).toBeNull()
  })
  it('addresses a target of another container kind by the page word of containers', () => {
    const target = {
      ...table('shop', 'm'),
      path: [...table('shop', 'm').path.slice(0, 2), { kind: 'matview', name: 'm' }],
    }
    expect(containerHref(target)).toBe('/s/1/db/db/schema/shop/t/m')
  })
  const column = (name: string, container: ReturnType<typeof table> | null, field = name): ColumnMeta => ({
    name,
    nativeType: 'integer',
    rep: 'integer',
    nullable: null,
    source: container === null ? null : { container, field },
  })
  it('knows per grid column the reference its values are part of, by where each column comes from', () => {
    const notes = table('shop', 'notes')
    const columns = [
      column('id', notes),
      column('region_alias', notes, 'pair_region'),
      column('pair_no', notes),
      column('computed', null),
      column('customer_id', notes),
    ]
    const refs = columnReferences(columns, () => [pair, single])
    expect(refs.map((r) => r?.relation ?? null)).toEqual([null, pair, pair, null, single])
    const row: Cell[] = ['1', 'south', '1', 'x', '9']
    expect(referenceHref(refs[1] as never, row)).toContain('/schema/other/t/pairs/browse?filter=')
    expect(parseBrowseState(new URL(`http://x${referenceHref(refs[2] as never, row)}`).search).rows).toEqual([
      { field: 'region', op: 'eq', values: ['south'] },
      { field: 'no', op: 'eq', values: ['1'] },
    ])
    expect(referenceHref(refs[4] as never, ['1', 'south', '1', 'x', null])).toBeNull()
  })
  it('does not link a column whose reference lacks a field in the grid, or whose container is not described', () => {
    const notes = table('shop', 'notes')
    expect(columnReferences([column('pair_no', notes)], () => [pair])).toEqual([null])
    expect(columnReferences([column('customer_id', notes)], () => undefined)).toEqual([null])
  })
  it('shows the referenced fields first in the picker, then texts, and never bytes', () => {
    const field = (name: string, rep: string) => ({ path: [name], rep }) as never
    const target = {
      fields: [
        field('title', 'text'),
        field('no', 'integer'),
        field('blob', 'bytes'),
        field('region', 'text'),
        field('n', 'integer'),
      ],
    }
    expect(pickerFields(target, pair)).toEqual(['region', 'no', 'title', 'n'])
    expect(pickerFields(target, pair, 1)).toEqual(['region', 'no'])
  })
  it('asks for a text in the shown fields, and for everything without a text', () => {
    expect(pickerFilter('  nor ', ['region', 'no'])).toEqual({ text: 'nor', fields: [['region'], ['no']] })
    expect(pickerFilter('  ', ['region'])).toBeNull()
    expect(pickerFilter('x', [])).toBeNull()
  })
  it('gives every field of a reference its value from the picked record', () => {
    expect(pickedValues(pair, ['no', 'title', 'region'], ['2', 'Second', 'north'])).toEqual(
      new Map([
        ['pair_region', 'north'],
        ['pair_no', '2'],
      ]),
    )
    expect(pickedValues(pair, ['no', 'title'], ['2', 'Second'])).toBeNull()
  })
})

describe('the columns of a browse grid', () => {
  const names = ['id', 'name', 'email', 'mood']
  it('shows all in their order until arranged', () => {
    expect(shownNames(names, emptyColumnView())).toEqual(names)
    expect(
      columnViewKey(1, [
        { kind: 'database', name: 'a' },
        { kind: 'table', name: 't' },
      ]),
    ).toBe('bma.engine.columns.1.a\u0000t')
  })
  it('hides and shows a column, and keeps the last one shown', () => {
    let view = toggleColumn(names, emptyColumnView(), 'email')
    expect(shownNames(names, view)).toEqual(['id', 'name', 'mood'])
    view = toggleColumn(names, view, 'email')
    expect(shownNames(names, view)).toEqual(names)
    let one = emptyColumnView()
    for (const n of names) one = toggleColumn(names, one, n)
    expect(shownNames(names, one)).toEqual(['mood'])
  })
  it('moves a column before another, to the end, and by one step', () => {
    let view = moveColumn(names, emptyColumnView(), 'mood', 'id')
    expect(orderedNames(names, view)).toEqual(['mood', 'id', 'name', 'email'])
    view = moveColumn(names, view, 'mood', null)
    expect(orderedNames(names, view)).toEqual(['id', 'name', 'email', 'mood'])
    view = stepColumn(names, view, 'name', 1)
    expect(orderedNames(names, view)).toEqual(['id', 'email', 'name', 'mood'])
    expect(stepColumn(names, view, 'id', -1)).toBe(view)
    expect(moveColumn(names, view, 'gone', 'id')).toBe(view)
  })
  it('keeps an arrangement through a changed table: gone columns drop out, new ones join at the end', () => {
    const view = { order: ['email', 'gone', 'id'], hidden: ['gone', 'name'] }
    expect(orderedNames([...names, 'added'], view)).toEqual(['email', 'id', 'name', 'mood', 'added'])
    expect(shownNames([...names, 'added'], view)).toEqual(['email', 'id', 'mood', 'added'])
  })
  it('reads what was stored and nothing else', () => {
    expect(parseColumnView('{"order":["a"],"hidden":["b"]}')).toEqual({ order: ['a'], hidden: ['b'] })
    expect(parseColumnView('{"order":[1],"hidden":"x"}')).toEqual(emptyColumnView())
    expect(parseColumnView('not json')).toEqual(emptyColumnView())
    expect(parseColumnView(null)).toEqual(emptyColumnView())
  })
})

describe('the page size of a browse page', () => {
  it('takes the preference as the size of an address that names none', () => {
    expect(defaultLimitOf(50)).toBe(50)
    expect(defaultLimitOf(0)).toBe(DEFAULT_LIMIT)
    expect(defaultLimitOf('50')).toBe(DEFAULT_LIMIT)
    expect(defaultLimitOf(MAX_LIMIT + 1)).toBe(DEFAULT_LIMIT)
    expect(parseBrowseState('', 50).limit).toBe(50)
    expect(parseBrowseState('?limit=25', 50).limit).toBe(25)
    expect(formatBrowseState({ ...emptyBrowseState(50) }, 50)).toBe('')
    expect(formatBrowseState({ ...emptyBrowseState(25) }, 50)).toBe('?limit=25')
  })
  it('writes Show all as limit=all and reads it back', () => {
    expect(formatBrowseState({ ...emptyBrowseState(), limit: MAX_LIMIT })).toBe('?limit=all')
    expect(parseBrowseState('?limit=all').limit).toBe(MAX_LIMIT)
    expect(parseBrowseState('?limit=nonsense').limit).toBe(DEFAULT_LIMIT)
  })
  it('takes a typed size only when it is one the server takes', () => {
    expect(pageSizeOf(' 37 ')).toBe(37)
    expect(pageSizeOf('0')).toBeNull()
    expect(pageSizeOf('1.5')).toBeNull()
    expect(pageSizeOf('')).toBeNull()
    expect(pageSizeOf(String(MAX_LIMIT + 1))).toBeNull()
  })
})

describe('a record form filled from a record', () => {
  const f = (name: string, over: Partial<InsertFormField> = {}): InsertFormField => ({
    path: [name],
    nativeType: 'text',
    nullable: true,
    default: null,
    identity: null,
    generated: false,
    initial: 'null',
    editable: true,
    ...over,
  })
  const fields = [
    f('id', { identity: 'always', initial: 'default' }),
    f('name', { nullable: false, initial: 'value' }),
    f('note'),
    f('tags'),
    f('total', { generated: true, editable: false, initial: 'default' }),
  ]
  const columns = ['id', 'name', 'note', 'tags', 'total']
  const values: Cell[] = ['7', 'Ann', null, { list: ['a', 'b'] } as Cell, '12']
  const none = () => []
  it('shows a typed value as text, NULL as NULL and leaves what cannot be typed alone', () => {
    expect(entryOfCell(fields[1] as InsertFormField, 'Ann')).toEqual({ mode: 'value', text: 'Ann', fn: '' })
    expect(entryOfCell(fields[2] as InsertFormField, null)).toEqual({ mode: 'null', text: '', fn: '' })
    expect(entryOfCell(fields[3] as InsertFormField, { list: ['a'] } as Cell).mode).toBe('default')
  })
  it('copies every value but the ones the engine numbers or computes', () => {
    const base = baseOfRecord(fields, columns, values, 'copy')
    expect(base.entries.id).toEqual({ mode: 'default', text: '', fn: '' })
    expect(base.cells.has('id')).toBe(false)
    expect(base.cells.has('total')).toBe(false)
    // untouched: the stored cells are written as they are, the list among them
    expect(formValues(fields, base.entries, base, none)).toEqual([
      { field: ['name'], value: 'Ann' },
      { field: ['note'], value: null },
      { field: ['tags'], value: { list: ['a', 'b'] } },
    ])
    // a changed field is written as typed
    const entries = { ...base.entries, name: { mode: 'value' as const, text: 'Bob', fn: '' } }
    expect(formValues(fields, entries, base, none)[0]).toEqual({ field: ['name'], value: 'Bob' })
  })
  it('edits by writing only the fields that changed', () => {
    const base = baseOfRecord(fields, columns, values, 'edit')
    expect(base.entries.id).toEqual({ mode: 'value', text: '7', fn: '' })
    expect(changedValues(fields, base.entries, base, none)).toEqual([])
    const entries = {
      ...base.entries,
      note: { mode: 'value' as const, text: 'hello', fn: '' },
      name: { mode: 'null' as const, text: '', fn: '' },
    }
    expect(changedValues(fields, entries, base, none)).toEqual([
      { field: ['name'], value: null },
      { field: ['note'], value: 'hello' },
    ])
  })
  it('sends an insert with an explicit identity only when such a field was given a value', () => {
    const numbered = [f('id', { identity: 'on-request', initial: 'default' }), f('name')]
    expect(insertOf(numbered, [{ field: ['name'], value: 'x' }])).toEqual({
      op: 'insert',
      values: [{ field: ['name'], value: 'x' }],
    })
    expect(insertOf(numbered, [{ field: ['id'], value: '5' }])).toMatchObject({ explicitIdentity: true })
  })
  it('names a few copied rows in the address and hands many over in memory', () => {
    expect(copySelection.hand(['a.1'])).toBe('?copy=a.1')
    expect(copySelection.read('?copy=a.1')).toEqual(['a.1'])
    const two = copySelection.hand(['a.1', 'b.2'])
    expect(new URLSearchParams(two).getAll('copy')).toEqual(['["a.1","b.2"]'])
    expect(copySelection.read(two)).toEqual(['a.1', 'b.2'])
    expect(copySelection.hand([])).toBe('')
    expect(copySelection.read('?copy=%5Bnot-a-list')).toEqual(['[not-a-list'])
    const many = Array.from({ length: 200 }, (_, i) => `sig${i}.${'x'.repeat(20)}`)
    const search = copySelection.hand(many)
    expect(search).toBe('?copy=selection')
    expect(search.length).toBeLessThan(COPY_URL_MAX)
    expect(copySelection.read(search)).toEqual(many)
    expect(copySelection.read(search)).toEqual(many)
    expect(copySelection.read('')).toEqual([])
    expect(editTarget('?id=a.1')).toBe('a.1')
    expect(editTarget('?id=')).toBeNull()
  })
})

describe('the console drawer of the engine-neutral pages', () => {
  it('runs in the namespace of the page: a table page in the schema it is in', () => {
    expect(consoleNamespace(table('shop', 'orders')).path.map((s) => s.name)).toEqual(['db', 'shop'])
    expect(consoleNamespace({ server: 2, path: [] })).toEqual({ server: 2, path: [] })
  })
  it('starts with the stored history, oldest first, hidden unless asked for', () => {
    const list = historyMessages(
      [
        { text: 'new', at: 2, failed: false },
        { text: 'old', at: 1, failed: true },
      ],
      'db',
      false,
    )
    expect(list.map((m) => m.text)).toEqual(['old', 'new'])
    expect(list.every((m) => m.hidden && m.history && m.state === null)).toBe(true)
    expect(historyMessages([{ text: 'x', at: 1, failed: false }], 'db', true)[0]?.hidden).toBe(false)
  })
  it('gives the waiting line its state when the query page has run it, and adds a line for a run of the page', () => {
    const waiting = {
      id: 'a',
      text: 'select 1',
      database: 'db',
      state: 'pending' as const,
      history: false,
      hidden: false,
      expanded: false,
      at: 1,
    }
    const fresh = { id: 'n', at: 5, expanded: true }
    const done = withRan([waiting], { text: ' select 1 ', database: 'db', failed: true }, fresh)
    expect(done).toHaveLength(1)
    expect(done[0]?.state).toBe('failed')
    const added = withRan(done, { text: 'select 2', database: 'db', failed: false }, fresh)
    expect(added).toHaveLength(2)
    expect(added[1]).toMatchObject({ id: 'n', state: 'successed', expanded: true, text: 'select 2' })
    expect(nthLast(added, 1)).toBe('select 2')
    expect(nthLast(added, 2)).toBe('select 1')
    expect(nthLast(added, 3)).toBeNull()
    expect(cleared(added).map((m) => [m.text, m.hidden])).toEqual([['select 2', true]])
  })
})

describe('the shell on a server of the engine-neutral pages', () => {
  it('offers the Settings pages that set something there', () => {
    const keys = (neutral: boolean, permanent: boolean) => prefsTabsOf(neutral, permanent).map((p) => p.key)
    expect(keys(false, false)).toEqual([
      'manage',
      'two-factor',
      'features',
      'sql',
      'navigation',
      'main-panel',
      'export',
      'import',
    ])
    expect(keys(true, true)).toEqual(['manage', 'two-factor', 'features', 'sql', 'navigation', 'main-panel'])
    expect(keys(true, false)).toEqual(['manage', 'features', 'sql', 'navigation', 'main-panel'])
  })
  it('lists the shortcuts without the ones of the MySQL pages', () => {
    const all = shortcutHelp(false).map((s) => s.action)
    const neutral = shortcutHelp(true).map((s) => s.action)
    expect(all).toContain('New query tab')
    expect(neutral).not.toContain('New query tab')
    expect(neutral).not.toContain('Navigation panel settings')
    expect(neutral).toContain('Toggle the console')
    expect(neutral).toContain('Command palette')
  })
})
