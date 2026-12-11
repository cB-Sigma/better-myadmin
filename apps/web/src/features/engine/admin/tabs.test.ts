import { capabilitySet } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import { adminTabKeys } from './tabs.ts'

const ports = [
  'ddl',
  'accounts',
  'activity',
  'settings',
  'status',
  'maintenance',
  'explain',
  'nativeDump',
  'replication',
]

describe('adminTabKeys', () => {
  it('shows nothing a connection cannot do', () => {
    const none = capabilitySet([])
    expect(adminTabKeys('server', none, ports)).toEqual([])
    expect(adminTabKeys('table', none, [])).toEqual([])
  })
  it('follows capabilities and ports', () => {
    const caps = capabilitySet([
      'status',
      'activity',
      'accounts',
      'settings',
      'replication',
      'export.nativeDump',
      'import.bulk',
      'objects.extension',
      'maintenance',
    ])
    expect(adminTabKeys('server', caps, ports)).toEqual([
      'status',
      'engine-activity',
      'rights',
      'engine-settings',
      'replication',
    ])
    expect(adminTabKeys('database', caps, ports)).toEqual([
      'export',
      'import',
      'operation',
      'privileges',
      'engine-extensions',
    ])
    expect(adminTabKeys('schema', caps, ports)).toEqual(['export', 'import', 'operation', 'privileges'])
    expect(adminTabKeys('table', caps, ports)).toEqual(['export', 'import', 'privileges', 'operation'])
    // a capability without the port behind the generic routes shows no tab
    expect(adminTabKeys('server', caps, [])).toEqual([])
  })
  it('offers a comparison where the engine can compare, and the server-wide export where it writes one', () => {
    const caps = capabilitySet(['structure.compare', 'export.globals'])
    expect(adminTabKeys('database', caps, ['compare'])).toEqual(['engine-compare'])
    expect(adminTabKeys('schema', caps, ['compare'])).toEqual(['engine-compare'])
    expect(adminTabKeys('table', caps, ['compare'])).toEqual([])
    expect(adminTabKeys('server', caps, ['nativeDump'])).toEqual(['export'])
    // neither without the port the routes use
    expect(adminTabKeys('database', caps, [])).toEqual([])
    expect(adminTabKeys('server', caps, [])).toEqual([])
  })
})
