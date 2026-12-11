import { describe, expect, it } from 'vitest'
import {
  CAPABILITIES,
  COUNT_MODES,
  type ContainerDescription,
  type RecordData,
  capabilitySet,
  engineError,
  impliedCapabilities,
} from '../src/index.ts'
import type {
  Catalog,
  DataPort,
  LoginProvisioner,
  Session,
  SqlLanguagePort,
  TypeCatalog,
} from '../src/server.ts'

/** What revision 1 added (docs/architecture/18-multi-engine.md#interface-revisions). */
describe('revision 1', () => {
  it('has the keys the engines asked for, each a feature and under its parent', () => {
    for (const key of [
      'query.transactionStatus',
      'edit.returning',
      'objects.foreignTable',
      'status.statements',
      'export.bulk',
    ] as const) {
      expect(CAPABILITIES).toContain(key)
    }
    expect(impliedCapabilities('status.statements')).toEqual(['status'])
    expect(capabilitySet(['status.statements']).has('status')).toBe(true)
    // a count mode is data of the request; the keys say which modes a connection has
    expect(COUNT_MODES).toEqual(['auto', 'exact', 'estimate'])
    expect(CAPABILITIES).toEqual(expect.arrayContaining(['count.exact', 'count.estimate']))
    // syntax is not a feature: COPY is `import.bulk` and `export.bulk`
    for (const key of CAPABILITIES) expect(key).not.toMatch(/copy/i)
  })

  it('keeps detail and hint apart from the message', () => {
    const e = engineError({
      engine: 'postgresql',
      kind: 'constraint',
      message: 'duplicate key value violates unique constraint "item_pkey"',
      detail: 'Key (id)=(1) already exists.',
    })
    expect(e).toMatchObject({ detail: 'Key (id)=(1) already exists.', hint: null })
    expect(e.message).not.toContain('Key (id)')
  })

  it('marks cut values on the record, by field, for rows and for documents', () => {
    const row: RecordData = { id: 'a', values: ['1', 'long te'], truncated: [['body']] }
    const doc: RecordData = {
      id: 'b',
      values: { _id: '1', address: { map: { street: 'long st' } } },
      truncated: [['address', 'street']],
    }
    expect(JSON.parse(JSON.stringify([row, doc]))).toEqual([row, doc])
    expect({ id: null, values: [] } satisfies RecordData).not.toHaveProperty('truncated')
  })

  it('lets a document engine implement the core without a query language', async () => {
    const session: Session = {
      server: { index: 2, engine: 'docs' },
      identity: { flavor: 'docs', version: '8.0', versionInt: 80000, comment: '' },
      scope: { level: 'namespace', path: [{ kind: 'database', name: 'app' }] },
      target: { connection: 7 },
      settings: {},
      transaction: null,
      async *execute() {},
      release() {},
      destroy() {},
    }
    const container = {
      server: 2,
      path: [
        { kind: 'database', name: 'app' },
        { kind: 'collection', name: 'c' },
      ],
    }
    const description: ContainerDescription = {
      ref: container,
      kind: 'collection',
      provenance: 'inferred',
      comment: null,
      fields: [],
      keys: [{ name: '_id_', primary: true, fields: [['_id']] }],
      indexes: [],
      relations: [],
      referencedBy: [],
      checks: [{ name: null, expression: '{"$jsonSchema":{"required":["name"]}}' }],
      rowEstimate: null,
      features: ['browse'],
    }
    const catalog: Pick<Catalog, 'describe'> = { describe: async () => description }
    const data: Pick<DataPort, 'count' | 'insertForm' | 'apply'> = {
      count: async (_s, req) => ({ value: 3, quality: req.mode === 'estimate' ? 'estimated' : 'exact' }),
      insertForm: async (_s, ref) => ({ container: ref, fields: [] }),
      apply: async (_s, change, opts) => ({
        atomicity: 'each',
        results: change.changes.map(() => ({
          affected: 1,
          id: 'x',
          ...(opts?.returning === true ? { record: { id: 'x', values: { _id: 'x' } } } : {}),
        })),
        executed: [],
      }),
    }
    const types: Pick<TypeCatalog, 'describe'> = {
      describe: async (_s, _scope, nativeType) => ({
        nativeType,
        rep: 'opaque',
        editor: 'text',
        operators: [],
        functions: [{ name: 'ObjectId()', takesValue: false }],
        alignRight: false,
      }),
    }
    expect((await catalog.describe(session, container)).checks).toHaveLength(1)
    expect(await data.count(session, { container, filter: null, mode: 'estimate' })).toEqual({
      value: 3,
      quality: 'estimated',
    })
    expect(await data.insertForm(session, container)).toEqual({ container, fields: [] })
    const applied = await data.apply(
      session,
      { container, changes: [{ op: 'insert', values: [] }] },
      { returning: true },
    )
    expect(applied.results[0]?.record).toEqual({ id: 'x', values: { _id: 'x' } })
    expect((await types.describe(session, container, 'objectId')).functions[0]?.takesValue).toBe(false)
  })

  it('lets an SQL engine leave out the formatter and the linter', () => {
    const port: SqlLanguagePort = {
      quoteIdentifier: (name) => `"${name}"`,
      quoteLiteral: (value) => `'${value}'`,
      qualify: (ref) => ref.path.map((p) => p.name).join('.'),
      split: (text) => [{ text, start: 0, end: text.length }],
      classify: () => ({
        type: 'SELECT',
        returnsRows: true,
        pageable: true,
        effect: 'read',
        standalone: false,
        switchesTo: null,
        reloads: false,
        target: null,
      }),
      rewrite: (statement, opts) =>
        opts.limit === undefined ? statement : `${statement} LIMIT ${opts.limit}`,
      editableSource: async () => null,
      compileFilter: async () => 'TRUE',
    }
    expect(port.format).toBeUndefined()
    expect(port.lint).toBeUndefined()
    expect(port.rewrite('SELECT 1', { limit: 5 }, {} as Session)).toBe('SELECT 1 LIMIT 5')
  })

  it('locks and unlocks a provisioned login without dropping it', async () => {
    const locked = new Set<string>()
    const provisioner: LoginProvisioner = {
      ensureLogin: async () => ({ created: true, passwordChanged: false }),
      loginName: (identity) => ({ name: identity }),
      lockLogin: async (_admin, login) => {
        locked.add(login.name)
        return { existed: true }
      },
      unlockLogin: async (_admin, login) => ({ existed: locked.delete(login.name) }),
    }
    const admin = {} as Session
    expect(await provisioner.lockLogin(admin, { name: 'u' })).toEqual({ existed: true })
    expect(await provisioner.unlockLogin(admin, { name: 'u', host: '%' })).toEqual({ existed: true })
    expect(await provisioner.unlockLogin(admin, { name: 'u' })).toEqual({ existed: false })
  })
})
