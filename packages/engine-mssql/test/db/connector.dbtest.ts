/** Connections: the pool and what a borrower leaves behind, scopes, encryption, signing in. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MssqlConn, type MssqlSession, createMssqlEngine } from '../../src/server/index.ts'
import { CREDS, SERVER, admin, dropDatabase, freshDatabase, inDatabase, named, request } from './support.ts'

const DB = named('connector')
const OTHER = named('connector_other')

const one = async (s: MssqlSession, text: string) => (await s.rows(text))[0]?.[0]
const failure = async (p: Promise<unknown>, engine = createMssqlEngine()) => {
  try {
    await p
  } catch (e) {
    return engine.connector.normaliseError(e)
  }
  throw new Error('did not fail')
}

beforeAll(async () => {
  await freshDatabase(DB)
  await freshDatabase(OTHER)
  await admin(DB, 'CREATE SCHEMA app', 'CREATE TABLE app.t (a int)')
})
afterAll(async () => {
  await dropDatabase(DB)
  await dropDatabase(OTHER)
})

describe('probe', () => {
  it('reads the version of the server', async () => {
    const id = await createMssqlEngine().connector.probe(SERVER, CREDS)
    expect(id.flavor).toBe('sqlserver')
    expect(id.version).toMatch(/^1[4-9]\.\d+\.\d+/)
    expect(id.comment).toMatch(/^Microsoft SQL Server 20/)
  })

  it('reports a wrong password as an authentication error and an unreachable server as a connection error', async () => {
    const engine = createMssqlEngine()
    expect(await failure(engine.connector.probe(SERVER, { user: 'sa', password: 'wrong' }))).toMatchObject({
      kind: 'auth',
      code: '18456',
    })
    expect(
      await failure(engine.connector.probe({ ...SERVER, port: 1, connect_timeout: 3 }, CREDS)),
    ).toMatchObject({ kind: 'connection' })
  })
})

describe('encryption', () => {
  it('refuses a certificate it cannot check unless told to trust it', async () => {
    const engine = createMssqlEngine()
    const strict = { ...SERVER, trust_server_certificate: false }
    const e = await failure(engine.connector.probe(strict, CREDS))
    expect(e?.kind).toBe('connection')
    expect(e?.message).toMatch(/certificate/i)
    // and the connection that is made is encrypted
    const conn = await MssqlConn.open(SERVER, CREDS, 'master')
    try {
      const rows = await conn.rows(
        'SELECT encrypt_option FROM sys.dm_exec_connections WHERE session_id = @@SPID',
      )
      expect(rows).toEqual([['TRUE']])
    } finally {
      conn.close()
    }
  })
})

describe('scopes', () => {
  it('opens in the default database for a server scope and in the named one otherwise', async () => {
    const engine = createMssqlEngine()
    try {
      const a = (await engine.connector.open(request({ level: 'server' }, 'scopes'))) as MssqlSession
      expect(await one(a, 'SELECT DB_NAME()')).toBe('master')
      a.release()
      const b = (await engine.connector.open(request(inDatabase(DB), 'scopes'))) as MssqlSession
      expect(await one(b, 'SELECT DB_NAME()')).toBe(DB)
      expect(b.schema).toBeNull()
      b.release()
      const c = (await engine.connector.open(
        request(
          {
            level: 'namespace',
            path: [
              { kind: 'database', name: DB },
              { kind: 'schema', name: 'app' },
            ],
          },
          'scopes',
        ),
      )) as MssqlSession
      expect(c.schema).toBe('app')
      c.release()
    } finally {
      await engine.connector.closeAll()
    }
  })

  it('answers not-found for a database or a schema that is not there', async () => {
    const engine = createMssqlEngine()
    try {
      expect(
        await failure(engine.connector.open(request(inDatabase('bma_no_such_db'), 'nf')), engine),
      ).toMatchObject({
        kind: 'not-found',
        code: '4060',
      })
      expect(
        await failure(
          engine.connector.open(
            request(
              {
                level: 'namespace',
                path: [
                  { kind: 'database', name: DB },
                  { kind: 'schema', name: 'nope' },
                ],
              },
              'nf',
            ),
          ),
          engine,
        ),
      ).toMatchObject({ kind: 'not-found' })
      expect(
        await failure(
          engine.connector.open(
            request({ level: 'namespace', path: [{ kind: 'schema', name: 'app' }] }, 'nf'),
          ),
          engine,
        ),
      ).toMatchObject({ kind: 'other' })
      // a failed open does not use up a place of the pool
      for (let i = 0; i < 6; i++)
        await failure(engine.connector.open(request(inDatabase('bma_no_such_db'), 'nf')), engine)
      const ok = (await engine.connector.open(request(inDatabase(DB), 'nf'))) as MssqlSession
      ok.release()
    } finally {
      await engine.connector.closeAll()
    }
  })
})

describe('the pool', () => {
  it('reuses a released connection and hands it over clean', async () => {
    const engine = createMssqlEngine({ poolSize: 1 })
    try {
      const a = (await engine.connector.open(request(inDatabase(DB), 'clean'))) as MssqlSession
      const spid = await one(a, 'SELECT @@SPID')
      await a.conn.exec(
        `SET LANGUAGE Deutsch; SET ROWCOUNT 1; SET TRANSACTION ISOLATION LEVEL SERIALIZABLE; CREATE TABLE #left (a int); USE ${OTHER}`,
      )
      await a.conn.exec('BEGIN TRANSACTION; INSERT app_missing_ok VALUES (1)').catch(() => {})
      await a.conn.exec(`BEGIN TRANSACTION; CREATE TABLE ${DB}.dbo.left_behind (a int)`)
      expect(a.transaction).toBe('open')
      a.release()

      const b = (await engine.connector.open(request(inDatabase(DB), 'clean'))) as MssqlSession
      expect(await one(b, 'SELECT @@SPID')).toBe(spid)
      expect(
        (
          await b.rows(
            "SELECT DB_NAME(), @@LANGUAGE, @@TRANCOUNT, CONVERT(nvarchar(10), ISNULL(OBJECT_ID('tempdb..#left'), 0)), CONVERT(nvarchar(10), ISNULL(OBJECT_ID('dbo.left_behind'), 0)), (SELECT transaction_isolation_level FROM sys.dm_exec_sessions WHERE session_id = @@SPID)",
          )
        )[0],
      ).toEqual([DB, 'us_english', '0', '0', '0', '2'])
      // SET ROWCOUNT 1 is gone: both rows come
      expect(await b.rows('SELECT 1 UNION ALL SELECT 2')).toHaveLength(2)
      expect(b.transaction).toBe('idle')
      b.release()
    } finally {
      await engine.connector.closeAll()
    }
  })

  it('makes a borrower wait when every connection is out, and no more connections than its size', async () => {
    const engine = createMssqlEngine({ poolSize: 2 })
    try {
      const a = (await engine.connector.open(request(inDatabase(DB), 'cap'))) as MssqlSession
      const b = (await engine.connector.open(request(inDatabase(DB), 'cap'))) as MssqlSession
      let got: MssqlSession | null = null
      const third = engine.connector.open(request(inDatabase(DB), 'cap')).then((s) => {
        got = s as MssqlSession
        return got
      })
      await new Promise((r) => setTimeout(r, 400))
      expect(got).toBeNull()
      const spids = new Set([await one(a, 'SELECT @@SPID'), await one(b, 'SELECT @@SPID')])
      expect(spids.size).toBe(2)
      a.release()
      const c = await third
      expect(spids.has(await one(c, 'SELECT @@SPID'))).toBe(true)
      // another database is another pool
      const d = (await engine.connector.open(request(inDatabase(OTHER), 'cap'))) as MssqlSession
      expect(await one(d, 'SELECT DB_NAME()')).toBe(OTHER)
      for (const s of [b, c, d]) s.release()
    } finally {
      await engine.connector.closeAll()
    }
  })

  it('replaces a connection that was destroyed or lost', async () => {
    const engine = createMssqlEngine({ poolSize: 1 })
    try {
      const a = (await engine.connector.open(request(inDatabase(DB), 'lost'))) as MssqlSession
      const first = a.target.conn
      a.destroy()
      expect(a.lost).toBe(true)
      const b = (await engine.connector.open(request(inDatabase(DB), 'lost'))) as MssqlSession
      const next = await one(b, 'SELECT @@SPID')
      expect(b.target.conn).not.toBe(first)
      // killed from outside while lent
      await admin('master', `KILL ${next}`)
      await expect(b.rows('SELECT 1')).rejects.toThrow()
      b.release()
      const c = (await engine.connector.open(request(inDatabase(DB), 'lost'))) as MssqlSession
      expect(await one(c, 'SELECT 1')).toBe('1')
      c.release()
    } finally {
      await engine.connector.closeAll()
    }
  })

  it('keeps a dedicated session out of the pool and closes it on release', async () => {
    const engine = createMssqlEngine({ poolSize: 1 })
    try {
      const pooled = (await engine.connector.open(request(inDatabase(DB), 'ded'))) as MssqlSession
      const own = (await engine.connector.openDedicated(request(inDatabase(DB), 'ded'))) as MssqlSession
      expect(await one(own, 'SELECT @@SPID')).not.toBe(await one(pooled, 'SELECT @@SPID'))
      own.release()
      expect(own.lost).toBe(true)
      pooled.release()
    } finally {
      await engine.connector.closeAll()
    }
  })

  it('ends every connection of a login when it signs out, and only that login', async () => {
    const engine = createMssqlEngine()
    try {
      const mine = (await engine.connector.open(request(inDatabase(DB), 'out-a'))) as MssqlSession
      const own = (await engine.connector.openDedicated(request(inDatabase(DB), 'out-a'))) as MssqlSession
      const theirs = (await engine.connector.open(request(inDatabase(DB), 'out-b'))) as MssqlSession
      await engine.connector.dropLogin('out-a')
      expect(mine.lost).toBe(true)
      expect(own.lost).toBe(true)
      expect(theirs.lost).toBe(false)
      expect(await one(theirs, 'SELECT 1')).toBe('1')
      theirs.release()
    } finally {
      await engine.connector.closeAll()
    }
  })
})
