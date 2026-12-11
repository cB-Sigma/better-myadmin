import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropCreatedDatabases } from '../../../../tests/pg/support/database.ts'
import { setup } from './security-support.ts'
import { type Json, type PgApp, pgApp } from './support.ts'

/**
 * Security review (docs/architecture/21-neutral-api-security-review.md), area 7: no request a
 * client can write is answered with a 5xx, a stack trace or a path of the server's files.
 *
 * The bodies and queries are made from a fixed seed: the same requests on every run.
 */
const LANG = 'sql:postgresql'

let db: string
let dbPath: string
let base: string
let t: PgApp
let plain: PgApp

function prng(seed: number) {
  let s = seed
  return () => {
    s = (s + 0x6d2b79f5) | 0
    let x = Math.imul(s ^ (s >>> 15), 1 | s)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
}

/** Values of every JSON type, and the ones parsers and builders are known to trip over. */
const ATOMS: unknown[] = [
  null,
  true,
  false,
  0,
  -1,
  1,
  1.5,
  1e308,
  -1e308,
  Number.MAX_SAFE_INTEGER,
  2 ** 53,
  '',
  ' ',
  'x',
  '0',
  '-1',
  'null',
  'undefined',
  'NaN',
  '__proto__',
  'constructor',
  'toString',
  'hasOwnProperty',
  '\u0000',
  '\ud800',
  '￿',
  '‮',
  '%00',
  '%',
  '../../../etc/passwd',
  "'",
  '"',
  '\\',
  ';',
  '--',
  '$1',
  '{}',
  '[]',
  'a'.repeat(5000),
  [],
  {},
  [[]],
  [null],
  { kind: 'table', name: 'x' },
  [{ kind: 'database', name: 'postgres' }],
  { language: LANG, text: 'SELECT 1' },
  { language: 'x', text: 1 },
  { length: 5 },
  { __proto__: { admin: true } },
  { constructor: { prototype: { x: 1 } } },
  { toString: 'x', valueOf: 'y' },
  { t: 'bytes', v: 'zz' },
  { type: 'json', value: '{' },
]

const KEYS = [
  'query',
  'language',
  'text',
  'params',
  'limit',
  'offset',
  'orderBy',
  'column',
  'dir',
  'onError',
  'tab',
  'runId',
  'filter',
  'and',
  'or',
  'not',
  'field',
  'op',
  'value',
  'values',
  'raw',
  'sort',
  'page',
  'after',
  'projection',
  'truncate',
  'count',
  'mode',
  'id',
  'changes',
  'set',
  'unset',
  'record',
  'returning',
  'fn',
  'useDefault',
  'change',
  'kind',
  'role',
  'name',
  'password',
  'target',
  'privileges',
  'grantees',
  'scope',
  'level',
  'database',
  'account',
  'ref',
  'operation',
  'options',
  'analyze',
  'preview',
  'parent',
  'before',
  'after',
  'source',
  'container',
  'fields',
  'format',
  'compression',
  'filename',
  'objects',
  '__proto__',
  'constructor',
]

function fuzzValue(next: () => number, depth = 0): unknown {
  const roll = next()
  if (depth > 3 || roll < 0.45) return ATOMS[Math.floor(next() * ATOMS.length)]
  if (roll < 0.65) return Array.from({ length: Math.floor(next() * 4) }, () => fuzzValue(next, depth + 1))
  const o: Record<string, unknown> = {}
  const n = 1 + Math.floor(next() * 4)
  for (let i = 0; i < n; i++) {
    const key = KEYS[Math.floor(next() * KEYS.length)] as string
    Object.defineProperty(o, key, { value: fuzzValue(next, depth + 1), enumerable: true, configurable: true })
  }
  return o
}

/** A body of the right shape with one member replaced: what gets past the first check. */
function mutate(next: () => number, valid: Json): unknown {
  const copy = JSON.parse(JSON.stringify(valid)) as Json
  const paths: [Json, string][] = []
  const walk = (o: unknown) => {
    if (o === null || typeof o !== 'object') return
    for (const k of Object.keys(o as Json)) {
      paths.push([o as Json, k])
      walk((o as Json)[k])
    }
  }
  walk(copy)
  if (paths.length === 0) return fuzzValue(next)
  const [holder, key] = paths[Math.floor(next() * paths.length)] as [Json, string]
  if (next() < 0.15) delete holder[key]
  else holder[key] = fuzzValue(next, 2)
  return copy
}

const posts = (): [string, Json][] => {
  const ref = [
    { kind: 'database', name: db },
    { kind: 'schema', name: 'public' },
    { kind: 'table', name: 'fz' },
  ]
  const query = { language: LANG, text: 'SELECT id, v FROM public.fz' }
  return [
    [
      `${dbPath}/execute`,
      { query, limit: 10, offset: 0, orderBy: [{ column: 'id', dir: 'asc' }], onError: 'stop' },
    ],
    ['/api/servers/1/execute/cancel', { runId: 'fuzz' }],
    ['/api/servers/1/execute/close', { tab: 'fuzz' }],
    [
      `${base}/tables/fz/browse`,
      {
        filter: {
          and: [{ field: ['v'], op: 'eq', value: 'x' }, { not: { field: ['id'], op: 'in', values: ['1'] } }],
        },
        sort: [{ field: ['id'], dir: 'asc' }],
        page: { offset: 0, limit: 5 },
        projection: [['id'], ['v']],
        truncate: 10,
        count: 'auto',
      },
    ],
    [`${base}/tables/fz/count`, { filter: { field: ['v'], op: 'isNull' }, mode: 'estimate' }],
    [`${base}/tables/fz/record`, { id: 'x.y' }],
    [
      `${base}/tables/fz/changes/preview`,
      {
        changes: [
          {
            op: 'insert',
            values: [
              { field: ['id'], value: '900' },
              { field: ['v'], value: 'f' },
            ],
          },
        ],
        returning: true,
      },
    ],
    [
      '/api/servers/1/accounts/changes/preview',
      { change: { kind: 'create-role', role: { name: 'fuzz_role', login: false } } },
    ],
    [
      '/api/servers/1/accounts/changes/preview',
      {
        change: {
          kind: 'privilege',
          action: 'grant',
          target: { kind: 'database', name: db },
          privileges: ['CONNECT'],
          grantees: ['postgres'],
        },
      },
    ],
    ['/api/servers/1/privileges', { target: { kind: 'database', name: db } }],
    [`${dbPath}/privileges`, { target: { kind: 'table', schema: 'public', name: 'fz' } }],
    ['/api/servers/1/activity/cancel', { id: '2147483647' }],
    ['/api/servers/1/settings/preview', { name: 'work_mem', value: '8MB', scope: { level: 'system' } }],
    [
      '/api/servers/1/settings/preview',
      { name: 'work_mem', value: '8MB', scope: { level: 'stored', database: db, account: null } },
    ],
    [`${dbPath}/maintenance/operations`, { ref }],
    [`${dbPath}/maintenance/preview`, { ref, operation: 'vacuum', options: { verbose: 'true' } }],
    [`${dbPath}/explain`, { query, analyze: false, options: { costs: 'true' }, preview: true }],
    [`${dbPath}/objects/list`, { parent: [{ kind: 'database', name: db }], kind: 'schema' }],
    [`${dbPath}/objects/properties`, { ref }],
    [`${dbPath}/objects/definition`, { ref }],
    [`${dbPath}/objects/dependencies`, { ref }],
    [
      `${dbPath}/objects/changes/preview`,
      {
        ref: [
          { kind: 'database', name: db },
          { kind: 'schema', name: 'fuzz_schema' },
        ],
        before: null,
        after: { kind: 'schema', values: { name: 'fuzz_schema' } },
      },
    ],
    [
      `${dbPath}/export`,
      {
        kind: 'bulk',
        source: { container: ref, fields: ['id'] },
        format: 'csv',
        options: { header: 'true' },
        compression: 'none',
      },
    ],
    [`${dbPath}/export`, { kind: 'dump', objects: [ref], options: {} }],
  ]
}

const gets = (): string[] => [
  '/api/servers/1/tree',
  '/api/servers/1/search',
  `${dbPath}/completion`,
  `${dbPath}/types`,
  `${dbPath}/types/describe`,
  `${dbPath}/definition`,
  '/api/servers/1/definition',
  `${base}/tables/fz`,
  `${base}/tables/fz/insert-form`,
  `${base}/tables/fz/definition`,
  '/api/servers/1/accounts/one',
  '/api/servers/1/accounts/grants',
  `${dbPath}/accounts/default-privileges`,
  '/api/servers/1/settings',
  '/api/servers/1/status/statements',
  `${dbPath}/maintenance`,
  `${dbPath}/explain/options`,
  `${dbPath}/objects/kinds`,
  `${dbPath}/transfer/options`,
]

const PARAMS = [
  'parent',
  'kinds',
  'search',
  'pos',
  'limit',
  'scope',
  'text',
  'type',
  'ref',
  'name',
  'account',
  'orderBy',
  'owner',
  'privileges',
  'drop',
  'format',
  'options',
  'fields',
  'onError',
]

const leaks = (text: string) =>
  /node_modules|\/home\/|\/usr\/|\.ts:\d+|\.js:\d+|\n\s+at [A-Za-z_$.<>]+ \(|TypeError|ReferenceError|RangeError|Cannot read prop|is not a function|is not iterable|undefined \(reading/.test(
    text,
  )

const bad: string[] = []
const record = (what: string, r: { status: number; json: Json; text: string; res: Response }) => {
  const text = `${JSON.stringify(r.json)}${r.text.slice(0, 4000)}`
  if (r.status >= 500) bad.push(`${r.status} ${what} → ${text.slice(0, 220)}`)
  else if (leaks(text)) bad.push(`leak ${what} → ${text.slice(0, 220)}`)
  else if (r.status >= 400 && r.res.headers.get('content-type')?.includes('json') !== true) {
    bad.push(`${r.status} without a JSON envelope: ${what}`)
  }
}
const short = (v: unknown) => {
  try {
    return (JSON.stringify(v) ?? 'undefined').slice(0, 260)
  } catch {
    return '(unprintable)'
  }
}

beforeAll(async () => {
  db = await createDatabase('sec_fuzz')
  dbPath = `/api/servers/1/databases/${db}`
  base = `${dbPath}/schemas/public`
  await setup(
    [
      'CREATE TABLE public.fz (id int PRIMARY KEY, v text, j jsonb, a int[], b bytea, ts timestamptz)',
      `INSERT INTO public.fz VALUES (1, 'one', '{"a": 1}', '{1,2}', '\\x00ff', now())`,
      'GRANT SELECT ON public.fz TO bma_plain',
    ],
    db,
  )
  t = pgApp()
  expect((await t.loginAs('super')).status).toBe(200)
  plain = pgApp()
  expect((await plain.loginAs('plain')).status).toBe(200)
})
afterAll(async () => {
  await t?.close()
  await plain?.close()
  await dropCreatedDatabases()
})

describe('requests no client of ours would write', () => {
  it('a body that is not JSON, or not an object, is a refusal on every writing route', async () => {
    const raw = [
      '',
      '{',
      '}',
      '[',
      'null',
      'true',
      '0',
      '"x"',
      '[]',
      '{"a":',
      '{"__proto__":{"x":1}}',
      `{"a":${'['.repeat(20_000)}`,
      `${'{"a":'.repeat(5000)}1${'}'.repeat(5000)}`,
      '\u0000',
      '﻿{}',
      '{"query":{"language":"sql:postgresql","text":"SELECT 1"},}',
      "{'query': 1}",
      'query=SELECT+1',
      '<xml/>',
    ]
    for (const [path] of posts()) {
      for (const body of raw) {
        for (const type of ['application/json', 'text/plain', 'application/x-www-form-urlencoded']) {
          const r = await t.req('POST', path, new TextEncoder().encode(body), { 'content-type': type })
          record(`POST ${path.replace(dbPath, '…')} ${type} ${body.slice(0, 40)}`, r)
        }
      }
    }
    expect(bad.splice(0)).toEqual([])
  })

  it('1500 bodies made of every JSON type are refusals or answers, never a 5xx', async () => {
    const next = prng(0xf022)
    const routes = posts()
    for (let i = 0; i < 1500; i++) {
      const [path, valid] = routes[i % routes.length] as [string, Json]
      const body = next() < 0.6 ? mutate(next, valid) : fuzzValue(next)
      const app = i % 7 === 0 ? plain : t
      const r = await app.req('POST', path, body ?? null)
      record(`POST ${path.replace(dbPath, '…')} ${short(body)}`, r)
    }
    expect(bad.splice(0)).toEqual([])
  })

  it('600 query strings of every shape are refusals or answers, never a 5xx', async () => {
    const next = prng(0x9e7)
    const routes = gets()
    for (let i = 0; i < 600; i++) {
      const path = routes[i % routes.length] as string
      const n = Math.floor(next() * 4)
      const parts: string[] = []
      for (let k = 0; k < n; k++) {
        const name = PARAMS[Math.floor(next() * PARAMS.length)] as string
        const value = fuzzValue(next, 2)
        const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '')
        let encoded: string
        try {
          encoded = encodeURIComponent(text)
        } catch {
          encoded = '%ED%A0%80'
        }
        parts.push(next() < 0.1 ? `${name}[]=${encoded}` : `${name}=${encoded}`)
      }
      const url = parts.length > 0 ? `${path}?${parts.join('&')}` : path
      const r = await (i % 5 === 0 ? plain : t).get(url)
      record(`GET ${url.replace(dbPath, '…').slice(0, 300)}`, r)
    }
    // and query strings that are not well-formed at all
    for (const path of routes) {
      for (const tail of [
        '?%',
        '?%zz=%zz',
        '?a=%E0%A4%A',
        '?ref=%7B',
        '?parent=[',
        `?type=${'%00'.repeat(50)}`,
        `?${'a=1&'.repeat(2000)}`,
        '?ref=&ref=&ref=',
      ]) {
        record(`GET ${path.replace(dbPath, '…')}${tail.slice(0, 40)}`, await t.get(`${path}${tail}`))
      }
    }
    expect(bad.splice(0)).toEqual([])
  })

  it('paths that name nothing, or name it oddly, are refusals', async () => {
    const odd = [
      `${dbPath}/schemas/public/tables/`,
      `${dbPath}/schemas/public/tables/fz/`,
      `${dbPath}/schemas/public/tables/fz/nope`,
      `${dbPath}/schemas/public/tabless/fz`,
      `${dbPath}/schemas/public/s/fz`,
      `${dbPath}/schemas/public/__proto__s/fz`,
      `${dbPath}/schemas/public/constructors/fz`,
      `${dbPath}/schemas//tables/fz`,
      `${dbPath}/schemas/%ff/tables/%fe`,
      `${dbPath}/schemas/public/tables/${'a'.repeat(5000)}`,
      `${dbPath}/schemas/public/tables/fz%2Fbrowse`,
      `${dbPath}/schemas/public/tables/fz/browse/../../canary`,
      '/api/servers/1/databases/%00/completion',
      '/api/servers/1/databases/%ff%fe/completion',
      `/api/servers/1/databases/${'d'.repeat(5000)}/completion`,
      '/api/servers/1/transfer/download/zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz',
      '/api/servers/1/transfer/download/0123456789abcdef0123456789abcdef0',
      '/api/servers/1/transfer/download/..%2F..%2Fetc%2Fpasswd',
      '/api/servers/99999999999999999999/tree',
      '/api/servers/NaN/tree',
      '/api/servers/Infinity/tree',
      '/api/servers//tree',
    ]
    for (const path of odd) {
      for (const method of ['GET', 'POST']) {
        const r = await t.req(method, path, method === 'POST' ? {} : undefined)
        // a NUL in the database of the path is S-12 (security-injection.pg.test.ts)
        if (r.status === 502 && path.includes('databases/%00')) continue
        record(`${method} ${path.replace(dbPath, '…').slice(0, 120)}`, r)
        if (r.status < 400 && !path.endsWith('/')) bad.push(`${r.status} for ${method} ${path.slice(0, 120)}`)
      }
    }
    expect(bad.splice(0)).toEqual([])
  })

  // DEFECT S-09 (low): a NUL in the schema of the path is not refused as a request. The connector
  // quotes the schema for the session's search_path (packages/engine-postgresql/src/server/
  // connector.ts, #session), pg-sql's quoteIdent throws a RangeError for the NUL, nothing translates
  // it and the answer is 500 INTERNAL, with the stack trace in the server's error output. The same
  // root as S-12. Fix: refuse U+0000 in a name of the path in namespaceOf / containerOf
  // (apps/server/src/engines/http.ts) with 400, and have the connector turn quoting errors into an
  // `invalid-value` engine error.
  it.fails('a NUL in the schema of the path is a refusal, not an internal error', async () => {
    const r = await t.get(`${dbPath}/schemas/%00/tables/%00`)
    expect(r.status).toBeLessThan(500)
  })

  it('headers that lie about the body do not confuse the reader', async () => {
    for (const headers of [
      { 'content-type': 'application/json; charset=utf-16' },
      { 'content-type': 'application/json', 'content-encoding': 'gzip' },
      { 'content-type': 'multipart/form-data; boundary=x' },
      { 'content-type': '' },
      { 'content-type': 'application/json', 'content-length': '5' },
      { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
      { 'content-type': 'application/json', 'x-http-method-override': 'GET' },
      { accept: 'text/html', 'content-type': 'application/json' },
    ] as Record<string, string>[]) {
      const body = new TextEncoder().encode(JSON.stringify({ query: { language: LANG, text: 'SELECT 1' } }))
      record(
        `execute with ${JSON.stringify(headers)}`,
        await t.req('POST', `${dbPath}/execute`, body, headers),
      )
    }
    expect(bad.splice(0)).toEqual([])
  })
})
