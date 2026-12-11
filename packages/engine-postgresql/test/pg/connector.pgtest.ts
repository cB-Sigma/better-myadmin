import type { Session } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresqlEngine } from '../../src/server/index.ts'
import { PgSession } from '../../src/server/session.ts'
import {
  PLAIN,
  SUPER,
  admin,
  collect,
  collector,
  dbScope,
  dropDatabase,
  freshDatabase,
  named,
  ofKind,
  request,
  rowsOf,
  server,
  sql,
} from './support.ts'

const DB = named('conn')
const engine = createPostgresqlEngine({ poolSize: 3 })
const { connector } = engine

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

beforeAll(async () => {
  await freshDatabase(DB)
  await admin(
    DB,
    `CREATE SCHEMA app;
     CREATE TABLE app.item (id int PRIMARY KEY, label text NOT NULL, price numeric(30,4), made timestamptz, raw bytea);
     INSERT INTO app.item VALUES (1, 'one', 12345678901234567.8901, '2024-02-29 23:59:59.123456+00', '\\x00ff10'),
                                 (2, 'two', NULL, NULL, NULL);
     CREATE TABLE app.big AS SELECT g AS n, 'row ' || g AS label FROM generate_series(1, 2500) g;
     GRANT USAGE ON SCHEMA app TO PUBLIC; GRANT SELECT ON ALL TABLES IN SCHEMA app TO PUBLIC;`,
  )
})
afterAll(async () => {
  await connector.closeAll()
  await dropDatabase(DB)
})

describe('probe', () => {
  it('reads flavour and version', async () => {
    const id = await connector.probe(server(), SUPER)
    expect(id.flavor).toBe('postgresql')
    expect(id.versionInt).toBeGreaterThanOrEqual(150000)
    expect(id.version).toMatch(/^\d+/)
    expect(id.comment).toContain('PostgreSQL')
  })

  it('reports a wrong password as an authentication failure', async () => {
    const e = await failure(() => connector.probe(server(), { user: SUPER.user, password: 'wrong' }))
    expect(e).toMatchObject({ engine: 'postgresql', kind: 'auth', sqlState: '28P01' })
  })

  it('reports an unknown role as an authentication failure', async () => {
    const e = await failure(() => connector.probe(server(), { user: 'bma_no_such_role', password: 'x' }))
    expect(e.kind).toBe('auth')
  })

  it('reports an unreachable server as a connection failure', async () => {
    const e = await failure(() => connector.probe(server({ port: 1 }), SUPER))
    expect(e.kind).toBe('connection')
  })

  it('refuses when TLS is required and the server has none', async () => {
    const e = await failure(() => connector.probe(server({ ssl_mode: 'require' }), SUPER))
    expect(e.kind).toBe('connection')
    expect(e.message).toMatch(/SSL|TLS/i)
  })

  it('falls back to a plain connection with ssl_mode prefer and allow', async () => {
    expect((await connector.probe(server({ ssl_mode: 'prefer' }), SUPER)).flavor).toBe('postgresql')
    expect((await connector.probe(server({ ssl_mode: 'allow' }), SUPER)).flavor).toBe('postgresql')
  })
})

describe('open', () => {
  it('opens the maintenance database for the server scope', async () => {
    const s = await connector.open(request({ level: 'server' }))
    expect(s).toBeInstanceOf(PgSession)
    expect((s as PgSession).database).toBe('postgres')
    expect(s.target).toMatchObject({ database: 'postgres' })
    expect(Number(s.target.pid)).toBeGreaterThan(0)
    s.release()
  })

  it('falls back to template1 when the maintenance database does not exist', async () => {
    const s = await connector.open(
      request({ level: 'server' }, { server: server({ maintenance_db: 'bma_no_such_db' }) }),
    )
    expect((s as PgSession).database).toBe('template1')
    s.release()
  })

  it('reports an unknown database as not found', async () => {
    const e = await failure(() => connector.open(request(dbScope('bma_no_such_db'))))
    expect(e).toMatchObject({ kind: 'not-found', sqlState: '3D000' })
  })

  it('reports a database the role may not connect to as a permission failure', async () => {
    await admin('postgres', `REVOKE CONNECT ON DATABASE ${DB} FROM PUBLIC`)
    try {
      const e = await failure(() => connector.open(request(dbScope(DB), { creds: PLAIN })))
      expect(e).toMatchObject({ kind: 'permission', sqlState: '42501' })
    } finally {
      await admin('postgres', `GRANT CONNECT ON DATABASE ${DB} TO PUBLIC`)
    }
  })

  it('sets the application name and the settings exact values need, and leaves the search path alone', async () => {
    const s = await connector.open(request(dbScope(DB), { server: server({ application_name: 'bma test' }) }))
    const rows = rowsOf(
      await collect(
        s.execute(
          sql(`SELECT current_setting('application_name'), current_setting('bytea_output'), current_setting('IntervalStyle'),
                      current_setting('DateStyle'), current_setting('extra_float_digits'), current_setting('search_path')`),
        ),
      ),
    )
    expect(rows[0]).toEqual(['bma test', 'hex', 'postgres', 'ISO, MDY', '1', '"$user", public'])
    s.release()
  })

  it('puts the schema of a schema scope first in the search path, and takes it away again', async () => {
    const req = request(dbScope(DB, 'app'))
    const s = await connector.open(req)
    expect(rowsOf(await collect(s.execute(sql('SELECT label FROM item WHERE id = 1'))))).toEqual([['one']])
    s.release()
    // the same pooled connections, now without a schema
    for (let i = 0; i < 4; i++) {
      const t = await connector.open({ ...req, scope: dbScope(DB) })
      const items = await collect(t.execute(sql('SELECT label FROM item WHERE id = 1')))
      expect(ofKind(items, 'error')[0]?.error.sqlState).toBe('42P01')
      t.release()
    }
  })

  it('refuses a scope that is not a database or a database and schema', async () => {
    await expect(
      connector.open(request({ level: 'namespace', path: [{ kind: 'schema', name: 'app' }] })),
    ).rejects.toThrow(/scope/)
  })

  it('reuses pooled connections and keeps dedicated ones apart', async () => {
    const req = request(dbScope(DB))
    const a = await connector.open(req)
    const pid = a.target.pid
    a.release()
    await new Promise((r) => setTimeout(r, 50))
    const b = await connector.open(req)
    expect(b.target.pid).toBe(pid)
    const d = await connector.openDedicated(req)
    expect(d.target.pid).not.toBe(pid)
    b.release()
    d.release()
  })

  it('closes every connection of a login with dropLogin', async () => {
    const req = request(dbScope(DB), { server: server({ application_name: 'bma drop login' }) })
    const a = await connector.open(req)
    const d = await connector.openDedicated(req)
    a.release()
    await connector.dropLogin(req.loginKey)
    await expect(collect(d.execute(sql('SELECT 1')))).rejects.toThrow()
    const check = await connector.open(request({ level: 'server' }))
    const left = rowsOf(
      await collect(
        check.execute(sql(`SELECT count(*) FROM pg_stat_activity WHERE application_name = 'bma drop login'`)),
      ),
    )
    expect(left).toEqual([['0']])
    check.release()
  })
})

describe('execute', () => {
  let s: Session
  const log = collector()
  beforeAll(async () => {
    s = await connector.openDedicated(request(dbScope(DB), { log }))
  })
  afterAll(() => s.release())

  it('returns values as the server prints them, bytea as bytes, with column metadata', async () => {
    const items = await collect(
      s.execute(sql('SELECT id, label, price, made, raw, price * 2 AS twice FROM app.item ORDER BY id')),
    )
    const cols = ofKind(items, 'columns')[0]?.columns ?? []
    expect(cols.map((c) => [c.name, c.nativeType, c.rep, c.nullable])).toEqual([
      ['id', 'integer', 'integer', false],
      ['label', 'text', 'text', false],
      ['price', 'numeric(30,4)', 'decimal', true],
      ['made', 'timestamp with time zone', 'timestamp', true],
      ['raw', 'bytea', 'bytes', true],
      ['twice', 'numeric', 'decimal', null],
    ])
    const container = {
      server: 1,
      path: [
        { kind: 'database', name: DB },
        { kind: 'schema', name: 'app' },
        { kind: 'table', name: 'item' },
      ],
    }
    expect(cols[2]?.source).toEqual({ container, field: 'price' })
    expect(cols[5]?.source).toBeNull()
    expect(rowsOf(items)).toEqual([
      [
        '1',
        'one',
        '12345678901234567.8901',
        '2024-02-29 23:59:59.123456+00',
        { b64: 'AP8Q', bytes: 3 },
        '24691357802469135.7802',
      ],
      ['2', 'two', null, null, null, null],
    ])
    expect(ofKind(items, 'done')).toHaveLength(1)
  })

  it('takes parameters as text', async () => {
    const items = await collect(
      s.execute(sql('SELECT $1::int8 + 1, $2::text IS NULL', ['9223372036854775806', null])),
    )
    expect(rowsOf(items)).toEqual([['9223372036854775807', 't']])
  })

  it('returns one result per statement of a script', async () => {
    const items = await collect(
      s.execute(
        sql(
          'CREATE TEMP TABLE scratch (n int); INSERT INTO scratch VALUES (1), (2), (3); SELECT n FROM scratch ORDER BY n; DROP TABLE scratch',
        ),
      ),
    )
    const done = ofKind(items, 'done')
    expect(done.map((d) => [d.affected, d.message])).toEqual([
      [null, 'CREATE TABLE'],
      [3, 'INSERT 0 3'],
      [null, 'SELECT 3'],
      [null, 'DROP TABLE'],
    ])
    expect(rowsOf(items)).toEqual([['1'], ['2'], ['3']])
  })

  it('yields notices and warnings as items', async () => {
    const items = await collect(
      s.execute(
        sql(`DO $$ BEGIN RAISE NOTICE 'look here'; RAISE WARNING 'careful' USING ERRCODE = '01000'; END $$`),
      ),
    )
    expect(ofKind(items, 'notice')).toEqual([
      { kind: 'notice', level: 'info', message: 'look here', code: '00000' },
      { kind: 'notice', level: 'warning', message: 'careful', code: '01000' },
    ])
  })

  it('reports a syntax error with its state and position', async () => {
    const text = 'SELECT 1 FROM app.item WHERE'
    const items = await collect(s.execute(sql(`${text} oops oops`)))
    const error = ofKind(items, 'error')[0]?.error
    expect(error).toMatchObject({ engine: 'postgresql', kind: 'syntax', sqlState: '42601', code: '42601' })
    expect(error?.position).toBe(text.length + 6)
    expect(error?.statement).toBe(`${text} oops oops`)
  })

  it('carries the detail and hint of an error', async () => {
    const items = await collect(s.execute(sql('INSERT INTO app.item (id, label) VALUES (1, $1)', ['again'])))
    const error = ofKind(items, 'error')[0]?.error
    expect(error).toMatchObject({ kind: 'constraint', sqlState: '23505' })
    expect(error?.detail).toBe('Key (id)=(1) already exists.')
    expect(error?.message).not.toContain('DETAIL')
    const hinted = ofKind(await collect(s.execute(sql('SELECT lable FROM app.item'))), 'error')[0]?.error
    expect(hinted).toMatchObject({ kind: 'not-found', sqlState: '42703' })
    expect(hinted?.hint).toMatch(/label/)
    expect(hinted?.message).toBe('column "lable" does not exist')
  })

  it('refuses a query in another language', async () => {
    const items = await collect(s.execute({ language: 'sql:mysql', text: 'SELECT 1' }))
    expect(ofKind(items, 'error')[0]?.error.message).toContain('sql:mysql')
  })

  it('streams a large result in batches and stops at maxRows', async () => {
    const items = await collect(
      s.execute(sql('SELECT n, label FROM app.big ORDER BY n'), { unbuffered: true }),
    )
    const batches = ofKind(items, 'rows')
    expect(batches.length).toBeGreaterThan(1)
    expect(rowsOf(items)).toHaveLength(2500)
    expect(ofKind(items, 'columns')[0]?.columns.map((c) => c.nativeType)).toEqual(['integer', 'text'])
    const some = await collect(
      s.execute(sql('SELECT n FROM app.big ORDER BY n'), { unbuffered: true, maxRows: 1200 }),
    )
    expect(rowsOf(some)).toHaveLength(1200)
    // the connection is usable again
    expect(rowsOf(await collect(s.execute(sql('SELECT 1'))))).toEqual([['1']])
    const capped = await collect(s.execute(sql('SELECT n FROM app.big ORDER BY n'), { maxRows: 5 }))
    expect(rowsOf(capped)).toHaveLength(5)
  })

  it('reports an error of a streamed statement', async () => {
    const items = await collect(s.execute(sql('SELECT 1/0'), { unbuffered: true })).catch((e) => [
      { kind: 'error' as const, error: connector.normaliseError(e) },
    ])
    expect(ofKind(items as never, 'error')[0]?.error?.sqlState).toBe('22012')
    expect(rowsOf(await collect(s.execute(sql('SELECT 2'))))).toEqual([['2']])
  })

  it('cancels a running statement from another connection', async () => {
    const req = request(dbScope(DB))
    const victim = await connector.openDedicated(req)
    const started = Date.now()
    const running = collect(victim.execute(sql('SELECT pg_sleep(30)')))
    await new Promise((r) => setTimeout(r, 300))
    await connector.cancel(req, victim.target)
    const error = ofKind(await running, 'error')[0]?.error
    expect(error).toMatchObject({ kind: 'cancelled', sqlState: '57014' })
    expect(Date.now() - started).toBeLessThan(10000)
    // the session survives
    expect(rowsOf(await collect(victim.execute(sql('SELECT 3'))))).toEqual([['3']])
    victim.release()
  })

  it('cancels through an abort signal', async () => {
    const victim = await connector.openDedicated(request(dbScope(DB)))
    const abort = new AbortController()
    const running = collect(victim.execute(sql('SELECT pg_sleep(30)'), { signal: abort.signal }))
    setTimeout(() => abort.abort(), 300)
    expect(ofKind(await running, 'error')[0]?.error.kind).toBe('cancelled')
    victim.release()
  })

  it('records every statement in the log', async () => {
    log.entries.length = 0
    await collect(s.execute(sql('SELECT 41 + 1'), { label: 'answer' }))
    await collect(s.execute(sql('SELECT nope')))
    expect(log.entries).toHaveLength(2)
    expect(log.entries[0]).toMatchObject({ label: 'answer', rows: 1, query: { text: 'SELECT 41 + 1' } })
    expect(log.entries[0]?.ms).toBeGreaterThanOrEqual(0)
    expect(log.entries[1]?.error?.sqlState).toBe('42703')
  })
})

describe('release', () => {
  it('rolls back an open transaction and discards session state before the connection is reused', async () => {
    const req = request(dbScope(DB))
    const a = await connector.open(req)
    const pid = a.target.pid
    await collect(
      a.execute(
        sql(
          `BEGIN; SET work_mem = '77MB'; CREATE TEMP TABLE leftover (n int); INSERT INTO app.item VALUES (99, 'lost')`,
        ),
      ),
    )
    expect((a as PgSession).txStatus).toBe('T')
    a.release()
    await new Promise((r) => setTimeout(r, 100))
    const b = await connector.open(req)
    expect(b.target.pid).toBe(pid)
    expect((b as PgSession).txStatus).toBe('I')
    const rows = rowsOf(
      await collect(
        b.execute(
          sql(`SELECT current_setting('work_mem') <> '77MB', to_regclass('pg_temp.leftover') IS NULL,
                      (SELECT count(*) FROM app.item WHERE id = 99), current_setting('bytea_output')`),
        ),
      ),
    )
    expect(rows).toEqual([['t', 't', '0', 'hex']])
    b.release()
  })

  it('refuses to work after release', async () => {
    const a = await connector.open(request(dbScope(DB)))
    a.release()
    a.release()
    await expect(collect(a.execute(sql('SELECT 1')))).rejects.toThrow(/released/)
  })
})
