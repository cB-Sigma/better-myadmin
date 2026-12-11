import { describe, expect, it } from 'vitest'
import {
  type AccountsPort,
  type Engine,
  type EngineDescriptor,
  type EngineSpec,
  type FeatureKey,
  type Identity,
  type IdentitySource,
  type ResultItem,
  type Session,
  capabilitySet,
  createEngineRegistry,
  defineEngine,
  descriptorIssues,
  identify,
} from '../src/server.ts'

const sqlDescriptor: EngineDescriptor = {
  id: 'tablesql',
  label: 'TableSQL',
  namespaces: ['database', 'schema'],
  containers: ['table', 'view'],
  defaultPort: 5432,
  connectionSettings: [
    { name: 'maintenance_db', type: 'string', default: 'postgres', doc: 'Database of server-wide pages' },
    { name: 'ssl_mode', type: 'enum', values: ['disable', 'require'], default: '', doc: 'TLS' },
  ],
  languages: [{ id: 'sql:tablesql', label: 'SQL', editor: 'sql-postgresql' }],
  staticCapabilities: ['schemas', 'query.sql'],
  quoteIdentifier: (name) => `"${name.replaceAll('"', '""')}"`,
}

/** A document engine: no query language port, no schema level, records without columns. */
const docDescriptor: EngineDescriptor = {
  id: 'docs',
  label: 'Docs',
  namespaces: ['database'],
  containers: ['collection'],
  defaultPort: 27017,
  connectionSettings: [],
  languages: [{ id: 'docs:pipeline', label: 'Pipeline', editor: 'json' }],
  staticCapabilities: ['edit.rows', 'edit.unset', 'edit.replace', 'paging.cursor'],
  quoteIdentifier: (name) => name,
}

const session = {} as Session
const never = () => Promise.reject(new Error('not used by this test'))
const core = (descriptor: EngineDescriptor): Omit<EngineSpec, 'features'> => ({
  descriptor,
  connector: {
    probe: never,
    open: never,
    openDedicated: never,
    cancel: never,
    dropLogin: never,
    closeAll: never,
    normaliseError: () => null,
  },
  catalog: { children: never, exists: never, describe: never, search: never, completion: never },
  data: { browse: never, count: never, get: never, preview: never, apply: never, insertForm: never },
  types: {
    list: never,
    describe: async (_s, _scope, nativeType) => ({
      nativeType,
      rep: 'opaque',
      editor: 'text',
      operators: [],
      functions: [],
      alignRight: false,
    }),
  },
  capabilities: async () => capabilitySet(descriptor.staticCapabilities),
})

describe('descriptorIssues', () => {
  it('accepts a relational and a document descriptor', () => {
    expect(descriptorIssues(sqlDescriptor)).toEqual([])
    expect(descriptorIssues(docDescriptor)).toEqual([])
    expect(descriptorIssues({ ...docDescriptor, namespaces: [] })).toEqual([])
  })
  it('reports what is wrong', () => {
    const bad = {
      ...sqlDescriptor,
      id: 'My SQL',
      label: '',
      namespaces: ['schema'],
      containers: ['schema'],
      defaultPort: 70000,
      languages: [],
      connectionSettings: [
        { name: 'a', type: 'enum', values: ['x'], default: 'y', doc: '' },
        { name: 'a', type: 'boolean', default: true, doc: '' },
      ],
      staticCapabilities: ['schemas', 'warp.drive'],
    } as unknown as EngineDescriptor
    expect(descriptorIssues(bad)).toEqual([
      'id "My SQL" must be lower-case letters, digits and dashes',
      'label is empty',
      'a schema level needs a database level above it',
      'a namespace kind cannot be a record container',
      'defaultPort is not a port',
      'languages is empty',
      'connection setting names repeat',
      'setting a: the default is not one of its values',
      'unknown capability "warp.drive"',
    ])
    expect(descriptorIssues({ ...sqlDescriptor, namespaces: ['database', 'database'] })).toEqual([
      'namespaces must be distinct namespace kinds',
    ])
    expect(descriptorIssues({ ...sqlDescriptor, containers: [] })).toEqual(['containers is empty'])
    const twice = [sqlDescriptor.languages[0], sqlDescriptor.languages[0]] as EngineDescriptor['languages']
    expect(descriptorIssues({ ...sqlDescriptor, languages: twice })).toEqual(['language ids repeat'])
  })
})

describe('defineEngine', () => {
  const accounts: AccountsPort = { list: async () => [] }

  it('exposes the core and answers null for ports the engine does not have', () => {
    const engine = defineEngine({ ...core(sqlDescriptor), features: { accounts } })
    expect(engine.id).toBe('tablesql')
    expect(engine.descriptor).toBe(sqlDescriptor)
    expect(engine.feature('accounts')).toBe(accounts)
    expect(engine.feature('replication')).toBeNull()
    expect(engine.feature('sqlLanguage')).toBeNull()
    expect(Object.isFrozen(engine)).toBe(true)
  })

  it('answers the query language port with the SQL language port of an engine that has one', () => {
    const sqlLanguage = { language: 'sql:x' } as never
    const sql = defineEngine({ ...core(sqlDescriptor), features: { sqlLanguage } })
    expect(sql.feature('queryLanguage')).toBe(sqlLanguage)
    const queryLanguage = { language: 'json' } as never
    const doc = defineEngine({ ...core(docDescriptor), features: { queryLanguage } })
    expect(doc.feature('queryLanguage')).toBe(queryLanguage)
    expect(doc.feature('sqlLanguage')).toBeNull()
  })

  it('defines a document engine from the core alone: nothing mandatory is about a query language', async () => {
    const engine = defineEngine(core(docDescriptor))
    for (const key of [
      'sqlLanguage',
      'ddl',
      'accounts',
      'provisioning',
      'activity',
      'settings',
      'status',
      'maintenance',
      'explain',
      'nativeDump',
      'replication',
    ] satisfies FeatureKey[]) {
      expect(engine.feature(key), key).toBeNull()
    }
    const caps = await engine.capabilities(session)
    expect(caps.has('edit.replace')).toBe(true)
    expect(caps.has('query.sql')).toBe(false)
    expect(caps.has('schemas')).toBe(false)
  })

  it('treats an undefined port as absent', () => {
    const engine = defineEngine({ ...core(sqlDescriptor), features: { accounts: undefined } as never })
    expect(engine.feature('accounts')).toBeNull()
  })

  it('throws on a malformed descriptor or an unknown port', () => {
    expect(() => defineEngine(core({ ...sqlDescriptor, languages: [] }))).toThrow(
      'Engine "tablesql": languages is empty',
    )
    expect(() => defineEngine({ ...core(sqlDescriptor), features: { teleport: {} } as never })).toThrow(
      'unknown feature port "teleport"',
    )
    const engine = defineEngine(core(sqlDescriptor))
    expect(() => engine.feature('teleport' as FeatureKey)).toThrow('Unknown feature port "teleport"')
  })
})

describe('createEngineRegistry', () => {
  const sql = defineEngine(core(sqlDescriptor))
  const docs = defineEngine(core(docDescriptor))

  it('resolves an engine by id', () => {
    const registry = createEngineRegistry([sql, docs])
    expect(registry.get('tablesql')).toBe(sql)
    expect(registry.get('docs')).toBe(docs)
    expect(registry.has('docs')).toBe(true)
    expect(registry.has('mysql')).toBe(false)
    expect(registry.ids()).toEqual(['tablesql', 'docs'])
  })
  it('throws for an id that is not registered, naming what is', () => {
    expect(() => createEngineRegistry([sql]).get('oracle')).toThrow(
      'No engine "oracle" (registered: tablesql)',
    )
    expect(() => createEngineRegistry().get('x')).toThrow('(registered: none)')
  })
  it('refuses a second engine of the same id', () => {
    const registry = createEngineRegistry([sql])
    expect(() => registry.register(sql as Engine)).toThrow('registered twice')
  })
})

describe('result items', () => {
  it('describe a tabular result and a document result with the same vocabulary', () => {
    const tabular: ResultItem[] = [
      {
        kind: 'columns',
        columns: [{ name: 'id', nativeType: 'int4', rep: 'integer', nullable: false, source: null }],
      },
      { kind: 'rows', rows: [['1'], ['2']] },
      { kind: 'done', affected: null, insertId: null, message: null, ms: 3 },
    ]
    const documents: ResultItem[] = [
      { kind: 'documents', documents: [{ _id: { t: 'objectId', v: '65f0' }, tags: { list: ['a'] } }] },
      { kind: 'done', affected: null, insertId: null, message: null, ms: 1 },
    ]
    expect(JSON.parse(JSON.stringify([tabular, documents]))).toEqual([tabular, documents])
  })
})

describe('identify', () => {
  const person: Identity = {
    subject: 'u1',
    email: 'a@example.org',
    kind: 'person',
    verified: true,
    source: 'signed',
  }
  const header: Identity = { subject: 'a@example.org', kind: 'person', verified: false, source: 'header' }
  const source = (id: string, identity: Identity | null): IdentitySource => ({
    id,
    identify: async () => identity,
  })
  const request = new Request('https://bma.example/signon/')
  const ctx = { clientIp: '10.0.0.1' }

  it('takes the first source that identifies the request', async () => {
    expect(
      await identify(
        [source('none', null), source('header', header), source('signed', person)],
        request,
        ctx,
      ),
    ).toBe(header)
    expect(await identify([source('none', null)], request, ctx)).toBeNull()
    expect(await identify([], request, ctx)).toBeNull()
  })
  it('skips unverified identities when asked', async () => {
    const sources = [source('header', header), source('signed', person)]
    expect(await identify(sources, request, ctx, { requireVerified: true })).toBe(person)
    expect(await identify([source('header', header)], request, ctx, { requireVerified: true })).toBeNull()
  })
})
