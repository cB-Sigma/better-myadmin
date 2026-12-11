import type { Cell } from '@bettermyadmin/engine-api'
import type { Session } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PgActivityPort } from '../../../src/server/admin/activity.ts'
import type { PgReplicationPort } from '../../../src/server/admin/replication.ts'
import type { AdminTable } from '../../../src/server/admin/run.ts'
import type { PgSettingsPort } from '../../../src/server/admin/settings.ts'
import type { PgStatusPort } from '../../../src/server/admin/status.ts'
import { PgEngineError } from '../../../src/server/errors.ts'
import { createPostgresqlEngine } from '../../../src/server/index.ts'
import { atLeast, major } from '../../../src/server/version.ts'
import {
  PLAIN,
  SUPER,
  admin,
  collect,
  dbScope,
  dropDatabase,
  freshDatabase,
  named,
  ofKind,
  request,
  sql,
} from '../support.ts'

/**
 * Activity, settings, statistics and replication against a real server that other suites use at
 * the same time: only backends this file opened are signalled, and the one cluster-wide parameter
 * it sets (reloadable, harmless) is reset before the test ends.
 */
const DB = named('adm_server')
const engine = createPostgresqlEngine()
const activity = engine.feature('activity') as PgActivityPort
const settings = engine.feature('settings') as PgSettingsPort
const status = engine.feature('status') as PgStatusPort
const replication = engine.feature('replication') as PgReplicationPort

let s: Session
let plain: Session
let v = 0

const open = (creds = SUPER) => engine.connector.openDedicated(request(dbScope(DB), { creds }))
const pidOf = (session: Session) => String(session.target.pid)
const col = (t: AdminTable, name: string) => {
  const i = t.columns.findIndex((c) => c.name === name)
  if (i < 0) throw new Error(`no column ${name} in ${t.columns.map((c) => c.name).join(', ')}`)
  return i
}
const rowOf = (t: AdminTable, name: string, value: Cell) => t.rows.find((r) => r[col(t, name)] === value)
const kindOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p
    return 'no error'
  } catch (e) {
    return e instanceof PgEngineError ? e.engineError.kind : `not an engine error: ${String(e)}`
  }
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

beforeAll(async () => {
  await freshDatabase(DB)
  await admin(
    DB,
    `CREATE TABLE t (id int PRIMARY KEY, v text); INSERT INTO t VALUES (1, 'a'); GRANT SELECT ON t TO "${PLAIN.user}"`,
  )
  s = await open()
  plain = await open(PLAIN)
  v = s.identity.versionInt
})
afterAll(async () => {
  s?.destroy()
  plain?.destroy()
  await engine.connector.closeAll()
  await dropDatabase(DB)
})

describe('activity', () => {
  it('lists the sessions with the pid as the id column', async () => {
    const t = await activity.sessions(s)
    expect(t.idColumn).toBe(0)
    expect(t.columns[0]?.name).toBe('pid')
    const mine = rowOf(t, 'pid', pidOf(s))
    expect(mine?.[col(t, 'database')]).toBe(DB)
    expect(mine?.[col(t, 'role')]).toBe(SUPER.user)
    expect(mine?.[col(t, 'state')]).toBe('active')
    expect(mine?.[col(t, 'own')]).toBe('t')
    expect(String(mine?.[col(t, 'query')])).toContain('pg_stat_activity')
    // the other session of this file is there too, idle
    expect(rowOf(t, 'pid', pidOf(plain))?.[col(t, 'state')]).toBe('idle')
  })

  it('shows a role without statistics rights its own session in full and the others blank', async () => {
    const t = await activity.sessions(plain)
    expect(rowOf(t, 'pid', pidOf(plain))?.[col(t, 'state')]).toBe('active')
    const other = rowOf(t, 'pid', pidOf(s))
    expect(other).toBeDefined()
    expect(other?.[col(t, 'state')]).toBeNull()
    expect(other?.[col(t, 'query')]).toBe('<insufficient privilege>')
  })

  it('reports who blocks whom, and lists the locks', async () => {
    const holder = await open()
    const waiter = await open()
    try {
      await collect(holder.execute(sql('BEGIN; LOCK TABLE t IN ACCESS EXCLUSIVE MODE')))
      const blocked = collect(waiter.execute(sql('SELECT * FROM t')))
      let row: Cell[] | undefined
      for (let i = 0; i < 50; i++) {
        await wait(100)
        const t = await activity.sessions(s)
        row = rowOf(t, 'pid', pidOf(waiter))
        if (row?.[col(t, 'blocked_by')] === `{${pidOf(holder)}}`) {
          expect(row[col(t, 'wait_event_type')]).toBe('Lock')
          break
        }
        row = undefined
      }
      expect(row, 'the waiting session names its blocker').toBeDefined()
      const locks = await activity.locks(s)
      const held = locks.rows.find(
        (r) => r[col(locks, 'pid')] === pidOf(holder) && r[col(locks, 'mode')] === 'AccessExclusiveLock',
      )
      expect(held?.[col(locks, 'relation')]).toBe('t')
      expect(held?.[col(locks, 'granted')]).toBe('t')
      const awaited = locks.rows.find(
        (r) => r[col(locks, 'pid')] === pidOf(waiter) && r[col(locks, 'granted')] === 'f',
      )
      expect(awaited?.[col(locks, 'mode')]).toBe('AccessShareLock')
      // cancelling the waiting statement ends it with the server's own error
      await activity.cancel(s, pidOf(waiter))
      const items = await blocked
      expect(ofKind(items, 'error')[0]?.error.sqlState).toBe('57014')
    } finally {
      holder.destroy()
      waiter.destroy()
    }
  })

  it('terminates a backend, and says so when there is none', async () => {
    const victim = await open()
    const pid = pidOf(victim)
    await activity.terminate(s, pid)
    for (let i = 0; i < 50; i++) {
      await wait(100)
      const t = await activity.sessions(s)
      if (rowOf(t, 'pid', pid) === undefined) break
    }
    expect(rowOf(await activity.sessions(s), 'pid', pid)).toBeUndefined()
    victim.destroy()
    expect(await kindOf(activity.terminate(s, pid))).toBe('not-found')
    expect(await kindOf(activity.cancel(s, '2147483000'))).toBe('not-found')
    expect(await kindOf(activity.cancel(s, '1; SELECT 1'))).toBe('other')
  })

  it('lets a role signal its own backends and refuses those of others', async () => {
    const own = await open(PLAIN)
    try {
      await activity.cancel(plain, pidOf(own))
      expect(await kindOf(activity.cancel(plain, pidOf(s)))).toBe('permission')
      expect(await kindOf(activity.terminate(plain, pidOf(s)))).toBe('permission')
    } finally {
      own.destroy()
    }
  })
})

describe('settings', () => {
  it('lists the parameters with what a page needs to edit them', async () => {
    const list = await settings.list(s)
    expect(list.length).toBeGreaterThan(250)
    const workMem = list.find((r) => r.name === 'work_mem')
    expect(workMem).toMatchObject({
      unit: 'kB',
      context: 'user',
      type: 'integer',
      editable: true,
      sessionEditable: true,
      needsRestart: false,
      pendingRestart: false,
    })
    expect(Number(workMem?.min)).toBeGreaterThan(0)
    expect(workMem?.description).toMatch(/memory/i)
    expect(list.find((r) => r.name === 'shared_buffers')).toMatchObject({
      context: 'postmaster',
      needsRestart: true,
    })
    expect(list.find((r) => r.name === 'block_size')).toMatchObject({ context: 'internal', editable: false })
    expect(list.find((r) => r.name === 'wal_level')?.enumValues).toEqual(['minimal', 'replica', 'logical'])
    expect(list.find((r) => r.name === 'log_statement')).toMatchObject({
      context: 'superuser',
      sessionEditable: true,
    })
  })

  it('shows a role without rights what it may see, none of it editable in the configuration', async () => {
    const list = await settings.list(plain)
    expect(list.find((r) => r.name === 'work_mem')).toMatchObject({ editable: false, sessionEditable: true })
    expect(list.find((r) => r.name === 'log_statement')).toMatchObject({
      editable: false,
      sessionEditable: false,
    })
    // kept from roles without pg_read_all_settings
    expect(list.find((r) => r.name === 'config_file')).toBeUndefined()
    expect(await kindOf(settings.set(plain, 'log_min_duration_sample', '1000'))).toBe('permission')
  })

  it('previews and runs ALTER SYSTEM with a reload, and resets it', async () => {
    // a parameter that only matters with log_statement_sample_rate, which the test servers leave at its default
    const name = 'log_min_duration_sample'
    expect(await settings.previewSystem(s, name, '12345')).toEqual([
      `ALTER SYSTEM SET "${name}" TO '12345'`,
      'SELECT pg_catalog.pg_reload_conf()',
    ])
    expect(await settings.previewSystem(s, 'shared_buffers', '64MB')).toEqual([
      `ALTER SYSTEM SET "shared_buffers" TO '64MB'`,
    ])
    expect(await settings.previewSystem(s, name, null)).toEqual([
      `ALTER SYSTEM RESET "${name}"`,
      'SELECT pg_catalog.pg_reload_conf()',
    ])
    const value = async () => (await settings.list(s)).find((r) => r.name === name)
    const before = (await value())?.value
    try {
      await settings.set(s, name, '12345')
      for (let i = 0; i < 50 && (await value())?.value !== '12345'; i++) await wait(100)
      expect(await value()).toMatchObject({ value: '12345', source: 'configuration file' })
    } finally {
      await settings.reset(s, name)
    }
    for (let i = 0; i < 50 && (await value())?.value !== before; i++) await wait(100)
    expect((await value())?.value).toBe(before)
  })

  it('refuses what cannot be set, before the server does', async () => {
    expect(await kindOf(settings.set(s, 'block_size', '4096'))).toBe('other')
    expect(await kindOf(settings.set(s, 'no_such_parameter', '1'))).toBe('not-found')
    expect(await kindOf(settings.previewSystem(s, 'a b', '1'))).toBe('not-found')
    expect(await kindOf(settings.setSession(s, 'shared_buffers', '1MB'))).toBe('other')
    const tx = await open()
    try {
      await collect(tx.execute(sql('BEGIN')))
      expect(await kindOf(settings.set(tx, 'log_min_duration_sample', '1'))).toBe('other')
    } finally {
      tx.destroy()
    }
  })

  it('sets a parameter for the session only', async () => {
    const own = await open(PLAIN)
    try {
      await settings.setSession(own, 'work_mem', '3MB')
      expect((await settings.list(own)).find((r) => r.name === 'work_mem')).toMatchObject({
        value: '3072',
        source: 'session',
      })
      expect((await settings.list(plain)).find((r) => r.name === 'work_mem')?.value).not.toBe('3072')
      await settings.setSession(own, 'work_mem', null)
      expect((await settings.list(own)).find((r) => r.name === 'work_mem')?.source).not.toBe('session')
      expect(await kindOf(settings.setSession(own, 'log_statement', 'all'))).toBe('permission')
    } finally {
      own.destroy()
    }
  })

  it('stores and lists values per database', async () => {
    expect(await settings.previewStored(s, { database: DB, name: 'statement_timeout', value: '5s' })).toEqual(
      [`ALTER DATABASE "${DB}" SET "statement_timeout" TO '5s'`],
    )
    await settings.applyStored(s, { database: DB, name: 'statement_timeout', value: '5s' })
    expect((await settings.stored(plain)).filter((x) => x.database === DB)).toEqual([
      { database: DB, role: null, account: null, name: 'statement_timeout', value: '5s' },
    ])
    await settings.applyStored(s, { database: DB, name: 'statement_timeout', value: null })
    expect((await settings.stored(s)).filter((x) => x.database === DB)).toEqual([])
    expect(await kindOf(settings.applyStored(plain, { database: DB, name: 'work_mem', value: '1MB' }))).toBe(
      'permission',
    )
  })
})

describe('status', () => {
  it('reads the statistics under the same names on every version', async () => {
    for (const session of [s, plain]) {
      const snap = await status.snapshot(session)
      expect(snap.startedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
      const keys = Object.keys(snap.values)
      for (const key of [
        'server.version',
        'server.max_connections',
        'server.connections',
        'database.datname',
        'database.xact_commit',
        'cluster.xact_commit',
        'bgwriter.buffers_clean',
        'checkpointer.num_timed',
        'checkpointer.num_requested',
        'checkpointer.buffers_written',
        'wal.wal_records',
        'archiver.archived_count',
      ]) {
        expect(keys, key).toContain(key)
      }
      expect(snap.values['database.datname']).toBe(DB)
      expect(snap.values['server.in_recovery']).toBe('f')
      expect(Number(snap.values['cluster.xact_commit'])).toBeGreaterThanOrEqual(
        Number(snap.values['database.xact_commit']),
      )
      // the checkpoint counters are under checkpointer.* only
      expect(keys).not.toContain('bgwriter.checkpoints_timed')
      expect(keys.some((k) => k.startsWith('io.relation.normal.'))).toBe(atLeast(v, major(16)))
      for (const value of Object.values(snap.values)) expect(typeof value).toBe('string')
    }
  })

  it('lists the databases with their sizes', async () => {
    const t = await status.databases(s)
    const mine = rowOf(t, 'database', DB)
    expect(Number(mine?.[col(t, 'size')])).toBeGreaterThan(1_000_000)
    expect(Number(mine?.[col(t, 'numbackends')])).toBeGreaterThanOrEqual(2)
    expect(rowOf(await status.databases(plain), 'database', DB)).toBeDefined()
  })

  it('lists the most expensive statements when pg_stat_statements is usable', async () => {
    const loaded = /(^|,)\s*pg_stat_statements\s*(,|$)/.test(
      (await settings.list(s)).find((r) => r.name === 'shared_preload_libraries')?.value ?? '',
    )
    // not in this database yet
    await admin(DB, 'DROP EXTENSION IF EXISTS pg_stat_statements')
    expect(await status.statements(s)).toBeNull()
    await admin(DB, 'CREATE SCHEMA stats; CREATE EXTENSION pg_stat_statements SCHEMA stats')
    const t = await status.statements(s, { orderBy: 'calls', limit: 5 })
    if (!loaded) {
      expect(t).toBeNull()
      return
    }
    expect(t?.rows.length).toBeGreaterThan(0)
    expect(t?.rows.length).toBeLessThanOrEqual(5)
    expect(t?.columns.map((c) => c.name)).toEqual(
      expect.arrayContaining(['queryid', 'calls', 'total_exec_time', 'query']),
    )
    const calls = (t as AdminTable).rows.map((r) => Number(r[col(t as AdminTable, 'calls')]))
    expect(calls).toEqual([...calls].sort((a, b) => b - a))
    expect(await kindOf(status.statements(s, { orderBy: 'query; DROP' as never }))).toBe('other')
    // a role that may not use the extension's schema has no statement statistics
    expect(await status.statements(plain)).toBeNull()
    // with it, it gets the rows; the text of other roles' statements is hidden by the extension
    await admin(DB, `GRANT USAGE ON SCHEMA stats TO "${PLAIN.user}"`)
    expect((await status.statements(plain))?.rows.length).toBeGreaterThan(0)
  })
})

describe('replication', () => {
  it('reads the state of a primary', async () => {
    const state = await replication.state(s)
    expect(state).toMatchObject({ inRecovery: false, receiveLsn: null, replayLsn: null, replayPaused: null })
    expect(state.currentLsn).toMatch(/^[0-9A-F]+\/[0-9A-F]+$/)
    expect(state.walLevel).toMatch(/^(minimal|replica|logical)$/)
    expect((await replication.state(plain)).currentLsn).toMatch(/\//)
  })

  it('lists senders, receiver, slots, publications and subscriptions', async () => {
    for (const session of [s, plain]) {
      expect((await replication.senders(session)).columns.map((c) => c.name)).toEqual(
        expect.arrayContaining([
          'pid',
          'application_name',
          'state',
          'sent_lsn',
          'replay_lsn',
          'replay_lag_bytes',
        ]),
      )
      expect((await replication.receiver(session)).rows).toEqual([])
      expect((await replication.slots(session)).columns.map((c) => c.name)).toEqual(
        expect.arrayContaining(['slot_name', 'slot_type', 'active', 'restart_lsn', 'retained_bytes']),
      )
      expect((await replication.subscriptions(session)).columns.map((c) => c.name)).toEqual(
        expect.arrayContaining(['name', 'owner', 'enabled', 'publications']),
      )
    }
    await admin(DB, 'CREATE PUBLICATION adm_pub FOR TABLE t')
    for (const session of [s, plain]) {
      const pubs = await replication.publications(session)
      const row = rowOf(pubs, 'pubname', 'adm_pub')
      expect(row?.[col(pubs, 'owner')]).toBe(SUPER.user)
      expect(row?.[col(pubs, 'tables')]).toBe('1')
      expect(row?.[col(pubs, 'pubinsert')]).toBe('t')
    }
  })

  it('lists a slot this file made, and how much WAL it holds back', async () => {
    const state = await replication.state(s)
    if (state.walLevel === 'minimal' || state.maxReplicationSlots === '0') return
    const slot = `bma_adm_${process.pid}`
    await admin(DB, `SELECT pg_create_physical_replication_slot('${slot}', true)`)
    try {
      const slots = await replication.slots(s)
      const row = rowOf(slots, 'slot_name', slot)
      expect(row?.[col(slots, 'slot_type')]).toBe('physical')
      expect(row?.[col(slots, 'active')]).toBe('f')
      expect(Number(row?.[col(slots, 'retained_bytes')])).toBeGreaterThanOrEqual(0)
    } finally {
      await admin(DB, `SELECT pg_drop_replication_slot('${slot}')`)
    }
  })
})
