import { describe, expect, it } from 'vitest'
import { ErrorCode, ErrorEnvelope } from '../src/common.ts'
import {
  EngineBrowseRequest,
  EngineCancelRequest,
  EngineChangesRequest,
  EngineDefinitionQuery,
  EngineExecuteRequest,
  EngineSearchQuery,
  EngineTreeQuery,
} from '../src/engine.ts'

/** The requests of the engine-neutral API: what is accepted, what it defaults to, what is refused. */
describe('tree and search queries', () => {
  it('read a reference from a query-string parameter', () => {
    const parent = [
      { kind: 'database', name: 'd' },
      { kind: 'schema', name: 'a b' },
    ]
    expect(
      EngineTreeQuery.parse({ parent: JSON.stringify(parent), kinds: 'table,view', pos: '50', limit: '10' }),
    ).toEqual({
      parent,
      kinds: ['table', 'view'],
      pos: 50,
      limit: 10,
    })
    expect(EngineTreeQuery.parse({})).toEqual({ pos: 0, limit: 250 })
    expect(EngineSearchQuery.parse({ text: 'x' })).toEqual({ text: 'x', limit: 50, pos: 0 })
  })

  it('refuse what is not a reference', () => {
    expect(EngineTreeQuery.safeParse({ parent: '{not json' }).success).toBe(false)
    expect(EngineTreeQuery.safeParse({ parent: '"database"' }).success).toBe(false)
    expect(EngineTreeQuery.safeParse({ parent: JSON.stringify([{ kind: '', name: 'd' }]) }).success).toBe(
      false,
    )
    expect(EngineTreeQuery.safeParse({ limit: '0' }).success).toBe(false)
    expect(EngineTreeQuery.safeParse({ limit: '1001' }).success).toBe(false)
    expect(EngineSearchQuery.safeParse({}).success).toBe(false)
  })
})

describe('browse requests', () => {
  it('default to the first page with a count', () => {
    expect(EngineBrowseRequest.parse({})).toEqual({
      filter: null,
      sort: [],
      page: { offset: 0, limit: 25 },
      count: 'auto',
    })
  })

  it('take a filter tree, and a raw node for the server to decide on', () => {
    const filter = {
      and: [
        { field: ['a'], op: 'eq', value: '1' },
        {
          not: {
            or: [
              { field: ['b', 'c'], op: 'in', values: ['x', null] },
              { raw: { language: 'sql', text: 'a > 1' } },
            ],
          },
        },
      ],
    }
    expect(EngineBrowseRequest.parse({ filter }).filter).toEqual(filter)
    expect(EngineBrowseRequest.parse({ page: { after: null, limit: 5 } }).page).toEqual({
      after: null,
      limit: 5,
    })
  })

  it('refuse a malformed filter, sort or page', () => {
    for (const body of [
      { filter: { field: [], op: 'eq' } },
      { filter: { field: ['a'] } },
      { filter: { and: 'x' } },
      { filter: 'a = 1' },
      { sort: [{ field: ['a'], dir: 'up' }] },
      { page: { offset: -1, limit: 10 } },
      { page: { offset: 0, limit: 10_001 } },
      { truncate: 0 },
      { count: 'guess' },
    ]) {
      expect([JSON.stringify(body), EngineBrowseRequest.safeParse(body).success]).toEqual([
        JSON.stringify(body),
        false,
      ])
    }
  })
})

describe('change requests', () => {
  it('take the changes of one container', () => {
    const changes = [
      {
        op: 'insert',
        values: [
          { field: ['a'], value: '1' },
          { field: ['b'], value: null, useDefault: true },
        ],
      },
      { op: 'update', id: 'sig.id', set: [{ field: ['a'], value: { b64: 'AA==', bytes: 1 } }] },
      { op: 'delete', id: 'sig.id' },
    ]
    expect(EngineChangesRequest.parse({ changes })).toEqual({ changes, returning: false })
  })

  it('refuse a change that is not one', () => {
    for (const changes of [
      'x',
      [{ op: 'truncate' }],
      [{ op: 'update', set: [{ field: ['a'], value: '1' }] }],
      [{ op: 'insert', values: [{ field: ['a'], value: 1 }] }],
      [
        {
          op: 'insert',
          values: [
            { field: ['a'], value: '1' },
            { field: ['a'], value: '2' },
          ],
        },
      ],
    ]) {
      expect([JSON.stringify(changes), EngineChangesRequest.safeParse({ changes }).success]).toEqual([
        JSON.stringify(changes),
        false,
      ])
    }
  })
})

describe('console and definition requests', () => {
  it('execute defaults, and the names a tab or a run may have', () => {
    expect(EngineExecuteRequest.parse({ query: { language: 'sql', text: 'select 1' } })).toEqual({
      query: { language: 'sql', text: 'select 1' },
      limit: 1000,
      count: false,
      history: false,
      offset: 0,
      onError: 'stop',
      truncate: 1048576,
    })
    expect(EngineExecuteRequest.safeParse({ query: { language: 'sql', text: '' }, tab: 'a b' }).success).toBe(
      false,
    )
    expect(EngineExecuteRequest.safeParse({ query: { language: '', text: '' } }).success).toBe(false)
    expect(EngineExecuteRequest.safeParse({ query: { language: 'sql', text: '' }, limit: 0 }).success).toBe(
      false,
    )
    // parameters are the server's, never the client's
    expect(
      EngineExecuteRequest.parse({ query: { language: 'sql', text: '$1', params: ['x'] } }).query,
    ).toEqual({
      language: 'sql',
      text: '$1',
    })
  })

  it('a cancel names a tab or a run', () => {
    expect(EngineCancelRequest.safeParse({}).success).toBe(false)
    expect(EngineCancelRequest.parse({ runId: 'r' })).toEqual({ runId: 'r' })
  })

  it('definition flags come from the query string', () => {
    expect(
      EngineDefinitionQuery.parse({ owner: '0', privileges: 'false', ifNotExists: '1', drop: 'true' }),
    ).toEqual({
      owner: false,
      privileges: false,
      ifNotExists: true,
      drop: true,
    })
    expect(EngineDefinitionQuery.parse({})).toEqual({})
  })
})

describe('the error envelope', () => {
  it('carries an engine error and a missing capability', () => {
    expect(ErrorCode.options).toEqual(expect.arrayContaining(['ENGINE_ERROR', 'UNSUPPORTED', 'MYSQL_ERROR']))
    const engine = {
      error: {
        code: 'ENGINE_ERROR',
        message: 'm',
        engine: 'postgresql',
        kind: 'permission',
        sqlstate: '42501',
        detail: 'd',
        hint: 'h',
        position: 0,
      },
    }
    expect(ErrorEnvelope.parse(engine)).toEqual(engine)
    const unsupported = { error: { code: 'UNSUPPORTED', message: 'm', capability: 'paging.cursor' } }
    expect(ErrorEnvelope.parse(unsupported)).toEqual(unsupported)
  })
})
