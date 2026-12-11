import type { ObjectKindSpec, ObjectSummary } from '@bettermyadmin/engine-api/server'
import { describe, expect, it } from 'vitest'
import { cleanValues, defaultValues, fieldsFor, isOn } from './forms.tsx'
import { buildChange, creatableBelow, hasChanges, listColumns, startValues } from './model.ts'

const schema: ObjectKindSpec = {
  kind: 'schema',
  label: 'Schema',
  parentKinds: ['database'],
  actions: ['create', 'alter', 'rename', 'drop', 'comment'],
  properties: [
    { name: 'name', label: 'Name', type: 'text', required: true },
    { name: 'owner', label: 'Owner', type: 'text' },
    { name: 'template', label: 'Template', type: 'text', on: ['create'], default: 't1' },
    { name: 'restart', label: 'Restart', type: 'integer', on: ['alter'] },
    { name: 'comment', label: 'Comment', type: 'textarea' },
  ],
}
const db = { server: 1, path: [{ kind: 'database', name: 'shop' }] }

describe('described forms', () => {
  it('keeps the fields of the action and their defaults', () => {
    expect(fieldsFor(schema.properties, 'create').map((s) => s.name)).toEqual([
      'name',
      'owner',
      'template',
      'comment',
    ])
    expect(fieldsFor(schema.properties, 'alter').map((s) => s.name)).toEqual([
      'name',
      'owner',
      'restart',
      'comment',
    ])
    expect(defaultValues(schema.properties, 'create')).toEqual({ template: 't1' })
    expect(defaultValues(schema.properties, 'alter')).toEqual({})
  })
  it('sends no empty optional value, but keeps empty text', () => {
    expect(cleanValues(schema.properties, { name: 'a', owner: '', restart: '', comment: null })).toEqual({
      name: 'a',
      owner: '',
    })
  })
  it('reads the server’s booleans', () => {
    expect(['true', 't', 'on', '1'].every(isOn)).toBe(true)
    expect(['false', 'f', '', null, undefined].some(isOn)).toBe(false)
  })
})

describe('object changes', () => {
  it('creates below the parent with the new name', () => {
    const c = buildChange(schema, db, null, { ...startValues(schema, null), name: 'sales', comment: 'x' })
    expect(c.before).toBeNull()
    expect(c.ref.path).toEqual([...db.path, { kind: 'schema', name: 'sales' }])
    expect(c.after.values).toEqual({ name: 'sales', template: 't1', comment: 'x' })
  })
  it('alters over what the server said, and an emptied field is none', () => {
    const properties = { kind: 'schema', values: { name: 'sales', owner: 'me', comment: 'old', size: '10' } }
    const ref = { server: 1, path: [...db.path, { kind: 'schema', name: 'sales' }] }
    const start = startValues(schema, properties)
    expect(start).toEqual({ name: 'sales', owner: 'me', comment: 'old' })
    const c = buildChange(schema, db, { ref, properties }, { ...start, name: 'sold', comment: '' })
    expect(c.ref).toBe(ref)
    expect(c.before).toBe(properties)
    expect(c.after.values).toEqual({ name: 'sold', owner: 'me', comment: null, size: '10' })
    expect(hasChanges(properties, c.after)).toBe(true)
    expect(hasChanges(properties, buildChange(schema, db, { ref, properties }, start).after)).toBe(false)
  })
})

describe('object lists', () => {
  const objects: ObjectSummary[] = [
    {
      ref: { server: 1, path: [...db.path, { kind: 'schema', name: 'a' }] },
      kind: 'schema',
      label: 'a',
      summary: { name: 'a', owner: 'me', comment: null, versions: { list: ['1'] } },
      features: [],
    },
    {
      ref: { server: 1, path: [...db.path, { kind: 'schema', name: 'b' }] },
      kind: 'schema',
      label: 'b',
      summary: { name: 'b', owner: 'you', comment: null, size: '4', installed: 'true' },
      features: ['installed'],
    },
  ]
  it('has a column per value some object has, labelled by the kind', () => {
    expect(listColumns(schema, objects)).toEqual([
      { key: 'owner', label: 'Owner' },
      { key: 'size', label: 'Size' },
    ])
  })
  it('finds what can be created below a kind', () => {
    const database: ObjectKindSpec = { ...schema, kind: 'database', parentKinds: [] }
    const readOnly: ObjectKindSpec = { ...schema, kind: 'x', actions: ['drop'] }
    expect(creatableBelow([schema, database, readOnly], null).map((k) => k.kind)).toEqual(['database'])
    expect(creatableBelow([schema, database, readOnly], 'database').map((k) => k.kind)).toEqual(['schema'])
  })
})

describe('the kind whose form an object has', () => {
  const kinds: ObjectKindSpec[] = [
    { ...schema, kind: 'function', label: 'Function or procedure', covers: ['function', 'procedure'] },
    { ...schema, kind: 'index', label: 'Index', labelPlural: 'Indexes' },
  ]
  it('is its own, or the one that covers it', async () => {
    const { formKindOf, formRef, pluralOf } = await import('./model.ts')
    expect(formKindOf(kinds, 'procedure')?.kind).toBe('function')
    expect(formKindOf(kinds, 'index')?.kind).toBe('index')
    expect(formKindOf(kinds, 'table')).toBeUndefined()
    const proc = { server: 1, path: [...db.path, { kind: 'procedure', name: 'p()' }] }
    expect(formRef(kinds, proc).path.at(-1)).toEqual({ kind: 'function', name: 'p()' })
    const table = { server: 1, path: [...db.path, { kind: 'table', name: 't' }] }
    expect(formRef(kinds, table)).toBe(table)
    expect(pluralOf(kinds[1] as ObjectKindSpec)).toBe('Indexes')
    expect(pluralOf(kinds[0] as ObjectKindSpec)).toBe('Function or procedure')
  })
})
