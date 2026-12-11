import { describe, expect, it } from 'vitest'
import {
  type ChangeSet,
  changeSetIssues,
  changeSetRequires,
  mapCell,
  ref,
  serverRef,
  taggedCell,
} from '../src/index.ts'

const table = ref(1, ['database', 'shop'], ['table', 'orders'])
const collection = ref(3, ['database', 'shop'], ['collection', 'orders'])

describe('changeSetIssues', () => {
  it('accepts every kind of change', () => {
    const cs: ChangeSet = {
      container: table,
      changes: [
        {
          op: 'insert',
          values: [
            { field: ['status'], value: 'new' },
            { field: ['created'], value: null, fn: 'NOW' },
          ],
        },
        { op: 'insert', values: [] },
        {
          op: 'update',
          id: 'tok1',
          set: [
            { field: ['total'], value: '12.50' },
            { field: ['note'], value: null, useDefault: true },
          ],
        },
        { op: 'delete', id: 'tok2' },
      ],
    }
    expect(changeSetIssues(cs)).toEqual([])
    expect(changeSetIssues(JSON.parse(JSON.stringify(cs)))).toEqual([])
  })

  it('accepts document edits: nested fields, unset, replace', () => {
    const cs: ChangeSet = {
      container: collection,
      changes: [
        {
          op: 'update',
          id: 'tok',
          set: [{ field: ['address', 'city'], value: 'Pune' }],
          unset: [['legacy', 'code']],
        },
        { op: 'update', id: 'tok', set: [], unset: [['legacy']] },
        {
          op: 'replace',
          id: 'tok',
          record: { _id: taggedCell('objectId', '65f0'), address: mapCell({ city: 'Pune' }) },
        },
      ],
    }
    expect(changeSetIssues(cs)).toEqual([])
  })

  it('refuses a malformed envelope', () => {
    expect(changeSetIssues(null)).toEqual([{ path: '(change set)', message: 'must be an object' }])
    expect(changeSetIssues({ container: 'orders', changes: [] })).toEqual([
      { path: 'container', message: 'must be an object reference' },
    ])
    expect(changeSetIssues({ container: serverRef(1), changes: [] })).toEqual([
      { path: 'container', message: 'must name a record container' },
    ])
    expect(changeSetIssues({ container: table })).toEqual([{ path: 'changes', message: 'must be a list' }])
  })

  const issuesOf = (change: unknown) => changeSetIssues({ container: table, changes: [change] })

  it('refuses unknown operations and missing identities', () => {
    expect(issuesOf({ op: 'upsert' })).toEqual([
      { path: 'changes[0].op', message: 'must be insert, update, replace or delete' },
    ])
    expect(issuesOf(null)).toEqual([{ path: 'changes[0]', message: 'must be an object' }])
    expect(issuesOf({ op: 'delete' })).toEqual([
      { path: 'changes[0].id', message: 'must be a record identity' },
    ])
    expect(issuesOf({ op: 'delete', id: '' })).toHaveLength(1)
    expect(issuesOf({ op: 'update', id: 7, set: [{ field: ['a'], value: '1' }] })).toHaveLength(1)
  })

  it('refuses a predicate in place of an identity object', () => {
    // an identity is an opaque string the engine issued; nothing else is looked at
    expect(issuesOf({ op: 'delete', id: { where: '`id` = 1' } })).toEqual([
      { path: 'changes[0].id', message: 'must be a record identity' },
    ])
  })

  it('checks field values', () => {
    expect(issuesOf({ op: 'insert', values: 'x' })).toEqual([
      { path: 'changes[0].values', message: 'must be a list' },
    ])
    expect(issuesOf({ op: 'insert', values: [{ field: 'a', value: '1' }] })).toEqual([
      { path: 'changes[0].values[0].field', message: 'must be a non-empty list of names' },
    ])
    expect(issuesOf({ op: 'insert', values: [{ field: ['a'], value: 1 }] })).toEqual([
      { path: 'changes[0].values[0].value', message: 'must be a cell value' },
    ])
    expect(issuesOf({ op: 'insert', values: [{ field: ['a'] }] })).toEqual([
      { path: 'changes[0].values[0].value', message: 'must be a cell value' },
    ])
    expect(issuesOf({ op: 'insert', values: [{ field: ['a'], value: '1', fn: '' }] })).toEqual([
      { path: 'changes[0].values[0].fn', message: 'must name a function' },
    ])
    expect(
      issuesOf({
        op: 'insert',
        values: [
          { field: ['a'], value: '1' },
          { field: ['a'], value: '2' },
        ],
      }),
    ).toEqual([{ path: 'changes[0].values[1].field', message: 'is set twice in one change' }])
    expect(issuesOf({ op: 'insert', values: [{ field: ['a'], value: '1', useDefault: true }] })).toEqual([
      { path: 'changes[0].values[0]', message: 'the default cannot be combined with a value or a function' },
    ])
    expect(
      issuesOf({ op: 'insert', values: [{ field: ['a'], value: null, fn: 'NOW', useDefault: true }] }),
    ).toHaveLength(1)
  })

  it('checks updates', () => {
    expect(issuesOf({ op: 'update', id: 't', set: [] })).toEqual([
      { path: 'changes[0]', message: 'changes nothing' },
    ])
    expect(issuesOf({ op: 'update', id: 't', set: [], unset: [] })).toEqual([
      { path: 'changes[0]', message: 'changes nothing' },
    ])
    expect(issuesOf({ op: 'update', id: 't' })).toEqual([
      { path: 'changes[0].set', message: 'must be a list' },
    ])
    expect(issuesOf({ op: 'update', id: 't', set: [], unset: ['a'] })).toEqual([
      { path: 'changes[0].unset', message: 'must be a list of field paths' },
    ])
    expect(issuesOf({ op: 'update', id: 't', set: [{ field: ['a'], value: '1' }], unset: [['a']] })).toEqual([
      { path: 'changes[0].unset', message: 'a field is both set and unset' },
    ])
  })

  it('checks replacements', () => {
    expect(issuesOf({ op: 'replace', id: 't', record: { a: 1 } })).toEqual([
      { path: 'changes[0].record', message: 'must be a map of cell values' },
    ])
    expect(issuesOf({ op: 'replace', id: 't' })).toHaveLength(1)
  })

  it('reports every faulty change with its index', () => {
    const issues = changeSetIssues({
      container: table,
      changes: [{ op: 'delete', id: 'ok' }, { op: 'delete' }, { op: 'x' }],
    })
    expect(issues.map((i) => i.path)).toEqual(['changes[1].id', 'changes[2].op'])
  })
})

describe('changeSetRequires', () => {
  it('needs edit.rows for any change set', () => {
    expect(changeSetRequires({ container: table, changes: [{ op: 'delete', id: 't' }] })).toEqual([
      'edit.rows',
    ])
    expect(changeSetRequires({ container: table, changes: [] })).toEqual(['edit.rows'])
  })
  it('adds edit.unset and edit.replace when those forms are used', () => {
    expect(
      changeSetRequires({
        container: collection,
        changes: [
          { op: 'update', id: 't', set: [], unset: [['a']] },
          { op: 'replace', id: 't', record: {} },
          { op: 'update', id: 't', set: [{ field: ['a'], value: '1' }], unset: [] },
        ],
      }),
    ).toEqual(['edit.rows', 'edit.unset', 'edit.replace'])
  })
})
