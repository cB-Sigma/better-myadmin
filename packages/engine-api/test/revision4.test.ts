import { describe, expect, it } from 'vitest'
import {
  EDITOR_LANGUAGES,
  ERROR_KINDS,
  type EngineDescriptor,
  type SettingSpec,
  type TypeInfo,
  descriptorIssues,
  engineError,
  isEngineError,
} from '../src/index.ts'

const files: EngineDescriptor = {
  id: 'files',
  label: 'Files',
  namespaces: ['database', 'schema'],
  containers: ['table'],
  defaultPort: 0,
  authentication: 'none',
  connectionSettings: [
    {
      name: 'paths',
      type: 'list',
      default: [],
      doc: 'The files this server offers.',
      item: [
        { name: 'path', type: 'string', default: '', doc: 'The file.' },
        { name: 'read_only', type: 'boolean', default: false, doc: 'Open it read-only.' },
        { name: 'mode', type: 'enum', values: ['a', 'b'], default: 'a', doc: 'How.' },
      ],
    },
  ],
  languages: [{ id: 'sql:files', label: 'SQL', editor: 'sql-sqlite' }],
  staticCapabilities: [],
}

/** What revision 4 added (docs/architecture/18-multi-engine.md#interface-revisions). */
describe('revision 4', () => {
  it('an engine can have no accounts and no port', () => {
    expect(descriptorIssues(files)).toEqual([])
    expect(descriptorIssues({ ...files, rootAccounts: ['root'] })).toEqual([
      'an engine without accounts has no root accounts',
    ])
    expect(descriptorIssues({ ...files, authentication: 'token' as never })).toEqual([
      'authentication must be "credentials" or "none"',
    ])
    // absent, an engine has accounts as every engine had
    expect(descriptorIssues({ ...files, authentication: 'credentials', rootAccounts: ['root'] })).toEqual([])
  })

  it('a setting can be a list of records', () => {
    const list = files.connectionSettings[0] as Extract<SettingSpec, { type: 'list' }>
    expect(list.item.map((i) => i.name)).toEqual(['path', 'read_only', 'mode'])
    const bad = (item: unknown[]) =>
      descriptorIssues({ ...files, connectionSettings: [{ ...list, item: item as never }] })
    expect(bad([])).toEqual(['setting paths: a list needs the settings of its items'])
    expect(bad([list.item[0], list.item[0]])).toEqual([
      "setting paths: the names of its items' settings repeat",
    ])
    expect(bad([{ ...list, name: 'inner' }])).toEqual(['setting paths.inner: a list cannot hold lists'])
    expect(bad([{ name: 'mode', type: 'enum', values: ['a'], default: 'z', doc: '' }])).toEqual([
      'setting paths.mode: the default is not one of its values',
    ])
  })

  it('has an error kind for what is locked by someone else', () => {
    expect(ERROR_KINDS).toContain('busy')
    const e = engineError({ engine: 'sqlite', kind: 'busy', message: 'database is locked', code: '5' })
    expect(isEngineError(JSON.parse(JSON.stringify(e)))).toBe(true)
  })

  it('names the SQLite editor pack', () => {
    expect(EDITOR_LANGUAGES).toContain('sql-sqlite')
  })

  it('a type can say which tagged values its fields hold beside plain ones', () => {
    const info: Pick<TypeInfo, 'valueTags'> = { valueTags: ['integer', 'real', 'text'] }
    expect(info.valueTags).toContain('text')
  })
})
