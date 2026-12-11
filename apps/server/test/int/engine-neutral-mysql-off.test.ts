import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  type Json,
  type NeutralApp,
  SQL,
  admin,
  createFixture,
  isMariaDb,
  neutralApp,
  q,
  unique,
} from './engine-neutral-mysql-support.ts'

/**
 * A MySQL or MariaDB server that does not ask for the engine-neutral API (the default): the
 * neutral routes pass every request on, as they did before the directive existed, and the MySQL
 * pages answer byte for byte what they answered then.
 *
 * The baseline files next to this one were recorded on the commit before the directive
 * (BMA_NZ_RECORD=1 writes them). What differs from one run to the next is replaced in an answer
 * before it is compared, and nothing else: the name of the run's database, the signatures made
 * with the session's secret, the time a statement took, the times the tables were created, the
 * cardinality the server estimates for an index and the server's version number.
 */
let db: string
let off: NeutralApp
let on: NeutralApp
let base: string
let mariadb: boolean

const RECORD = process.env.BMA_NZ_RECORD === '1'
const errorOf = (r: { json: Json }) => r.json.error as Json
const baselineFile = (flavor: string) =>
  fileURLToPath(new URL(`./engine-neutral-mysql-baseline.${flavor}.json`, import.meta.url))

/** The classic answers that are compared: what the MySQL pages read of a table and a database. */
const CLASSIC: ReadonlyArray<readonly [name: string, method: 'GET' | 'POST', path: string, body?: Json]> = [
  ['table structure', 'GET', '/databases/@DB@/tables/orders/structure'],
  ['table browse', 'POST', '/browse', { db: '@DB@', table: 'unique_only' }],
  ['query', 'POST', '/query', { db: '@DB@', sql: 'SELECT id, region FROM orders ORDER BY id' }],
  ['query error', 'POST', '/query', { db: '@DB@', sql: 'SELECT nope FROM orders' }],
]

/** An answer as it is compared: its status, its type and its body with the run's own values taken out. */
async function classic(app: NeutralApp, method: string, path: string, body?: Json): Promise<Json> {
  const text = (s: string) => s.replaceAll('@DB@', db)
  const r = await app.req(
    method,
    `/api/servers/1${text(path)}`,
    body === undefined ? undefined : JSON.parse(text(JSON.stringify(body))),
  )
  // the client read the answer as JSON; serialised again it is the text the server wrote
  const raw = JSON.stringify(r.json)
    .replaceAll(db, '@DB@')
    .replace(/\b[0-9a-f]{64}\b/g, '@SIG@')
    .replace(/"queryTime":[0-9.e-]+/g, '"queryTime":@T@')
    .replace(/Query took [0-9.]+ seconds/g, 'Query took @T@ seconds')
    .replace(/"version":\d+/g, '"version":@V@')
    .replace(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/g, '@AT@')
    .replace(/[A-Z][a-z]{2} \d\d, \d{4} at \d\d:\d\d [AP]M/g, '@AT@')
    .replace(/"cardinality":(\d+|null)/g, '"cardinality":@N@')
  return { status: r.status, type: r.res.headers.get('content-type'), body: raw }
}

beforeAll(async () => {
  mariadb = await isMariaDb()
  // the length of the name is the same in every run
  db = unique('off')
  await createFixture(db)
  base = `/api/servers/1/databases/${db}`
  off = neutralApp({})
  expect((await off.login()).status).toBe(200)
  if (!RECORD) {
    on = neutralApp()
    expect((await on.login()).status).toBe(200)
  }
})
afterAll(async () => {
  await off?.close()
  await on?.close()
  await admin(`DROP DATABASE IF EXISTS \`${db}\``)
})

describe('the directive is off (the default)', () => {
  it('the MySQL pages answer what they answered before the directive existed', async () => {
    const file = baselineFile(mariadb ? 'mariadb' : 'mysql')
    const got: Json = {}
    for (const [name, method, path, body] of CLASSIC) got[name] = await classic(off, method, path, body)
    if (RECORD) {
      writeFileSync(file, `${JSON.stringify(got, null, 1)}\n`)
      return
    }
    const recorded = JSON.parse(readFileSync(file, 'utf8')) as Json
    expect(Object.keys(got)).toEqual(Object.keys(recorded))
    for (const name of Object.keys(recorded)) expect([name, got[name]]).toEqual([name, recorded[name]])
  })

  it.skipIf(RECORD)('the neutral routes pass every request on', async () => {
    const ref = [{ kind: 'database', name: db }]
    const requests: Array<[string, string, Json?]> = [
      ['GET', `/api/servers/1/tree${q({ parent: ref })}`],
      ['GET', `/api/servers/1/search${q({ scope: ref, text: 'cust' })}`],
      ['GET', `${base}/completion`],
      ['GET', `${base}/types`],
      ['GET', `${base}/definition`],
      ['GET', `${base}/containers/orders`],
      ['GET', `${base}/tables/orders/insert-form`],
      ['GET', `${base}/tables/orders/definition`],
      ['POST', `${base}/tables/orders/browse`, {}],
      ['POST', `${base}/tables/orders/count`, {}],
      ['POST', `${base}/tables/orders/record`, { id: 'x.y' }],
      ['POST', `${base}/tables/orders/changes`, { changes: [] }],
      ['POST', `${base}/tables/orders/changes/preview`, { changes: [] }],
      ['POST', `${base}/execute`, { query: { language: SQL, text: 'select 1' } }],
      ['POST', '/api/servers/1/execute', { query: { language: SQL, text: 'select 1' } }],
      ['POST', '/api/servers/1/execute/cancel', { runId: 'x' }],
      ['GET', '/api/servers/1/accounts'],
      ['GET', '/api/servers/1/activity'],
      ['GET', `${base}/transfer/options`],
    ]
    for (const [method, path, body] of requests) {
      const answered = await on.req(method, path, body)
      const passed = await off.req(method, path, body)
      const where = `${method} ${path.replace(db, '@DB@')}`
      // with the directive the route is the neutral API's: it answers, says what the engine lacks,
      // or refuses what was sent
      const code = answered.status === 200 ? 'OK' : errorOf(answered)?.code
      expect([where, ['OK', 'UNSUPPORTED', 'VALIDATION'].includes(code)]).toEqual([where, true])
      // without it nothing of the neutral API answers: no such route among the MySQL pages
      expect([where, passed.status, errorOf(passed)?.code]).toEqual([where, 404, 'NOT_FOUND'])
    }
    // the addresses both have are the MySQL pages' again: their scope and their description of a table
    const scope = await off.get('/api/servers/1')
    expect(scope.status).toBe(200)
    expect(scope.json.neutral).toBeUndefined()
    expect(scope.json.tabs.length).toBeGreaterThan(2)
    expect((await on.get('/api/servers/1')).json.neutral).toBeDefined()
    // neither says anything of an engine in the list of servers: the login is the MySQL pages'
    for (const app of [off, on]) {
      const state = await app.get('/api/auth/state')
      expect(state.json.servers[0].engine).toBeUndefined()
    }
  })

  it.skipIf(RECORD)(
    'with the directive on, the MySQL routes the neutral API does not take answer the same',
    async () => {
      for (const [name, method, path, body] of CLASSIC) {
        expect([name, await classic(on, method, path, body)]).toEqual([
          name,
          await classic(off, method, path, body),
        ])
      }
    },
  )
})
