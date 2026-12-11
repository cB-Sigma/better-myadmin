import type { PropertySpec } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import { SECTION_KIND, actionTitle, formIncomplete, nameIn, rowActions } from './replication-actions.ts'

const cols = (...names: string[]) => names.map((name) => ({ name }))

describe('actions on the rows of the replication report', () => {
  it('finds the name of a row in the column each table has for it', () => {
    expect(nameIn(cols('slot_name', 'plugin'), ['s1', 'pgoutput'])).toBe('s1')
    expect(nameIn(cols('oid', 'pubname', 'owner'), ['1', 'p1', 'me'])).toBe('p1')
    expect(nameIn(cols('name', 'owner'), ['sub', 'me'])).toBe('sub')
  })

  it('has no name for a table without one, or a row whose name is not text', () => {
    expect(nameIn(cols('pid', 'state'), ['1', 'streaming'])).toBeNull()
    expect(nameIn(cols('slot_name'), [null])).toBeNull()
    expect(nameIn(cols('slot_name'), [''])).toBeNull()
  })

  it('offers on a row every action but the one that creates', () => {
    const actions = [
      { id: 'create', label: 'Create', properties: [] },
      { id: 'enable', label: 'Enable', properties: [] },
      { id: 'drop', label: 'Drop', destructive: true, properties: [] },
    ]
    expect(rowActions(actions).map((a) => a.id)).toEqual(['enable', 'drop'])
  })

  it('titles an action with the object it is about', () => {
    expect(actionTitle('Drop publication', 'orders')).toBe('Drop publication: orders')
    expect(actionTitle('Create publication', undefined)).toBe('Create publication')
  })

  it('holds a form back while a required field is empty', () => {
    const specs = [
      { name: 'name', label: 'Name', type: 'text', required: true },
      { name: 'tables', label: 'Tables', type: 'textarea' },
    ] as PropertySpec[]
    expect(formIncomplete(specs, {})).toBe(true)
    expect(formIncomplete(specs, { name: '' })).toBe(true)
    expect(formIncomplete(specs, { name: 'p' })).toBe(false)
  })

  it('maps the tables that list something an action is about', () => {
    expect(SECTION_KIND).toEqual({
      slots: 'slot',
      publications: 'publication',
      subscriptions: 'subscription',
    })
  })
})
