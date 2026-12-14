/**
 * The administration ports: activity (sessions, locks, KILL) and settings (the configuration and
 * database options), as the administrator and as a login with no server permissions.
 */
import { type ObjectRef, ref } from '@bettermyadmin/engine-api'
import type { Credentials, PlanNode } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  type MssqlAccountsPort,
  type MssqlAclEntry,
  type MssqlActivityPort,
  MssqlConn,
  type MssqlExplainPort,
  MssqlLoginProvisionError,
  type MssqlMaintenancePort,
  type MssqlSettingsPort,
  type MssqlStatusPort,
  createMssqlEngine,
  mssqlLoginName,
} from '../../src/server/index.ts'
import {
  SERVER,
  admin,
  adminRows,
  dropDatabase,
  freshDatabase,
  harness,
  inDatabase,
  named,
} from './support.ts'

const DB = `bmas_admin_${process.pid}`
const h = harness(DB)
const LOW = named('low')
const LOW_CREDS: Credentials = { user: LOW, password: 'Low-Pass-2026!x' }

beforeAll(async () => {
  await freshDatabase(DB)
  await admin(
    'master',
    `IF SUSER_ID(N'${LOW}') IS NOT NULL DROP LOGIN ${LOW}`,
    `CREATE LOGIN ${LOW} WITH PASSWORD = N'${LOW_CREDS.password}', CHECK_POLICY = OFF, DEFAULT_DATABASE = ${DB}`,
  )
  await admin(
    DB,
    `CREATE USER ${LOW} FOR LOGIN ${LOW}`,
    'CREATE TABLE dbo.t (id int PRIMARY KEY, v int)',
    'INSERT dbo.t VALUES (1, 1)',
    `GRANT SELECT ON dbo.t TO ${LOW}`,
  )
})

afterAll(async () => {
  await h.close()
  await low.close()
  await dropDatabase(DB)
  await admin('master', `IF SUSER_ID(N'${LOW}') IS NOT NULL DROP LOGIN ${LOW}`)
})

/** The same engine as a login without VIEW SERVER STATE, ALTER SETTINGS or ALTER ANY CONNECTION. */
const low = (() => {
  const engine = createMssqlEngine()
  return {
    engine,
    async using<T>(fn: (s: Parameters<Parameters<typeof h.using>[0]>[0]) => Promise<T>): Promise<T> {
      const s = await engine.connector.open({
        loginKey: `${LOW}-key`,
        server: SERVER,
        creds: LOW_CREDS,
        scope: inDatabase(DB),
        log: { record: () => {} },
      })
      try {
        return await fn(s as never)
      } finally {
        s.release()
      }
    },
    close: () => engine.connector.closeAll(),
  }
})()

describe('capabilities', () => {
  it('turns activity and settings on, and the writes on with the permissions behind them', async () => {
    const caps = await h.using((s) => h.engine.capabilities(s))
    for (const k of [
      'activity',
      'activity.terminate',
      'activity.progress',
      'settings',
      'settings.write',
    ] as const)
      expect(caps.has(k), k).toBe(true)
    expect(caps.has('activity.cancel')).toBe(false)
    const lowCaps = await low.using((s) => low.engine.capabilities(s))
    expect(lowCaps.has('activity')).toBe(true)
    expect(lowCaps.has('activity.terminate')).toBe(false)
    expect(lowCaps.has('settings')).toBe(true)
    expect(lowCaps.has('settings.write')).toBe(false)
  })
})

describe('activity', () => {
  const port = h.engine.feature('activity') as MssqlActivityPort

  it('lists sessions with the one asking marked as its own', async () => {
    const t = await h.using((s) => port.sessions(s))
    const col = (name: string) => t.columns.findIndex((c) => c.name === name)
    expect(t.idColumn).toBe(col('session_id'))
    const own = t.rows.filter((r) => String(r[col('own')]) === '1' || String(r[col('own')]) === 'true')
    expect(own).toHaveLength(1)
    expect(own[0]?.[col('database')]).toBe(DB)
  })

  it('shows a blocking chain, its locks, and ends the blocker with KILL', async () => {
    const blocker = await MssqlConn.open(
      SERVER,
      { user: 'sa', password: process.env.BMA_MSSQL_PASSWORD ?? 'Bma-Dev-Pass-2026!' },
      DB,
    )
    const waiter = await MssqlConn.open(
      SERVER,
      { user: 'sa', password: process.env.BMA_MSSQL_PASSWORD ?? 'Bma-Dev-Pass-2026!' },
      DB,
    )
    try {
      await blocker.exec('BEGIN TRANSACTION; UPDATE dbo.t SET v = 2 WHERE id = 1')
      const [[blockerId]] = (await blocker.rows('SELECT @@SPID')) as unknown as [[number]]
      const waiting = waiter
        .exec('SET LOCK_TIMEOUT 20000; SELECT v FROM dbo.t WHERE id = 1')
        .catch((e: unknown) => e)
      const col = (t: { columns: { name: string }[] }, name: string) =>
        t.columns.findIndex((c) => c.name === name)
      let row: unknown[] | undefined
      for (let i = 0; i < 100 && row === undefined; i++) {
        const t = await h.using((s) => port.sessions(s))
        row = t.rows.find((r) => String(r[col(t, 'blocked_by')]) === String(blockerId))
        if (row === undefined) await new Promise((r) => setTimeout(r, 100))
      }
      expect(row).toBeDefined()
      const t = await h.using((s) => port.sessions(s))
      const b = t.rows.find((r) => String(r[col(t, 'session_id')]) === String(blockerId))
      expect(String(b?.[col(t, 'blocking')])).toBe('1')

      const locks = await h.using((s) => port.locks(s))
      expect(locks.rows.some((r) => String(r[col(locks, 'session_id')]) === String(blockerId))).toBe(true)

      await h.using((s) => port.terminate(s, String(blockerId)))
      // the waiter goes on once the blocker's transaction is rolled back
      expect(await waiting).toBeUndefined()
      const after = await adminRows(
        'master',
        'SELECT v FROM dbo.t WHERE id = 1'.replace('dbo.t', `${DB}.dbo.t`),
      )
      expect(Number(after[0]?.[0])).toBe(1)
    } finally {
      blocker.close()
      waiter.close()
    }
  })

  it('refuses an id that is not a session number', async () => {
    await expect(h.using((s) => port.terminate(s, '1; SHUTDOWN'))).rejects.toMatchObject({
      kind: 'invalid-value',
    })
  })

  it('shows a login without VIEW SERVER STATE its own sessions, and refuses it KILL with a clear message', async () => {
    const t = await low.using((s) => (low.engine.feature('activity') as MssqlActivityPort).sessions(s))
    const login = t.columns.findIndex((c) => c.name === 'login')
    expect(t.rows.length).toBeGreaterThan(0)
    for (const r of t.rows) expect(r[login]).toBe(LOW)
    await expect(
      low.using((s) => (low.engine.feature('activity') as MssqlActivityPort).locks(s)),
    ).rejects.toThrow(/VIEW SERVER STATE/)
    const [[spid]] = (await adminRows(
      'master',
      'SELECT MIN(session_id) FROM sys.dm_exec_sessions WHERE is_user_process = 1',
    )) as unknown as [[number]]
    await expect(
      low.using((s) => (low.engine.feature('activity') as MssqlActivityPort).terminate?.(s, String(spid))),
    ).rejects.toMatchObject({
      kind: 'permission',
    })
  })
})

describe('settings', () => {
  const port = h.engine.feature('settings') as MssqlSettingsPort

  it('lists the configuration with ranges, and marks what the login may change', async () => {
    const rows = await h.using((s) => port.list(s))
    const cost = rows.find((r) => r.name === 'cost threshold for parallelism')
    expect(cost?.value).toMatch(/^[0-9]+$/)
    expect(cost?.description).toContain('0–32767')
    const lowRows = await low.using((s) => (low.engine.feature('settings') as MssqlSettingsPort).list(s))
    expect(lowRows.length).toBe(rows.length)
    expect(lowRows.every((r) => !r.editable)).toBe(true)
  })

  it('previews and applies sp_configure with RECONFIGURE, and refuses a value out of range', async () => {
    const before = (await h.using((s) => port.list(s))).find(
      (r) => r.name === 'remote query timeout (s)',
    )?.value
    expect(before).toBeDefined()
    const preview = await h.using((s) => port.preview(s, 'remote query timeout (s)', '601'))
    expect(preview.map((q) => q.text)).toEqual([
      "EXEC sys.sp_configure N'remote query timeout (s)', 601",
      'RECONFIGURE',
    ])
    try {
      await h.using((s) => port.set(s, 'remote query timeout (s)', '601'))
      const now = (await h.using((s) => port.list(s))).find((r) => r.name === 'remote query timeout (s)')
      expect(now?.value).toBe('601')
    } finally {
      await h.using((s) => port.set(s, 'remote query timeout (s)', before!))
    }
    await expect(h.using((s) => port.set(s, 'remote query timeout (s)', '-5'))).rejects.toMatchObject({
      kind: 'invalid-value',
    })
    await expect(
      h.using((s) => port.set(s, 'remote query timeout (s)', '1; SHUTDOWN')),
    ).rejects.toMatchObject({
      kind: 'invalid-value',
    })
    await expect(h.using((s) => port.set(s, 'no such option', '1'))).rejects.toMatchObject({
      kind: 'not-found',
    })
  })

  it('refuses an advanced option while advanced options are hidden', async () => {
    const show = (
      await adminRows(
        'master',
        "SELECT CONVERT(int, value_in_use) FROM sys.configurations WHERE name = 'show advanced options'",
      )
    )[0]?.[0]
    if (Number(show) === 1) return // the server under test shows them; nothing to refuse
    await expect(h.using((s) => port.set(s, 'max degree of parallelism', '2'))).rejects.toThrow(
      /show advanced options/,
    )
  })

  it('refuses sp_configure to a login without ALTER SETTINGS as a permission error', async () => {
    const value = (await h.using((s) => port.list(s))).find(
      (r) => r.name === 'remote query timeout (s)',
    )?.value
    await expect(
      low.using((s) =>
        (low.engine.feature('settings') as MssqlSettingsPort).set(s, 'remote query timeout (s)', value!),
      ),
    ).rejects.toMatchObject({ kind: 'permission' })
  })

  it('reads and writes database options with ALTER DATABASE', async () => {
    const stored = await h.using((s) => port.stored(s))
    const of = (name: string) => stored.find((r) => r.database === DB && r.name === name)
    expect(of('RECOVERY')?.value).toMatch(/FULL|SIMPLE/)
    expect(of('AUTO_SHRINK')?.value).toBe('OFF')
    const scope = { level: 'stored' as const, database: DB, account: null }
    const preview = await h.using((s) => port.preview(s, 'auto_shrink', 'on', scope))
    expect(preview.map((q) => q.text)).toEqual([`ALTER DATABASE [${DB}] SET AUTO_SHRINK ON`])
    await h.using((s) => port.set(s, 'AUTO_SHRINK', 'ON', scope))
    await h.using((s) => port.set(s, 'RECOVERY', 'SIMPLE', scope))
    const after = await h.using((s) => port.stored(s))
    expect(after.find((r) => r.database === DB && r.name === 'AUTO_SHRINK')?.value).toBe('ON')
    expect(after.find((r) => r.database === DB && r.name === 'RECOVERY')?.value).toBe('SIMPLE')
    await expect(h.using((s) => port.set(s, 'AUTO_SHRINK', 'maybe', scope))).rejects.toMatchObject({
      kind: 'invalid-value',
    })
    await expect(h.using((s) => port.set(s, 'ENCRYPTION', 'ON', scope))).rejects.toMatchObject({
      kind: 'invalid-value',
    })
    await expect(
      h.using((s) => port.set(s, 'AUTO_SHRINK', 'ON', { level: 'stored', database: DB, account: 'x' })),
    ).rejects.toThrow(/per database/)
    // the low login has no ALTER on the database
    await expect(
      low.using((s) =>
        (low.engine.feature('settings') as MssqlSettingsPort).set(s, 'AUTO_SHRINK', 'OFF', scope),
      ),
    ).rejects.toMatchObject({
      kind: 'permission',
    })
  })
})

describe('status', () => {
  const port = h.engine.feature('status') as MssqlStatusPort

  it('reads the counters, the waits and the start time', async () => {
    const snap = await h.using((s) => port.snapshot(s))
    expect(snap.startedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
    const v = snap.values
    expect(v['server.view_server_state']).toBe('1')
    for (const key of [
      'server.version',
      'server.connections',
      'server.cpu_count',
      'perf.batch_requests',
      'perf.page_life_expectancy',
      'perf.deadlocks',
      'perf.transactions',
      'database.transactions',
      'database.percent_log_used',
      'waits.total_ms',
    ])
      expect(v[key], key).toMatch(/^[0-9.]+$/)
    expect(Number(v['perf.buffer_cache_hit_ratio'])).toBeGreaterThan(0)
    // every chart draws keys the snapshot has
    for (const chart of port.charts(await h.using(async (s) => s)))
      for (const series of chart.series) expect(v[series.key], `${chart.id}: ${series.key}`).toBeDefined()
  })

  it('lists the databases with their sizes and backups, and the costliest statements', async () => {
    const t = await h.using((s) => port.databases(s))
    const name = t.columns.findIndex((c) => c.name === 'database')
    expect(t.columns.map((c) => c.name)).toContain('last_full_backup')
    const row = t.rows.find((r) => r[name] === DB)
    expect(Number(row?.[t.columns.findIndex((c) => c.name === 'data_bytes')])).toBeGreaterThan(0)
    await h.using((s) => s.rows('SELECT COUNT(*) FROM dbo.t'))
    const st = await h.using((s) => port.statements(s, { orderBy: 'execution_count', limit: 5 }))
    expect(st?.rows.length).toBeGreaterThan(0)
    expect(st?.rows.length).toBeLessThanOrEqual(5)
    await expect(h.using((s) => port.statements(s, { orderBy: 'x; DROP TABLE t' }))).rejects.toMatchObject({
      kind: 'invalid-value',
    })
  })

  it('runs the advisor against the server as it is', async () => {
    await admin('master', `ALTER DATABASE ${DB} SET AUTO_CLOSE ON`)
    try {
      const found = await h.using((s) => port.advise(s))
      const close = found.find((f) => f.id === 'auto-close')
      expect(close?.value).toContain(DB)
      // a database never backed up
      expect(found.find((f) => f.id === 'no-full-backup')?.value).toContain(DB)
    } finally {
      await admin('master', `ALTER DATABASE ${DB} SET AUTO_CLOSE OFF`)
    }
  })

  it('gives a login without VIEW SERVER STATE the version and the reason, and no advisor', async () => {
    const lowPort = low.engine.feature('status') as MssqlStatusPort
    const snap = await low.using((s) => lowPort.snapshot(s))
    expect(snap.values['server.view_server_state']).toBe('0')
    expect(snap.values['server.version']).toMatch(/^\d+\./)
    expect(snap.startedAt).not.toBeNull()
    expect(await low.using((s) => lowPort.statements(s))).toBeNull()
    await expect(low.using((s) => lowPort.advise(s))).rejects.toThrow(/VIEW SERVER STATE/)
    const caps = await low.using((s) => low.engine.capabilities(s))
    expect(caps.has('status')).toBe(true)
    expect(caps.has('status.advisor')).toBe(false)
    // the databases list works without it
    const t = await low.using((s) => lowPort.databases(s))
    expect(t.rows.length).toBeGreaterThan(0)
  })
})

describe('maintenance', () => {
  const port = h.engine.feature('maintenance') as MssqlMaintenancePort
  const dbRef = ref(1, ['database', DB])
  const tableRef = ref(1, ['database', DB], ['schema', 'dbo'], ['table', 't'])

  it('offers the database and table operations, the indexes of the table among their options', async () => {
    expect((await h.using((s) => port.operations(s, dbRef))).map((o) => o.id)).toEqual([
      'update-statistics',
      'checkdb',
      'shrink',
    ])
    const ops = await h.using((s) => port.operations(s, tableRef))
    expect(ops.map((o) => o.id)).toEqual(['rebuild', 'reorganize', 'update-statistics', 'checktable'])
    const index = ops[0]?.options?.find((o) => o.name === 'index')
    expect(index?.options?.length).toBe(2)
  })

  it('writes the statements with their options and refuses what was not offered', async () => {
    const text = (r: ObjectRef, id: string, o?: Record<string, string>) =>
      h.using(async (s) => port.statement(s, r, id, o).text)
    expect(await text(tableRef, 'rebuild', { fillfactor: '90', sortInTempdb: 'true' })).toBe(
      'ALTER INDEX ALL ON [dbo].[t] REBUILD WITH (FILLFACTOR = 90, SORT_IN_TEMPDB = ON)',
    )
    expect(await text(tableRef, 'update-statistics', { fullscan: 'true' })).toBe(
      'UPDATE STATISTICS [dbo].[t] WITH FULLSCAN',
    )
    expect(await text(dbRef, 'checkdb', { physicalOnly: 'true' })).toBe(
      `DBCC CHECKDB (N'${DB}') WITH NO_INFOMSGS, PHYSICAL_ONLY`,
    )
    expect(await text(dbRef, 'shrink', { targetPercent: '10' })).toBe(
      `DBCC SHRINKDATABASE (N'${DB}', 10) WITH NO_INFOMSGS`,
    )
    await expect(text(tableRef, 'rebuild', { fillfactor: '101' })).rejects.toMatchObject({
      kind: 'invalid-value',
    })
    await expect(text(tableRef, 'rebuild', { nope: '1' })).rejects.toMatchObject({ kind: 'invalid-value' })
    await expect(text(tableRef, 'update-statistics', { fullscan: 'true', resample: 'true' })).rejects.toThrow(
      /one of/,
    )
    // from another database the table's statement runs in its own
    const other = await harness('master').using(async (s) => port.statement(s, tableRef, 'checktable').text)
    expect(other).toBe(`EXEC [${DB}].sys.sp_executesql N'DBCC CHECKTABLE (N''[dbo].[t]'') WITH NO_INFOMSGS'`)
  })

  it('runs each operation and reports what the server says', async () => {
    const run = (r: ObjectRef, id: string, o?: Record<string, string>) =>
      h.using(async (s) => {
        const out = []
        for await (const item of port.run(s, r, id, o)) out.push(item)
        return out
      })
    for (const id of ['rebuild', 'reorganize', 'update-statistics', 'checktable'])
      expect(
        (await run(tableRef, id)).filter((i) => i.kind === 'error'),
        id,
      ).toEqual([])
    for (const id of ['update-statistics', 'checkdb'])
      expect(
        (await run(dbRef, id)).filter((i) => i.kind === 'error'),
        id,
      ).toEqual([])
    expect((await run(dbRef, 'shrink', { truncateOnly: 'true' })).filter((i) => i.kind === 'error')).toEqual(
      [],
    )
    const bad = await run(tableRef, 'vacuum')
    expect(bad[0]?.kind).toBe('error')
  })

  it('lists the indexes with their fragmentation, and without it for a login that may not see it', async () => {
    const t = await h.using((s) => port.overview(s, dbRef))
    const col = (n: string) => t.columns.findIndex((c) => c.name === n)
    const row = t.rows.find((r) => r[col('table')] === 't')
    expect(row?.[col('fragmentation_percent')]).not.toBeNull()
    expect(Number(row?.[col('rows')])).toBe(1)
    const lowT = await low.using((s) =>
      (low.engine.feature('maintenance') as MssqlMaintenancePort).overview(s, dbRef),
    )
    expect(lowT.rows.every((r) => r[col('fragmentation_percent')] === null)).toBe(true)
  })
})

describe('explain', () => {
  const port = h.engine.feature('explain') as MssqlExplainPort
  const q = (text: string, params?: string[]) => ({
    language: 'sql:mssql',
    text,
    ...(params ? { params } : {}),
  })
  const walk = (n: PlanNode): PlanNode[] => [n, ...n.children.flatMap(walk)]

  beforeAll(async () => {
    await admin(
      DB,
      'CREATE TABLE dbo.big (id int PRIMARY KEY, k int NOT NULL, v nvarchar(50))',
      "INSERT dbo.big SELECT TOP (2000) ROW_NUMBER() OVER (ORDER BY (SELECT 1)), ROW_NUMBER() OVER (ORDER BY (SELECT 1)) % 50, N'x' FROM sys.all_columns",
    )
  })

  it('reads the estimated plan into a tree with costs, objects and predicates', async () => {
    const r = await h.using((s) =>
      port.explain(s, q('SELECT b.v FROM dbo.big b WHERE b.id = 7 OR b.k = 3'), { analyze: false }),
    )
    expect(r.format).toBe('tree')
    if (r.format !== 'tree') return
    const plan = r.plan
    expect(plan.root.type).toBe('SELECT')
    expect(plan.root.cost?.total).toBeGreaterThan(0)
    expect(plan.executionMs).toBeNull()
    const scan = walk(plan.root).find((n) => n.relation === 'dbo.big')
    expect(scan?.type).toMatch(/Scan|Seek/)
    expect(scan?.alias).toBe('b')
    expect(Object.values(scan?.conditions ?? {}).join(' ')).toContain('[k]')
    expect(scan?.actual).toBeNull()
    // nothing ran: the session is back to running statements
    expect(await h.using((s) => s.rows('SELECT 1'))).toEqual([['1']])
  })

  it('takes the seek keys of an index seek, and a plan of a parameterised statement', async () => {
    const r = await h.using((s) =>
      port.explain(s, q('SELECT v FROM dbo.big WHERE id = @p0', ['7']), { analyze: false }),
    )
    if (r.format !== 'tree') throw new Error('not a tree')
    const seek = walk(r.plan.root).find((n) => n.type === 'Clustered Index Seek')
    expect(seek?.conditions['Seek Predicates']).toMatch(/^big\.id = /)
  })

  it('runs the statement for the actual plan and leaves the data as it was', async () => {
    const r = await h.using((s) =>
      port.explain(s, q("UPDATE dbo.big SET v = N'changed' WHERE k = 3"), { analyze: true }),
    )
    if (r.format !== 'tree') throw new Error('not a tree')
    expect(r.plan.root.type).toBe('UPDATE')
    const nodes = walk(r.plan.root)
    const scan = nodes.find((n) => n.relation === 'dbo.big' && n.actual !== null && /Scan/.test(n.type))
    expect(scan?.actual?.loops).toBeGreaterThan(0)
    expect(nodes.some((n) => n.actual !== null && n.actual.rows * n.actual.loops === 40)).toBe(true)
    const [[changed]] = (await adminRows(
      DB,
      "SELECT COUNT(*) FROM dbo.big WHERE v = N'changed'",
    )) as unknown as [[number]]
    expect(Number(changed)).toBe(0)
  })

  it('keeps an open transaction open, rolling back to a savepoint', async () => {
    const s = await h.dedicated()
    try {
      await s.exec('BEGIN TRANSACTION')
      await s.exec("UPDATE dbo.big SET v = N'mine' WHERE id = 1")
      await port.explain(s, q('DELETE FROM dbo.big WHERE id = 2'), { analyze: true })
      expect(s.conn.inTransaction).toBe(true)
      expect(await s.rows('SELECT COUNT(*) FROM dbo.big WHERE id IN (1, 2)')).toEqual([['2']])
      expect(await s.rows('SELECT v FROM dbo.big WHERE id = 1')).toEqual([['mine']])
      await s.exec('ROLLBACK TRANSACTION')
    } finally {
      s.release()
    }
  })

  it('plans each statement of a batch, and refuses one that ends transactions', async () => {
    const r = await h.using((s) =>
      port.explain(s, q('SELECT COUNT(*) FROM dbo.big; SELECT TOP 1 v FROM dbo.big ORDER BY k'), {
        analyze: false,
      }),
    )
    if (r.format !== 'tree') throw new Error('not a tree')
    expect(r.plan.root.type).toBe('Batch')
    expect(r.plan.root.children.map((c) => c.type)).toEqual(['SELECT', 'SELECT'])
    await expect(h.using((s) => port.explain(s, q('COMMIT'), { analyze: true }))).rejects.toThrow(
      /transaction/,
    )
  })

  it('says a login without SHOWPLAN permission may not see plans', async () => {
    await expect(
      low.using((s) =>
        (low.engine.feature('explain') as MssqlExplainPort).explain(s, q('SELECT COUNT(*) FROM dbo.t'), {
          analyze: false,
        }),
      ),
    ).rejects.toMatchObject({ kind: 'permission' })
    const caps = await h.using((s) => h.engine.capabilities(s))
    expect(caps.has('query.explain')).toBe(true)
  })
})

describe('accounts', () => {
  const port = h.engine.feature('accounts') as MssqlAccountsPort
  const NEW = named('acct')
  const GROUP = named('grp')
  const PASS = 'Acct-Pass-2026!x'
  const preview = (c: Record<string, unknown>) =>
    h.using(async (s) => (await port.previewChange(s, c as never)).map((q) => q.text))
  const apply = (c: Record<string, unknown>) => h.using((s) => port.applyChange(s, c as never))

  afterAll(async () => {
    await admin(
      'master',
      `IF SUSER_ID(N'${NEW}') IS NOT NULL DROP LOGIN [${NEW}]`,
      `IF SUSER_ID(N'${NEW}_r') IS NOT NULL DROP LOGIN [${NEW}_r]`,
      `IF SUSER_ID(N'${GROUP}') IS NOT NULL DROP SERVER ROLE [${GROUP}]`,
    )
  })

  it('lists logins and server roles with what they are, and masks passwords in every statement', async () => {
    const list = await h.using((s) => port.list(s))
    const sa = list.find((a) => a.name === 'sa')
    expect(sa?.native).toMatchObject({ authentication: 'sql', superuser: true, predefined: false })
    const sysadmin = list.find((a) => a.name === 'sysadmin')
    expect(sysadmin).toMatchObject({
      canLogin: false,
      native: { authentication: 'role', predefined: true, readOnly: true },
    })
    expect(port.attributes).toContain('checkPolicy')
    const texts = await preview({
      kind: 'create-role',
      role: {
        name: NEW,
        login: true,
        password: PASS,
        checkPolicy: true,
        checkExpiration: false,
        createDb: true,
      },
    })
    expect(texts).toEqual([
      `CREATE LOGIN [${NEW}] WITH PASSWORD = N'********', CHECK_POLICY = ON, CHECK_EXPIRATION = OFF`,
      `ALTER SERVER ROLE [dbcreator] ADD MEMBER [${NEW}]`,
    ])
  })

  it('creates a login, changes it and its memberships, and drops it', async () => {
    const shown = await apply({
      kind: 'create-role',
      role: { name: NEW, login: true, password: PASS, checkPolicy: false, defaultDatabase: DB },
    })
    expect(shown.map((q) => q.text).join('\n')).not.toContain(PASS)
    await apply({ kind: 'create-role', role: { name: GROUP, login: false } })
    await apply({ kind: 'membership', action: 'grant', role: GROUP, member: NEW })
    await apply({ kind: 'alter-role', name: NEW, change: { login: false, createRole: true } })
    const one = await h.using((s) => port.get(s, NEW))
    expect(one).toMatchObject({
      canLogin: false,
      native: { checkPolicy: false, defaultDatabase: DB, createRole: true, authentication: 'sql' },
    })
    expect((one?.native.memberOf as { role: string }[]).map((m) => m.role).sort()).toEqual(
      [GROUP, 'securityadmin'].sort(),
    )
    // the new password works
    await apply({ kind: 'alter-role', name: NEW, change: { login: true, password: 'Second-Pass-2026!y' } })
    const conn = await MssqlConn.open(SERVER, { user: NEW, password: 'Second-Pass-2026!y' }, 'master')
    conn.close()
    await apply({ kind: 'alter-role', name: NEW, change: { rename: `${NEW}_r` } })
    await apply({ kind: 'drop-roles', names: [`${NEW}_r`, GROUP] })
    const after = (await h.using((s) => port.list(s))).map((a) => a.name)
    expect(after).not.toContain(`${NEW}_r`)
    expect(after).not.toContain(GROUP)
  })

  it('refuses what SQL Server has no place for, and a password the policy refuses as an invalid value', async () => {
    await expect(
      preview({ kind: 'create-role', role: { name: 'x', login: true, password: 'p', replication: true } }),
    ).rejects.toThrow(/replication/)
    await expect(preview({ kind: 'create-role', role: { name: 'x', login: true } })).rejects.toThrow(
      /password/,
    )
    await expect(
      preview({
        kind: 'create-role',
        role: { name: 'x', login: true, password: 'p', checkPolicy: false, checkExpiration: true },
      }),
    ).rejects.toThrow(/CHECK_POLICY/)
    await expect(
      apply({ kind: 'create-role', role: { name: NEW, login: true, password: 'a', checkPolicy: true } }),
    ).rejects.toMatchObject({
      kind: 'invalid-value',
    })
    await expect(preview({ kind: 'alter-role', name: 'sysadmin', change: { login: true } })).rejects.toThrow(
      /cannot log in/,
    )
  })

  it('maps a login to users of databases, with database roles', async () => {
    await apply({ kind: 'create-role', role: { name: NEW, login: true, password: PASS, checkPolicy: false } })
    try {
      const texts = await preview({
        kind: 'database-user',
        action: 'create',
        database: DB,
        login: NEW,
        roles: ['db_datareader'],
      })
      expect(texts).toEqual([
        `CREATE USER [${NEW}] FOR LOGIN [${NEW}]`,
        `ALTER ROLE [db_datareader] ADD MEMBER [${NEW}]`,
      ])
      await apply({
        kind: 'database-user',
        action: 'create',
        database: DB,
        login: NEW,
        roles: ['db_datareader'],
      })
      const one = await h.using((s) => port.get(s, NEW))
      expect(one?.native.databases).toEqual([
        { database: DB, user: NEW, defaultSchema: 'dbo', roles: ['db_datareader'] },
      ])
      await apply({ kind: 'database-user', action: 'alter', database: DB, name: NEW, defaultSchema: 'guest' })
      expect((await h.using((s) => port.get(s, NEW)))?.native.databases).toMatchObject([
        { defaultSchema: 'guest' },
      ])
      await apply({ kind: 'database-role', action: 'create', database: DB, name: 'auditors' })
      await apply({ kind: 'membership', action: 'grant', role: 'auditors', member: NEW, database: DB })
      expect(await h.using((s) => port.grantees(s))).toEqual(
        expect.arrayContaining([NEW, 'auditors', 'db_owner', LOW]),
      )
      await apply({ kind: 'database-user', action: 'drop', database: DB, name: NEW })
      await apply({ kind: 'database-role', action: 'drop', database: DB, name: 'auditors' })
      expect((await h.using((s) => port.get(s, NEW)))?.native.databases).toEqual([])
    } finally {
      await apply({ kind: 'drop-roles', names: [NEW] })
    }
  })

  it('grants, denies and revokes at the object, schema, database and server level, and reports each', async () => {
    const table = port.targetOf(ref(1, ['database', DB], ['schema', 'dbo'], ['table', 't']))
    expect(table).toEqual({ kind: 'object', schema: 'dbo', name: 't', objectKind: 'table' })
    await apply({
      kind: 'privilege',
      action: 'grant',
      target: table,
      privileges: ['INSERT', 'update'],
      grantees: [LOW],
      grantOption: true,
    })
    await apply({ kind: 'privilege', action: 'deny', target: table, privileges: ['DELETE'], grantees: [LOW] })
    let report = await h.using((s) => port.privileges(s, table as never))
    expect(report.deny).toBe(true)
    expect(report.owner).toBe('dbo')
    const mine = (report.entries as MssqlAclEntry[]).find((e) => e.grantee === LOW)
    expect(mine?.privileges).toEqual(
      expect.arrayContaining([
        { privilege: 'SELECT', grantable: false, denied: false },
        { privilege: 'INSERT', grantable: true, denied: false },
        { privilege: 'UPDATE', grantable: true, denied: false },
        { privilege: 'DELETE', grantable: false, denied: true },
      ]),
    )
    expect(
      await preview({
        kind: 'privilege',
        action: 'revoke',
        target: table,
        privileges: ['INSERT'],
        grantees: [LOW],
        grantOption: true,
      }),
    ).toEqual([`REVOKE GRANT OPTION FOR INSERT ON OBJECT::[dbo].[t] FROM [${LOW}] CASCADE`])
    await apply({ kind: 'privilege', action: 'revoke', target: table, privileges: 'ALL', grantees: [LOW] })
    report = await h.using((s) => port.privileges(s, table as never))
    expect((report.entries as MssqlAclEntry[]).some((e) => e.grantee === LOW)).toBe(false)
    await apply({
      kind: 'privilege',
      action: 'grant',
      target: table,
      privileges: ['SELECT'],
      grantees: [LOW],
    })
    await expect(
      preview({
        kind: 'privilege',
        action: 'grant',
        target: table,
        privileges: ['EXECUTE'],
        grantees: [LOW],
      }),
    ).rejects.toThrow(/not a permission/)
    await expect(
      preview({
        kind: 'privilege',
        action: 'grant',
        target: table,
        privileges: ['SELECT; DROP TABLE t'],
        grantees: [LOW],
      }),
    ).rejects.toThrow(/not a permission/)

    const schema = { kind: 'schema', schema: 'dbo' }
    await apply({
      kind: 'privilege',
      action: 'grant',
      target: schema,
      privileges: ['EXECUTE'],
      grantees: [null],
    })
    report = await h.using((s) => port.privileges(s, schema as never))
    expect((report.entries as MssqlAclEntry[]).find((e) => e.grantee === null)?.privileges).toEqual([
      { privilege: 'EXECUTE', grantable: false, denied: false },
    ])
    await apply({
      kind: 'privilege',
      action: 'revoke',
      target: schema,
      privileges: ['EXECUTE'],
      grantees: [null],
    })

    const database = { kind: 'database', name: DB }
    expect((await h.using((s) => port.privileges(s, database as never))).available).toContain('CREATE TABLE')
    await apply({
      kind: 'privilege',
      action: 'grant',
      target: database,
      privileges: ['SHOWPLAN'],
      grantees: [LOW],
    })
    const plan = await low.using((s) =>
      (low.engine.feature('explain') as MssqlExplainPort).explain(
        s,
        { language: 'sql:mssql', text: 'SELECT * FROM dbo.t' },
        { analyze: false },
      ),
    )
    expect(plan.format).toBe('tree')
    await apply({
      kind: 'privilege',
      action: 'revoke',
      target: database,
      privileges: ['SHOWPLAN'],
      grantees: [LOW],
    })

    // server permissions are granted in master
    const server = port.targetOf(ref(1))
    expect(
      await preview({
        kind: 'privilege',
        action: 'grant',
        target: server,
        privileges: ['VIEW SERVER STATE'],
        grantees: [LOW],
      }),
    ).toEqual([`EXEC [master].sys.sp_executesql N'GRANT VIEW SERVER STATE TO [${LOW}]'`])
    await apply({
      kind: 'privilege',
      action: 'grant',
      target: server,
      privileges: ['VIEW SERVER STATE'],
      grantees: [LOW],
    })
    const lowCaps = await low.using((s) => low.engine.capabilities(s))
    expect(lowCaps.has('status.advisor')).toBe(true)
    const grants = await h.using((s) => port.grantsTo(s, LOW), { level: 'server' })
    expect(grants.rows.some((r) => r.includes('VIEW SERVER STATE'))).toBe(true)
    await apply({
      kind: 'privilege',
      action: 'revoke',
      target: server,
      privileges: ['VIEW SERVER STATE'],
      grantees: [LOW],
    })
  })

  it('offers a login only the changes it may make, and changes its own password with the one it has', async () => {
    expect(await h.using((s) => port.changeKindsFor(s))).toEqual(
      expect.arrayContaining(['create-role', 'drop-roles', 'privilege']),
    )
    const lowPort = low.engine.feature('accounts') as MssqlAccountsPort
    expect(await low.using((s) => lowPort.changeKindsFor(s))).toEqual(['privilege'])
    // without ALTER ANY LOGIN the server wants the current password
    await expect(low.using((s) => lowPort.changeOwnPassword(s, 'Other-Pass-2026!z'))).rejects.toMatchObject({
      kind: 'permission',
    })
    await low.using((s) => lowPort.changeOwnPassword(s, 'Other-Pass-2026!z', LOW_CREDS.password))
    const conn = await MssqlConn.open(SERVER, { user: LOW, password: 'Other-Pass-2026!z' }, DB)
    conn.close()
    await admin('master', `ALTER LOGIN [${LOW}] WITH PASSWORD = N'${LOW_CREDS.password}'`)
  })
})

describe('provisioning', () => {
  const port = h.engine.feature('provisioning')!
  const NAME = named('prov')
  const P1 = 'derived-0123456789abcdef'
  const P2 = 'derived-fedcba9876543210'
  const canConnect = async (password: string) => {
    try {
      const c = await MssqlConn.open(SERVER, { user: NAME, password }, DB)
      c.close()
      return true
    } catch {
      return false
    }
  }
  afterAll(async () => {
    await admin(DB, `IF USER_ID(N'${NAME}') IS NOT NULL DROP USER [${NAME}]`)
    await admin('master', `IF SUSER_ID(N'${NAME}') IS NOT NULL DROP LOGIN [${NAME}]`)
  })

  it('names a login for any identity, and refuses what SQL Server would not make a SQL login of', () => {
    expect(port.loginName('ana@example.com')).toEqual({ name: 'ana@example.com' })
    const long = port.loginName('x'.repeat(300))
    expect('name' in long && [...long.name].length).toBe(128)
    expect(port.loginName('x'.repeat(300))).toEqual(long)
    expect(mssqlLoginName('DOMAIN\\ana')).toHaveProperty('error')
    expect(mssqlLoginName('##MS_x')).toHaveProperty('error')
  })

  it('makes a login with a user in the database, keeps a matching password, sets another', async () => {
    expect(await h.using((s) => port.ensureLogin(s, { name: NAME, password: P1 }))).toEqual({
      created: true,
      passwordChanged: true,
      outcome: 'created',
    })
    expect(await canConnect(P1)).toBe(true)
    const user = await adminRows(
      DB,
      `SELECT COUNT(*) FROM sys.database_role_members m JOIN sys.database_principals p ON p.principal_id = m.member_principal_id WHERE p.name = N'${NAME}'`,
    )
    expect(user[0]?.[0]).toBe('0')
    expect(await h.using((s) => port.ensureLogin(s, { name: NAME, password: P1 }))).toMatchObject({
      outcome: 'unchanged',
    })
    expect(await h.using((s) => port.ensureLogin(s, { name: NAME, password: P2 }))).toMatchObject({
      outcome: 'updated',
    })
    expect(await canConnect(P2)).toBe(true)
    expect(await canConnect(P1)).toBe(false)
  })

  it('locks a login and ends its sessions, and unlocks it', async () => {
    const held = await MssqlConn.open(SERVER, { user: NAME, password: P2 }, DB)
    try {
      const locked = await h.using((s) => port.lockLogin(s, NAME))
      expect(locked.changed).toBe(true)
      expect(locked.terminated).toBeGreaterThanOrEqual(1)
      expect(await canConnect(P2)).toBe(false)
      await expect(h.using((s) => port.ensureLogin(s, { name: NAME, password: P2 }))).rejects.toBeInstanceOf(
        MssqlLoginProvisionError,
      )
      expect(await h.using((s) => port.lockLogin(s, NAME))).toMatchObject({ changed: false })
      expect(await h.using((s) => port.unlockLogin(s, NAME))).toEqual({ changed: true })
      expect(await canConnect(P2)).toBe(true)
    } finally {
      held.close()
    }
  })

  it('leaves a role or an unknown name alone', async () => {
    await expect(
      h.using((s) => port.ensureLogin(s, { name: 'sysadmin', password: P1 })),
    ).rejects.toMatchObject({
      reason: 'not-a-login',
    })
    await expect(h.using((s) => port.lockLogin(s, `${NAME}_none`))).rejects.toMatchObject({
      reason: 'not-found',
    })
  })

  it('is offered to a login with ALTER ANY LOGIN only', async () => {
    expect((await h.using((s) => h.engine.capabilities(s))).has('signon.provision')).toBe(true)
    expect((await low.using((s) => low.engine.capabilities(s))).has('signon.provision')).toBe(false)
  })
})
