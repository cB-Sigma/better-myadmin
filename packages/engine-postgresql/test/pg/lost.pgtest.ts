import type { Session } from '@bettermyadmin/engine-api/server'
import pgDriver from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresqlEngine } from '../../src/server/index.ts'
import type { PgSession } from '../../src/server/session.ts'
import {
  HOST,
  PORT,
  SUPER,
  admin,
  collect,
  dbScope,
  dropDatabase,
  freshDatabase,
  named,
  ofKind,
  request,
  server,
  sql,
} from './support.ts'

/**
 * A connection that ends under the application: the server terminated the backend
 * (pg_terminate_backend, DROP DATABASE … WITH (FORCE), a restart) or the network dropped. Whatever
 * the session was doing, the request gets an error of kind `connection`, the client is not used
 * again, and the process goes on: an 'error' event of a client that nobody listens to would end it,
 * and this suite fails on any such event.
 */
const DB = named(`lost_${process.pid}`)
const APP = `bma lost ${process.pid}`
const engine = createPostgresqlEngine({ poolSize: 3 })
const { connector } = engine
const srv = server({ application_name: APP })
const pg = (s: Session) => s as unknown as PgSession
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms))

async function su<T = unknown[]>(text: string, values: unknown[] = []): Promise<T[]> {
  const client = new pgDriver.Client({ host: HOST, port: PORT, ...SUPER, database: 'postgres' })
  await client.connect()
  try {
    return (await client.query({ text, values, rowMode: 'array' })).rows as T[]
  } finally {
    await client.end()
  }
}
const pidOf = async (s: Session) => Number((await pg(s).q('SELECT pg_catalog.pg_backend_pid()')).rows[0]?.[0])
const terminate = (pid: number) => su('SELECT pg_catalog.pg_terminate_backend($1)', [pid])
/** The backends of this suite's sessions. */
const backends = async () =>
  Number(
    (await su<[string]>('SELECT count(*) FROM pg_stat_activity WHERE application_name = $1', [APP]))[0]?.[0],
  )
/** Terminates the backend once it runs a statement that contains `mark`. */
async function terminateRunning(mark: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const rows = await su<[number]>(
      `SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE application_name = $1 AND state = 'active' AND query LIKE $2`,
      [APP, `%${mark}%`],
    )
    if (rows.length > 0) return
    await wait(50)
  }
  throw new Error(`no backend ran ${mark}`)
}
async function failure(fn: () => Promise<unknown>) {
  try {
    await fn()
  } catch (e) {
    const error = connector.normaliseError(e)
    if (error === null) throw e
    return error
  }
  throw new Error('expected a failure')
}
const LOST = ['57P01', '08006']
const req = (loginKey: string) => request(dbScope(DB), { server: srv, loginKey })
/** The next request of the login works, on a connection of its own. */
async function works(loginKey: string): Promise<void> {
  const s = await connector.open(req(loginKey))
  try {
    expect((await pg(s).q('SELECT 1')).rows).toEqual([['1']])
  } finally {
    s.release()
  }
}

beforeAll(async () => {
  await freshDatabase(DB)
  await admin(DB, 'CREATE TABLE big AS SELECT g AS n FROM generate_series(1, 200000) g')
})
afterAll(async () => {
  await connector.closeAll()
  await dropDatabase(DB)
})

describe('a backend that is terminated', () => {
  for (const kind of ['pooled', 'dedicated'] as const) {
    const open = (key: string) =>
      kind === 'pooled' ? connector.open(req(key)) : connector.openDedicated(req(key))
    const close = (s: Session) => (kind === 'pooled' ? s.release() : s.destroy())

    it(`under a statement of a ${kind} session`, async () => {
      const key = `mid-${kind}`
      const s = await open(key)
      const running = failure(() => pg(s).q(`SELECT pg_sleep(30) /* mid ${kind} */`))
      await terminateRunning(`mid ${kind}`)
      const error = await running
      expect(error).toMatchObject({ kind: 'connection', sqlState: '57P01' })
      await wait(100)
      expect(s.lost).toBe(true)
      // nothing more runs on it, and it says why
      expect(await failure(() => pg(s).q('SELECT 1'))).toMatchObject({ kind: 'connection' })
      close(s)
      await works(key)
    })

    it(`while a ${kind} session is held and runs nothing`, async () => {
      const key = `held-${kind}`
      const s = await open(key)
      await pg(s).q('BEGIN')
      await terminate(await pidOf(s))
      await wait(300)
      expect(s.lost).toBe(true)
      const error = await failure(() => pg(s).q('SELECT 1'))
      expect(error.kind).toBe('connection')
      expect(LOST).toContain(error.sqlState)
      const items = await collect(s.execute(sql('SELECT 2'))).catch((e) => [
        { kind: 'error' as const, error: connector.normaliseError(e) },
      ])
      expect(ofKind(items as never, 'error')[0]).toMatchObject({ error: { kind: 'connection' } })
      close(s)
      await works(key)
    })
  }

  it('under a result that is read in pieces', async () => {
    const s = await connector.open(req('stream'))
    let rows = 0
    let killed = false
    let error: unknown = null
    try {
      for await (const item of s.execute(sql('SELECT n, pg_sleep(0.0005) /* streamed */ FROM big'), {
        unbuffered: true,
      })) {
        if (item.kind === 'rows') {
          rows += item.rows.length
          if (!killed) {
            killed = true
            await terminate(await pidOfApp('streamed'))
          }
        }
        if (item.kind === 'error') error = item.error
      }
    } catch (e) {
      error = connector.normaliseError(e) ?? e
    }
    expect(rows).toBeGreaterThan(0)
    expect(rows).toBeLessThan(200000)
    expect(error).toMatchObject({ kind: 'connection' })
    s.release()
    await works('stream')
  })

  it('while its connection waits in the pool', async () => {
    const s = await connector.open(req('idle'))
    const pid = await pidOf(s)
    s.release()
    await wait(100)
    await terminate(pid)
    await wait(300)
    const t = await connector.open(req('idle'))
    expect(await pidOf(t)).not.toBe(pid)
    t.release()
  })

  it('leaves no connection behind', async () => {
    await connector.closeAll()
    await wait(300)
    expect(await backends()).toBe(0)
  })
})

async function pidOfApp(mark: string): Promise<number> {
  const rows = await su<[number]>(
    'SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND query LIKE $2 AND pid <> pg_backend_pid()',
    [APP, `%${mark}%`],
  )
  return Number(rows[0]?.[0])
}

describe('DROP DATABASE … WITH (FORCE)', () => {
  it('ends the sessions of the database, held and pooled, and the next request says it is gone', async () => {
    const gone = named(`lost_gone_${process.pid}`)
    await freshDatabase(gone)
    const at = (key: string) => request(dbScope(gone), { server: srv, loginKey: key })
    try {
      const held = await connector.open(at('force'))
      const pooled = await connector.open(at('force'))
      await pg(pooled).q('SELECT 1')
      pooled.release()
      const running = await connector.open(at('force'))
      const sleeping = failure(() => pg(running).q('SELECT pg_sleep(30) /* forced */'))
      await wait(200)
      await su(`DROP DATABASE "${gone}" WITH (FORCE)`)
      expect(await sleeping).toMatchObject({ kind: 'connection', sqlState: '57P01' })
      await wait(300)
      expect(held.lost).toBe(true)
      expect((await failure(() => pg(held).q('SELECT 1'))).kind).toBe('connection')
      held.release()
      running.release()
      expect(await failure(() => connector.open(at('force')))).toMatchObject({ sqlState: '3D000' })
      // another database of the same login is untouched
      await works('force')
    } finally {
      await dropDatabase(gone)
    }
  })
})
