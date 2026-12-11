import type { Executed } from '@bettermyadmin/contracts'
import type { ResultItem } from '@bettermyadmin/engine-api'
import { ref } from '@bettermyadmin/engine-api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type MysqlOpenRequest, loginKey } from '../../src/db/connector.ts'
import { PoolManager } from '../../src/db/pool-manager.ts'
import { ExecutedLog, connOf } from '../../src/db/session.ts'
import { ServerEngines } from '../../src/engines/registry.ts'
import { MYSQL, testConfig } from '../support/app.ts'
import { isMariaDb } from '../support/vendor.ts'

/**
 * The MySQL engine behind the engine boundary (docs/architecture/18-multi-engine.md): the registry
 * resolves Servers[i].engine, the connector opens pooled sessions, and a session runs a native
 * query as neutral result items. Read-only: no object is created.
 */
const cfg = testConfig()
let pools: PoolManager
let engines: ServerEngines
const creds = { user: MYSQL.user, password: MYSQL.password }

function request(log: Executed[], scope: MysqlOpenRequest['scope'] = { level: 'server' }): MysqlOpenRequest {
  return {
    loginKey: loginKey('engine-int', 1),
    server: engines.server(1),
    creds,
    scope,
    log: new ExecutedLog(log),
  }
}

async function collect(items: AsyncIterable<ResultItem>): Promise<ResultItem[]> {
  const out: ResultItem[] = []
  for await (const item of items) out.push(item)
  return out
}

beforeAll(() => {
  pools = new PoolManager(cfg)
  engines = new ServerEngines(cfg, pools)
})
afterAll(async () => {
  await pools.closeAll()
})

describe('engine registry and MySQL connector', () => {
  it('resolves the configured server to the mysql engine', () => {
    const engine = engines.of(1)
    expect(engine.id).toBe('mysql')
    expect(engine.descriptor.namespaces).toEqual(['database'])
    expect(engines.server(1)).toMatchObject({ index: 1, engine: 'mysql', host: MYSQL.host })
    expect(() => engines.of(99)).toThrow()
  })

  it('probes the server identity', async () => {
    const identity = await engines.of(1).connector.probe(engines.server(1), creds)
    expect(identity.flavor).toBe(isMariaDb ? 'mariadb' : 'mysql')
    expect(identity.versionInt).toBeGreaterThan(50000)
    await expect(
      engines.of(1).connector.probe(engines.server(1), { user: 'engine_int_nobody', password: 'x' }),
    ).rejects.toMatchObject({ errno: 1045 })
  })

  it('opens a session whose capabilities come from its identity and whose statements reach the request log', async () => {
    const log: Executed[] = []
    const engine = engines.of(1)
    const session = await engine.connector.open(request(log))
    try {
      expect(session.identity.flavor).toBe(isMariaDb ? 'mariadb' : 'mysql')
      const caps = await engine.capabilities(session)
      expect(caps.has('query.sql')).toBe(true)
      expect(caps.has('objects.event')).toBe(true)
      const before = log.length
      const items = await collect(
        session.execute({ language: 'sql:mysql', text: 'SELECT 1 AS one, NULL AS nothing' }),
      )
      expect(items.map((i) => i.kind)).toEqual(['columns', 'rows', 'done'])
      const [columns, rows] = items
      if (columns?.kind !== 'columns' || rows?.kind !== 'rows') throw new Error('unexpected items')
      expect(columns.columns.map((c) => [c.name, c.rep])).toEqual([
        ['one', 'integer'],
        ['nothing', 'opaque'],
      ])
      expect(rows.rows).toHaveLength(1)
      expect(log.slice(before).map((e) => e.sql)).toEqual(['SELECT 1 AS one, NULL AS nothing'])
    } finally {
      session.release()
    }
  })

  it('yields a normalised error and refuses another language', async () => {
    const session = await engines.of(1).connector.open(request([]))
    try {
      const items = await collect(
        session.execute({ language: 'sql:mysql', text: 'SELECT * FROM mysql.engine_int_missing' }),
      )
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({
        kind: 'error',
        error: { engine: 'mysql', kind: 'not-found', code: '1146' },
      })
      await expect(
        collect(session.execute({ language: 'sql:postgresql', text: 'SELECT 1' })),
      ).rejects.toThrow(TypeError)
    } finally {
      session.release()
    }
  })

  it('a session names its server and its settings, and takes one statement unbuffered', async () => {
    const log: Executed[] = []
    const session = await engines.of(1).connector.open(request(log))
    try {
      expect(session.server).toMatchObject({ index: 1, engine: 'mysql', host: MYSQL.host })
      // the MySQL protocol's transaction flag is not kept by the connection
      expect(session.transaction).toBeNull()
      const items = await collect(
        session.execute({ language: 'sql:mysql', text: 'SELECT @@sql_mode, @@collation_connection' }),
      )
      const rows = items.flatMap((i) => (i.kind === 'rows' ? i.rows : []))
      expect(session.settings).toEqual({
        sqlMode: rows[0]?.[0],
        collation: rows[0]?.[1],
        charset: String(rows[0]?.[1]).split('_')[0],
      })
      const before = log.length
      const refused = await collect(
        session.execute({ language: 'sql:mysql', text: 'SELECT 1; SELECT 2' }, { unbuffered: true }),
      )
      expect(refused).toHaveLength(1)
      expect(refused[0]).toMatchObject({
        kind: 'error',
        error: { engine: 'mysql', kind: 'other', message: 'An unbuffered query takes one statement' },
      })
      // nothing was sent
      expect(log.length).toBe(before)
      const one = await collect(
        session.execute({ language: 'sql:mysql', text: "SELECT ';' AS x;" }, { unbuffered: true }),
      )
      expect(one.flatMap((i) => (i.kind === 'rows' ? i.rows : []))).toEqual([[';']])
    } finally {
      session.release()
    }
  })

  it('a namespace scope selects the database; an unknown one fails with the server error', async () => {
    const connector = engines.of(1).connector
    const session = await connector.open(
      request([], { level: 'namespace', path: ref(1, ['database', 'mysql']).path }),
    )
    try {
      expect(await connOf(session).value('SELECT DATABASE()', 'test.db')).toBe('mysql')
    } finally {
      session.release()
    }
    await expect(
      connector.open(
        request([], { level: 'namespace', path: ref(1, ['database', 'engine_int_missing']).path }),
      ),
    ).rejects.toMatchObject({ extra: { errno: 1049 } })
  })

  it('a dedicated session is discarded when released', async () => {
    const session = await engines.of(1).connector.openDedicated(request([]))
    expect(connOf(session).dirty).toBe(true)
    session.release()
  })
})
