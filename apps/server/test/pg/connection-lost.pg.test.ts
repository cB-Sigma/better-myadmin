import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropCreatedDatabases } from '../../../../tests/pg/support/database.ts'
import { type Json, type PgApp, admin, connectionsOf, pgApp, pgConfig, until } from './support.ts'

/**
 * A backend of the application that the server ends (Activity → terminate, DROP DATABASE … WITH
 * (FORCE), an administrator, a restart): the request that ran on it gets an error of the engine,
 * the application goes on, and the next request works. An unhandled 'error' event of a database
 * client, which would end the server process, fails this suite.
 */
const LANG = 'sql:postgresql'
const APP = `bmah lost ${process.pid}`

let db: string
let t: PgApp
let dbPath: string

const run = (text: string, more: Json = {}, path = `${dbPath}/execute`) =>
  t.post(path, { query: { language: LANG, text }, ...more })
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms))

/** Terminates the application's backend that runs a statement containing `mark`. */
async function terminateRunning(mark: string): Promise<void> {
  const found = await until(async () => {
    const rows = await admin(
      `SELECT pg_catalog.pg_terminate_backend(pid)::text FROM pg_stat_activity
        WHERE application_name = $1 AND state = 'active' AND query LIKE $2`,
      [APP, `%${mark}%`],
    )
    return rows.length > 0
  }, 10_000)
  if (!found) throw new Error(`no backend ran ${mark}`)
}
const terminateAll = () =>
  admin(
    'SELECT pg_catalog.pg_terminate_backend(pid)::text FROM pg_stat_activity WHERE application_name = $1',
    [APP],
  )
const alive = async () => {
  const r = await run('select 1')
  expect(r.status).toBe(200)
  expect(r.json.statements[0].rows).toEqual([['1']])
}

beforeAll(async () => {
  db = await createDatabase('lost')
  dbPath = `/api/servers/1/databases/${db}`
  for (const statement of [
    'CREATE TABLE public.t (n integer PRIMARY KEY)',
    'INSERT INTO public.t SELECT g FROM generate_series(1, 20) g',
    'CREATE VIEW public.slow_v AS SELECT g AS n, pg_sleep(0.002)::text AS /* slow view */ s FROM generate_series(1, 50000) g',
  ]) {
    await admin(statement, undefined, db)
  }
  t = pgApp(pgConfig({ application_name: APP }))
  expect((await t.loginAs('super')).status).toBe(200)
})
afterAll(async () => {
  await t?.close()
  await dropCreatedDatabases()
})

describe('a terminated backend', () => {
  it('under a statement on a pooled session', async () => {
    const running = run("select pg_sleep(30), 'lost pooled'; select 2")
    await terminateRunning('lost pooled')
    const r = await running
    expect(r.status).toBe(200)
    expect(r.json.statements[0].error).toMatchObject({ kind: 'connection', sqlState: '57P01' })
    expect(r.json).toMatchObject({ skipped: 1, transaction: null, sessionLost: false })
    await alive()
  })

  it('under a statement of a console tab: the session and its transaction are reported lost', async () => {
    const tab = `lost-${process.pid}`
    expect((await run('begin; create temp table mine (n int)', { tab })).json.transaction).toBe('open')
    const running = run("select pg_sleep(30), 'lost tab'", { tab })
    await terminateRunning('lost tab')
    const r = await running
    expect(r.json.statements[0].error).toMatchObject({ kind: 'connection', sqlState: '57P01' })
    expect(r.json).toMatchObject({ transaction: null, sessionLost: true, transactionLost: true })
    // the tab starts another session; nothing of the old one is there
    const next = await run('select count(*) from mine', { tab })
    expect(next.json.statements[0].error).toMatchObject({ sqlState: '42P01' })
    expect(next.json.sessionLost).toBeUndefined()
    await t.post('/api/servers/1/execute/close', { tab })
  })

  it('while a console tab waits with an open transaction', async () => {
    const tab = `idle-${process.pid}`
    expect((await run('begin; create temp table kept (n int)', { tab })).json.transaction).toBe('open')
    await terminateAll()
    await wait(300)
    const r = await run('select count(*) from kept', { tab })
    expect(r.status).toBe(502)
    expect(r.json.error).toMatchObject({
      code: 'ENGINE_ERROR',
      kind: 'connection',
      sessionLost: true,
      transactionLost: true,
    })
    expect(['57P01', '08006']).toContain(r.json.error.sqlstate)
    expect((await run('select 1', { tab })).json.statements[0].rows).toEqual([['1']])
    await t.post('/api/servers/1/execute/close', { tab })
    await alive()
  })

  it('under a browse', async () => {
    const browsing = t.post(`${dbPath}/schemas/public/views/slow_v/browse`, {
      page: { offset: 0, limit: 1000 },
      count: 'none',
    })
    await terminateRunning('slow_v')
    const r = await browsing
    expect(r.status).toBe(502)
    expect(r.json.error).toMatchObject({ code: 'ENGINE_ERROR', kind: 'connection', sqlstate: '57P01' })
    await alive()
  })

  it('under an export', async () => {
    const ticket = await t.post(`${dbPath}/export`, {
      kind: 'bulk',
      source: {
        container: [
          { kind: 'database', name: db },
          { kind: 'schema', name: 'public' },
          { kind: 'view', name: 'slow_v' },
        ],
      },
      format: 'csv',
    })
    expect(ticket.status, JSON.stringify(ticket.json)).toBe(200)
    const file = t.get(`/api/servers/1/transfer/download/${ticket.json.id}`).catch((e: unknown) => e)
    await terminateRunning('slow_v')
    // the file ends early, or the request fails: either way the application answers the next one
    await file
    await alive()
  })

  it('under an import', async () => {
    const script = new TextEncoder().encode(
      "INSERT INTO public.t VALUES (100);\nSELECT pg_sleep(30), 'lost import';\nINSERT INTO public.t VALUES (101);\n",
    )
    const importing = t.req('POST', `${dbPath}/import`, script)
    await terminateRunning('lost import')
    const r = await importing
    const events = r.text
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l) as Json)
    const last = events[events.length - 1] as Json
    expect(['done', 'failed']).toContain(last.kind ?? last.type)
    expect(JSON.stringify(events)).toMatch(/57P01|connection/i)
    await alive()
    expect((await admin('SELECT count(*)::text FROM public.t WHERE n = 101', undefined, db))[0]?.[0]).toBe(
      '0',
    )
  })

  it('while its connections wait in the pool', async () => {
    await alive()
    await wait(100)
    await terminateAll()
    await wait(300)
    await alive()
    expect((await t.get(`${dbPath}/schemas/public/tables/t`)).status).toBe(200)
  })

  it('DROP DATABASE … WITH (FORCE) under open sessions', async () => {
    const gone = await createDatabase('lost_gone')
    const path = `/api/servers/1/databases/${gone}`
    const tab = `gone-${process.pid}`
    expect((await run('begin; create temp table x (n int)', { tab }, `${path}/execute`)).status).toBe(200)
    expect((await run('select 1', {}, `${path}/execute`)).status).toBe(200)
    const running = run("select pg_sleep(30), 'lost forced'", {}, `${path}/execute`)
    await until(
      async () =>
        (
          await admin(
            `SELECT 1 FROM pg_stat_activity WHERE query LIKE '%lost forced%' AND state = 'active' AND application_name = $1`,
            [APP],
          )
        ).length > 0,
    )
    await admin(`DROP DATABASE "${gone}" WITH (FORCE)`)
    expect((await running).json.statements[0].error).toMatchObject({ kind: 'connection', sqlState: '57P01' })
    await wait(300)
    const lost = await run('select 1', { tab }, `${path}/execute`)
    expect(lost.status).toBe(502)
    expect(lost.json.error).toMatchObject({ kind: 'connection', sessionLost: true, transactionLost: true })
    const after = await run('select 1', {}, `${path}/execute`)
    expect(after.status).toBe(404)
    expect(after.json.error).toMatchObject({ code: 'ENGINE_ERROR', sqlstate: '3D000' })
    await alive()
  })

  it('leaves no connection behind', async () => {
    await t.deps.engines.closeAll()
    expect(await until(async () => (await connectionsOf(APP)) === 0)).toBe(true)
  })
})
