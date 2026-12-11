import type { PropertySpec } from '@bettermyadmin/engine-api'
import type { ObjectKindSpec } from '@bettermyadmin/engine-api/server'
import { describe, expect, it } from 'vitest'
import { buildChange, hasChanges } from '../objects/model.ts'
import {
  blankRow,
  classSummary,
  cleanRows,
  isDestructive,
  itemFields,
  parsePlan,
  parseStatement,
  recordsCell,
  rowsIncomplete,
  rowsOf,
  splitFields,
} from './plan.ts'
import { identityArguments, newObjectName } from './workarounds.ts'

const COLUMN: PropertySpec[] = [
  { name: 'name', label: 'Name', type: 'text', required: true },
  { name: 'was', label: 'Current name', type: 'text', on: ['alter'] },
  { name: 'type', label: 'Type', type: 'type', required: true },
  { name: 'collation', label: 'Collation', type: 'text' },
  { name: 'notNull', label: 'Not null', type: 'boolean', default: 'false' },
  { name: 'default', label: 'Default', type: 'expression' },
  { name: 'identity', label: 'Identity', type: 'select', default: '' },
  { name: 'using', label: 'Convert with', type: 'expression', on: ['alter'] },
  { name: 'comment', label: 'Comment', type: 'textarea' },
]
const TABLE: ObjectKindSpec = {
  kind: 'table',
  label: 'Table',
  parentKinds: ['schema'],
  actions: ['create', 'alter', 'rename', 'drop'],
  properties: [
    { name: 'name', label: 'Name', type: 'text', required: true },
    { name: 'columns', label: 'Columns', type: 'list', item: COLUMN },
    { name: 'comment', label: 'Comment', type: 'textarea' },
  ],
}
const schema = {
  server: 1,
  path: [
    { kind: 'database', name: 'd' },
    { kind: 'schema', name: 's' },
  ],
}

describe('the statements of a planned change', () => {
  it('reads the classes and the explanation above a statement', () => {
    const p = parseStatement(
      '-- [rewrite, long-lock] Every row is converted.\nALTER TABLE t ALTER COLUMN a TYPE bigint;',
    )
    expect(p.classed).toBe(true)
    expect(p.step).toEqual({
      classes: ['rewrite', 'long-lock'],
      note: 'Every row is converted.',
      sql: 'ALTER TABLE t ALTER COLUMN a TYPE bigint;',
    })
  })

  it('keeps the notes that stand above the first statement, and an explanation of several lines', () => {
    const plan = parsePlan([
      {
        text: '-- Note: New columns come last.\n-- Note: Second.\n-- [metadata] One\n-- two\nALTER TABLE t ADD COLUMN c int;',
      },
      { text: '-- [destructive] The values are lost.\nALTER TABLE t DROP COLUMN b;' },
    ])
    expect(plan.warnings).toEqual(['New columns come last.', 'Second.'])
    expect(plan.steps[0]?.note).toBe('One\ntwo')
    expect(plan.steps.map((s) => s.sql)).toEqual([
      'ALTER TABLE t ADD COLUMN c int;',
      'ALTER TABLE t DROP COLUMN b;',
    ])
    expect(plan.classed).toBe(true)
    expect(isDestructive(plan)).toBe(true)
    expect(classSummary(plan)).toEqual(['destructive', 'metadata'])
  })

  it('a preview without classes is a plan of plain statements, its comments left alone', () => {
    const plan = parsePlan([
      { text: '-- a comment of the statement\nCREATE SCHEMA s' },
      { text: 'DROP SCHEMA x' },
    ])
    expect(plan.classed).toBe(false)
    expect(plan.steps[0]?.sql).toBe('-- a comment of the statement\nCREATE SCHEMA s')
    expect(isDestructive(plan)).toBe(false)
  })

  it('a statement without classes among classed ones has none', () => {
    const plan = parsePlan([{ text: '-- [metadata] ok\nSELECT 1;' }, { text: 'SELECT 2;' }])
    expect(plan.steps[1]).toEqual({ classes: [], note: '', sql: 'SELECT 2;' })
  })

  it('a class the page does not know is kept and summarised after the known ones', () => {
    const plan = parsePlan([{ text: '-- [odd, scan] x\nSELECT 1;' }])
    expect(classSummary(plan)).toEqual(['scan', 'odd'])
  })
})

describe('a list of records in a form', () => {
  it('reads records out of a list value and writes them back', () => {
    const cell = recordsCell([{ name: 'a', type: 'int' }])
    expect(rowsOf(cell)).toEqual([{ name: 'a', type: 'int' }])
    expect(rowsOf(null)).toEqual([])
    expect(rowsOf('text')).toEqual([])
    expect(rowsOf({ list: ['x'] })).toEqual([{}])
  })

  it('shows the alter-only fields only when altering, and never the carried name', () => {
    expect(itemFields(COLUMN, 'create').map((s) => s.name)).not.toContain('using')
    expect(itemFields(COLUMN, 'alter').map((s) => s.name)).toContain('using')
    expect(itemFields(COLUMN, 'alter').map((s) => s.name)).not.toContain('was')
  })

  it('puts the first short fields in the row and the rest below it', () => {
    const { main, more } = splitFields(itemFields(COLUMN, 'create'))
    expect(main.map((s) => s.name)).toEqual(['name', 'type', 'collation', 'notNull', 'default'])
    expect(more.map((s) => s.name)).toEqual(['identity', 'comment'])
  })

  it('a new record has the defaults; one nothing was typed into is no record', () => {
    expect(blankRow(COLUMN)).toEqual({ notNull: 'false', identity: '' })
    const rows = [blankRow(COLUMN), { ...blankRow(COLUMN), name: 'a', type: 'int', default: '' }]
    expect(cleanRows(COLUMN, rows)).toEqual([
      { notNull: 'false', identity: null, name: 'a', type: 'int', default: null },
    ])
  })

  it('a record with a required field empty is incomplete; an untouched one is not', () => {
    expect(rowsIncomplete(COLUMN, [blankRow(COLUMN)])).toBe(false)
    expect(rowsIncomplete(COLUMN, [{ name: 'a' }])).toBe(true)
    expect(rowsIncomplete(COLUMN, [{ name: 'a', type: 'int' }])).toBe(false)
  })
})

describe('the change of an object with records', () => {
  it('creating sends the filled records only', () => {
    const c = buildChange(TABLE, schema, null, {
      name: 't',
      columns: recordsCell([{ name: 'id', type: 'int', notNull: 'true' }, blankRow(COLUMN)]),
    })
    expect(c.before).toBeNull()
    expect(c.ref.path.at(-1)).toEqual({ kind: 'table', name: 't' })
    expect(rowsOf(c.after.values.columns)).toEqual([{ name: 'id', type: 'int', notNull: 'true' }])
  })

  it('altering keeps the name a record had, so a new name is a rename', () => {
    const ref = { server: 1, path: [...schema.path, { kind: 'table', name: 't' }] }
    const properties = {
      kind: 'table',
      values: {
        name: 't',
        columns: recordsCell([
          { name: 'a', was: 'a', type: 'int', notNull: 'false', default: null, identity: '' },
        ]),
        comment: null,
      },
    }
    const same = buildChange(TABLE, schema, { ref, properties }, { ...properties.values })
    expect(hasChanges(properties, same.after)).toBe(false)
    const renamed = buildChange(
      TABLE,
      schema,
      { ref, properties },
      {
        ...properties.values,
        columns: recordsCell([
          { name: 'b', was: 'a', type: 'int', notNull: 'false', default: '', identity: '' },
        ]),
      },
    )
    expect(hasChanges(properties, renamed.after)).toBe(true)
    expect(rowsOf(renamed.after.values.columns)[0]).toMatchObject({ name: 'b', was: 'a' })
  })
})

describe('the reference of a new routine', () => {
  it('names the arguments without their defaults', () => {
    expect(identityArguments('CREATE FUNCTION s.f(n integer) RETURNS integer AS $$ select 1 $$')).toBe(
      'n integer',
    )
    expect(
      identityArguments("CREATE FUNCTION f(a text DEFAULT 'x,y', b numeric(10,2) = 0) RETURNS int"),
    ).toBe('a text, b numeric(10,2)')
    expect(identityArguments('CREATE PROCEDURE p() LANGUAGE sql')).toBe('')
    expect(identityArguments('CREATE FUNCTION f(IN a int, OUT b int, INOUT c text) RETURNS record')).toBe(
      'IN a int, INOUT c text',
    )
    expect(identityArguments('nothing here')).toBe('')
  })

  it('is its name and arguments; any other object is referred to by its name', () => {
    expect(newObjectName('function', { name: 'f', definition: 'CREATE FUNCTION f(n int) RETURNS int' })).toBe(
      'f(n int)',
    )
    expect(newObjectName('table', { name: 't' })).toBe('t')
    expect(newObjectName('table', {})).toBe('')
  })
})

describe('a routine named by the tree and by the object kinds', () => {
  it('is the same routine with or without the default mode of its arguments', async () => {
    const { matchRoutine, routineKey, formRef } = await import('./workarounds.ts')
    expect(routineKey('tidy(IN days integer, INOUT n integer)')).toBe('tidy(days integer, INOUT n integer)')
    const listed = [{ label: 'tidy(IN days integer)' }, { label: 'add(a integer, b integer)' }]
    expect(matchRoutine(listed, 'tidy(days integer)')).toBe(listed[0])
    expect(matchRoutine(listed, 'add(a integer, b integer)')).toBe(listed[1])
    expect(matchRoutine(listed, 'nope()')).toBeUndefined()
    expect(
      formRef({
        path: [
          { kind: 'schema', name: 's' },
          { kind: 'procedure', name: 'p()' },
        ],
      }).path.at(-1),
    ).toEqual({
      kind: 'function',
      name: 'p()',
    })
    const table = { path: [{ kind: 'table', name: 't' }] }
    expect(formRef(table)).toBe(table)
  })
})
