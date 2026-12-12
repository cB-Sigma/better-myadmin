import { describe, expect, it } from 'vitest'
import {
  type BrowsePage,
  EDITOR_LANGUAGES,
  IDENTITY_KINDS,
  type NativeQuery,
  type TreeNode,
  changeSetIssues,
  changeSetRequires,
  engineError,
  ref,
} from '../src/index.ts'
import type { SplitStatement, StatementInfo } from '../src/server.ts'

const table = ref(1, ['database', 'shop'], ['schema', 'dbo'], ['table', 'orders'])

/** What revision 3 added (docs/architecture/18-multi-engine.md#interface-revisions). */
describe('revision 3', () => {
  it('an error can name a line where the server names no offset', () => {
    const e = engineError({
      engine: 'mssql',
      kind: 'syntax',
      message: "Incorrect syntax near 'FROM'.",
      line: 4,
    })
    expect(e.line).toBe(4)
    expect(e.position).toBeNull()
    expect(engineError({ engine: 'mysql', kind: 'other', message: 'm' }).line).toBeNull()
  })

  it('a unit of a script can hold several statements and can be repeated', () => {
    const batch: SplitStatement = { text: 'INSERT t DEFAULT VALUES', start: 0, end: 23, repeat: 5 }
    expect(batch.repeat).toBe(5)
    const info: Pick<StatementInfo, 'single' | 'pageable'> = { single: false, pageable: false }
    expect(info.single).toBe(false)
  })

  it('names the T-SQL editor pack', () => {
    expect(EDITOR_LANGUAGES).toContain('sql-mssql')
  })

  it('a page can say that nothing fixes its order', () => {
    const page: BrowsePage = { columns: [], records: [], next: null, count: null, unstableOrder: true }
    expect(page.unstableOrder).toBe(true)
  })

  it('has a third kind of identity and the insert that asks for a value of it', () => {
    expect(IDENTITY_KINDS).toEqual(['always', 'by-default', 'on-request'])
    const insert = { op: 'insert', values: [{ field: ['id'], value: '7' }], explicitIdentity: true }
    expect(changeSetIssues({ container: table, changes: [insert] })).toEqual([])
    expect(changeSetRequires({ container: table, changes: [insert as never] })).toEqual([
      'edit.rows',
      'edit.explicitIdentity',
    ])
    expect(
      changeSetIssues({ container: table, changes: [{ op: 'delete', id: 't', explicitIdentity: true }] }).map(
        (i) => i.path,
      ),
    ).toEqual(['changes[0].explicitIdentity'])
    expect(
      changeSetIssues({ container: table, changes: [{ ...insert, explicitIdentity: 'yes' }] }).map(
        (i) => i.path,
      ),
    ).toEqual(['changes[0].explicitIdentity'])
  })

  it('a change can be made on a version of a record', () => {
    const changes = [
      { op: 'update', id: 't', version: 'AAAAAAAAB9E=', set: [{ field: ['a'], value: '1' }] },
      { op: 'delete', id: 't', version: 'AAAAAAAAB9E=' },
    ]
    expect(changeSetIssues({ container: table, changes })).toEqual([])
    expect(changeSetRequires({ container: table, changes: changes as never })).toEqual([
      'edit.rows',
      'edit.version',
    ])
    expect(
      changeSetIssues({
        container: table,
        changes: [
          { op: 'insert', values: [], version: 'x' },
          { op: 'delete', id: 't', version: '' },
        ],
      }).map((i) => i.path),
    ).toEqual(['changes[0].version', 'changes[1].version'])
  })

  it('a tree node can stand for another object', () => {
    const synonym: TreeNode = {
      ref: ref(1, ['database', 'shop'], ['schema', 'dbo'], ['synonym', 'o']),
      kind: 'synonym',
      label: 'o',
      icon: 'object',
      hasChildren: false,
      features: ['browse'],
      target: table,
    }
    expect(synonym.target).toEqual(table)
  })

  it('a parameter of a native query is a cell: text, null or bytes', () => {
    const q: NativeQuery = {
      language: 'sql:mssql',
      text: 'SELECT @p0, @p1, @p2',
      params: ['a', null, { b64: 'AA==', bytes: 1 }],
    }
    expect(q.params).toHaveLength(3)
  })
})
