import { describe, expect, it } from 'vitest'
import {
  EngineAccountChangeRequest,
  EngineExplainRequest,
  EngineMaintenanceRequest,
  EngineObjectChangeRequest,
  EngineOptionValues,
  EngineSettingRequest,
  EngineSignalRequest,
  EngineStatementsQuery,
} from '../src/engine-admin.ts'
import { EngineBulkImportQuery, EngineExportRequest, EngineImportQuery } from '../src/engine-transfer.ts'

/** The requests of the administration and transfer routes: what is accepted, defaulted and refused. */
const db = [{ kind: 'database', name: 'd' }]
const table = [...db, { kind: 'schema', name: 'public' }, { kind: 'table', name: 't' }]

describe('option values', () => {
  it('are cells by name', () => {
    expect(EngineOptionValues.parse({ a: 'x', b: null, c: { t: 'bool', v: 'true' } })).toEqual({
      a: 'x',
      b: null,
      c: { t: 'bool', v: 'true' },
    })
  })

  it('refuse what is not a cell', () => {
    expect(EngineOptionValues.safeParse({ a: 1 }).success).toBe(false)
    expect(EngineOptionValues.safeParse({ a: { t: 'nothing' } }).success).toBe(false)
    expect(EngineOptionValues.safeParse({ '': 'x' }).success).toBe(false)
  })
})

describe('administration requests', () => {
  it('pass an engine-specific change through with its tag', () => {
    const change = { kind: 'create', name: 'r', attributes: { login: true }, password: 'p' }
    expect(EngineAccountChangeRequest.parse({ change })).toEqual({ change })
    expect(EngineAccountChangeRequest.safeParse({ change: {} }).success).toBe(false)
    expect(
      EngineAccountChangeRequest.safeParse({ change: { kind: 'x', blob: 'x'.repeat(1024 * 1024) } }).success,
    ).toBe(false)
  })

  it('name a session by its id as text', () => {
    expect(EngineSignalRequest.parse({ id: '4711' })).toEqual({ id: '4711' })
    expect(EngineSignalRequest.safeParse({ id: 4711 }).success).toBe(false)
  })

  it('set or reset a setting in a scope', () => {
    expect(EngineSettingRequest.parse({ name: 'work_mem', value: '8MB' })).toEqual({
      name: 'work_mem',
      value: '8MB',
    })
    const scope = { level: 'stored', database: 'd', account: null }
    expect(EngineSettingRequest.parse({ name: 'work_mem', value: null, scope })).toEqual({
      name: 'work_mem',
      value: null,
      scope,
    })
    expect(
      EngineSettingRequest.safeParse({ name: 'x', value: '1', scope: { level: 'stored', database: 'd' } })
        .success,
    ).toBe(false)
    expect(
      EngineSettingRequest.safeParse({ name: 'x', value: '1', scope: { level: 'session' } }).success,
    ).toBe(false)
  })

  it('read the limit of the statement statistics from a query string', () => {
    expect(EngineStatementsQuery.parse({ limit: '20', orderBy: 'calls' })).toEqual({
      limit: 20,
      orderBy: 'calls',
    })
    expect(EngineStatementsQuery.safeParse({ limit: '0' }).success).toBe(false)
  })

  it('take an operation on an object and a statement to plan', () => {
    expect(EngineMaintenanceRequest.parse({ ref: table, operation: 'analyze' })).toEqual({
      ref: table,
      operation: 'analyze',
    })
    expect(EngineMaintenanceRequest.safeParse({ ref: table, operation: '' }).success).toBe(false)
    expect(EngineExplainRequest.parse({ query: { language: 'sql', text: 'select 1' } })).toMatchObject({
      analyze: false,
      preview: false,
    })
  })

  it('take a create, an alter or a drop of an object, and not nothing', () => {
    const props = { kind: 'schema', values: { name: 's' } }
    expect(EngineObjectChangeRequest.safeParse({ ref: db, before: null, after: props }).success).toBe(true)
    expect(EngineObjectChangeRequest.safeParse({ ref: db, before: props, after: null }).success).toBe(true)
    expect(EngineObjectChangeRequest.safeParse({ ref: db, before: null, after: null }).success).toBe(false)
  })
})

describe('transfer requests', () => {
  it('default a dump to the whole database, uncompressed', () => {
    expect(EngineExportRequest.parse({ kind: 'dump' })).toEqual({
      kind: 'dump',
      objects: [],
      options: {},
      compression: 'none',
    })
  })

  it('take a container or a query as the source of a bulk export', () => {
    expect(
      EngineExportRequest.parse({
        kind: 'bulk',
        source: { container: table },
        format: 'csv',
        compression: 'gzip',
      }),
    ).toMatchObject({ source: { container: table }, compression: 'gzip' })
    expect(
      EngineExportRequest.safeParse({
        kind: 'bulk',
        source: { query: { language: 'sql', text: 'select 1' } },
        format: 'csv',
      }).success,
    ).toBe(true)
    expect(EngineExportRequest.safeParse({ kind: 'bulk', source: {}, format: 'csv' }).success).toBe(false)
    expect(EngineExportRequest.safeParse({ kind: 'dump', compression: 'bzip2' }).success).toBe(false)
  })

  it('read the options of an import from the query string as JSON', () => {
    expect(EngineImportQuery.parse({})).toEqual({ onError: 'stop' })
    expect(
      EngineImportQuery.parse({
        onError: 'continue',
        options: JSON.stringify({ singleTransaction: { t: 'bool', v: 'true' } }),
      }),
    ).toEqual({ onError: 'continue', options: { singleTransaction: { t: 'bool', v: 'true' } } })
    expect(EngineImportQuery.safeParse({ options: '{not json' }).success).toBe(false)
    expect(EngineBulkImportQuery.parse({ fields: '["a","b"]' })).toEqual({
      format: 'csv',
      fields: ['a', 'b'],
    })
  })
})
