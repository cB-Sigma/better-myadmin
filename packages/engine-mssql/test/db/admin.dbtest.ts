/**
 * The administration ports: activity (sessions, locks, KILL) and settings (the configuration and
 * database options), as the administrator and as a login with no server permissions.
 */
import type { Credentials } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  type MssqlActivityPort,
  MssqlConn,
  type MssqlSettingsPort,
  createMssqlEngine,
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
