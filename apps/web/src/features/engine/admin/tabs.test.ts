import { describe, expect, it } from 'vitest'
import { tabDef } from '../../shell/tabs.ts'
import { ADMIN_PATHS, levelTabKeys } from './tabs.ts'

describe('levelTabKeys', () => {
  it('shows what the page knows until the scope answers', () => {
    expect(levelTabKeys(undefined, ['structure', 'sql'])).toEqual(['structure', 'sql'])
  })
  it('takes the keys of the scope in its order, and nothing else', () => {
    const scope = {
      tabs: [{ key: 'structure' }, { key: 'export' }, { key: 'privileges' }, { key: 'operation' }],
    }
    expect(levelTabKeys(scope, ['structure', 'sql', 'search'])).toEqual([
      'structure',
      'export',
      'privileges',
      'operation',
    ])
    expect(levelTabKeys({ tabs: [] }, ['structure'])).toEqual([])
  })
})

describe('the tabs the server names', () => {
  it('are registered for the level they are sent at', () => {
    // apps/server/src/routes/engine.ts adminTabs: every key must be one the registry knows
    for (const key of ['status', 'engine-activity', 'rights', 'engine-settings', 'replication'])
      expect(tabDef('server', key), key).toBeDefined()
    for (const key of ['export', 'import', 'operation', 'privileges', 'engine-extensions', 'engine-settings'])
      expect(tabDef('database', key), key).toBeDefined()
    for (const key of ['export', 'import', 'operation', 'privileges'])
      expect(tabDef('schema', key), key).toBeDefined()
    for (const key of ['export', 'import', 'operation', 'privileges'])
      expect(tabDef('table', key), key).toBeDefined()
  })
  it('have a page the dispatcher answers for', () => {
    expect(ADMIN_PATHS.server).toContain('status')
    expect(ADMIN_PATHS.table).toContain('privileges')
  })
  it('knows the comparison and the server-wide export the server may name', () => {
    expect(tabDef('database', 'engine-compare')).toBeDefined()
    expect(tabDef('schema', 'engine-compare')).toBeDefined()
    expect(tabDef('server', 'export')).toBeDefined()
    expect(ADMIN_PATHS.database).toContain('compare')
    expect(ADMIN_PATHS.schema).toContain('compare')
    expect(ADMIN_PATHS.server).toContain('export')
  })
})
