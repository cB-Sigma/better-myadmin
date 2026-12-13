import { describe, expect, it } from 'vitest'
import { type AdvisorFacts, RULES, evaluate } from '../src/server/admin/advisor.ts'

/** A healthy server: no rule holds. */
const healthy: AdvisorFacts = {
  values: {
    'server.connections': '10',
    'server.max_connections': '100',
    'database.blks_hit': '999900',
    'database.blks_read': '100',
    'database.xact_commit': '100000',
    'database.xact_rollback': '10',
    'database.deadlocks': '0',
    'database.temp_bytes': '0',
    'checkpointer.num_timed': '50',
    'checkpointer.num_requested': '2',
  },
  settings: { fsync: 'on', autovacuum: 'on' },
  oldestIdleInTransaction: null,
  longestQuery: 3,
  replayLag: null,
  inactiveSlots: { count: 0, retained: 0 },
  xidAge: 5_000_000,
  bloated: [],
  statStatements: true,
}
const ids = (f: Partial<AdvisorFacts>) => evaluate({ ...healthy, ...f }).map((x) => x.id)
const severity = (f: Partial<AdvisorFacts>, id: string) =>
  evaluate({ ...healthy, ...f }).find((x) => x.id === id)?.severity
const values = (v: Record<string, string>) => ({ values: { ...healthy.values, ...v } })

describe('the PostgreSQL advisor', () => {
  it('finds nothing on a healthy server, and every rule has an id of its own and its texts', () => {
    expect(evaluate(healthy)).toEqual([])
    expect(new Set(RULES.map((r) => r.id)).size).toBe(RULES.length)
    for (const r of RULES) {
      expect(r.id).toMatch(/^[a-z0-9-]+$/)
      expect(r.justification.length).toBeGreaterThan(20)
      expect(r.recommendation.length).toBeGreaterThan(10)
    }
  })

  it('holds each rule at its threshold, not below', () => {
    expect(ids({ settings: { fsync: 'off', autovacuum: 'on' } })).toEqual(['fsync-off'])
    expect(severity({ settings: { fsync: 'on', autovacuum: 'off' } }, 'autovacuum-off')).toBe('critical')
    expect(severity({ xidAge: 1_000_000_001 }, 'xid-wraparound')).toBe('warning')
    expect(severity({ xidAge: 1_600_000_000 }, 'xid-wraparound')).toBe('critical')
    expect(ids({ xidAge: 999_999_999 })).toEqual([])
    expect(severity({ inactiveSlots: { count: 1, retained: 1024 } }, 'inactive-replication-slots')).toBe(
      'warning',
    )
    expect(
      severity({ inactiveSlots: { count: 2, retained: 11 * 1024 ** 3 } }, 'inactive-replication-slots'),
    ).toBe('critical')
    expect(ids({ replayLag: 30 })).toEqual([])
    expect(severity({ replayLag: 31 }, 'replication-lag')).toBe('warning')
    expect(severity({ replayLag: 301 }, 'replication-lag')).toBe('critical')
    expect(ids(values({ 'server.connections': '79' }))).toEqual([])
    expect(severity(values({ 'server.connections': '80' }), 'connections-near-limit')).toBe('warning')
    expect(severity(values({ 'server.connections': '96' }), 'connections-near-limit')).toBe('critical')
    expect(ids({ oldestIdleInTransaction: 299 })).toEqual([])
    expect(severity({ oldestIdleInTransaction: 301 }, 'idle-in-transaction')).toBe('info')
    expect(severity({ oldestIdleInTransaction: 3601 }, 'idle-in-transaction')).toBe('warning')
    expect(ids({ longestQuery: 601 })).toEqual(['long-running-query'])
    // the hit ratio counts only once enough was read
    expect(ids(values({ 'database.blks_hit': '10', 'database.blks_read': '9000' }))).toEqual([])
    expect(
      severity(values({ 'database.blks_hit': '100000', 'database.blks_read': '20000' }), 'cache-hit-ratio'),
    ).toBe('warning')
    expect(
      severity(values({ 'database.blks_hit': '980000', 'database.blks_read': '20000' }), 'cache-hit-ratio'),
    ).toBe('info')
    expect(ids(values({ 'database.xact_commit': '100', 'database.xact_rollback': '50' }))).toEqual([])
    expect(ids(values({ 'database.xact_commit': '9000', 'database.xact_rollback': '1000' }))).toEqual([
      'rollback-ratio',
    ])
    expect(ids(values({ 'database.deadlocks': '1' }))).toEqual(['deadlocks'])
    expect(ids(values({ 'database.temp_bytes': String(2 * 1024 ** 3) }))).toEqual(['temp-files'])
    expect(ids(values({ 'checkpointer.num_timed': '3', 'checkpointer.num_requested': '30' }))).toEqual([
      'requested-checkpoints',
    ])
    expect(ids({ bloated: [{ table: 'public.t', dead: 20000, share: 0.5 }] })).toEqual(['dead-rows'])
    expect(ids({ statStatements: false })).toEqual(['statements-not-collected'])
  })

  it('lists the most severe first, with what was measured', () => {
    const found = evaluate({
      ...healthy,
      statStatements: false,
      settings: { fsync: 'off', autovacuum: 'on' },
      ...values({ 'database.deadlocks': '3' }),
    })
    expect(found.map((f) => [f.id, f.severity])).toEqual([
      ['fsync-off', 'critical'],
      ['deadlocks', 'warning'],
      ['statements-not-collected', 'info'],
    ])
    expect(found[1]?.value).toBe('3')
    expect(found[0]?.settings).toEqual(['fsync'])
  })
})

describe('the documentation of the advisor', () => {
  it('names every rule', async () => {
    const { readFileSync } = await import('node:fs')
    const doc = readFileSync(
      new URL('../../../docs/reference/postgresql-advisor.md', import.meta.url),
      'utf8',
    )
    for (const r of RULES) expect(doc).toContain(`| \`${r.id}\` |`)
  })
})
