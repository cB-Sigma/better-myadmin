import { describe, expect, it } from 'vitest'
import { type AdvisorFacts, type DatabaseFacts, RULES, evaluateMssql } from '../src/server/admin/advisor.ts'

const db = (name: string, more: Partial<DatabaseFacts> = {}): DatabaseFacts => ({
  name,
  system: false,
  online: true,
  recovery: 'FULL',
  autoClose: false,
  autoShrink: false,
  pageVerify: 'CHECKSUM',
  fullBackupAge: 3600,
  logBackupAge: 600,
  percentLogUsed: 10,
  ...more,
})

/** A healthy server: no rule holds. */
const healthy: AdvisorFacts = {
  values: {
    'server.connections': '10',
    'server.max_connections': '32767',
    'server.cpu_count': '4',
    'perf.memory_grants_pending': '0',
    'perf.page_life_expectancy': '5000',
    'perf.buffer_cache_hit_ratio': '99.9',
    'perf.deadlocks': '0',
    'perf.batch_requests': '100000',
    'perf.compilations': '1000',
  },
  settings: {
    'max server memory (MB)': '8192',
    'max degree of parallelism': '0',
    'cost threshold for parallelism': '50',
  },
  databases: [
    db('master', { system: true, recovery: 'SIMPLE', fullBackupAge: null, logBackupAge: null }),
    db('shop'),
  ],
  longestQuery: 3,
  longestBlock: null,
  oldestIdleTransaction: null,
  tempdbDataFiles: 4,
  suspectPages: 0,
}
const ids = (f: Partial<AdvisorFacts>) => evaluateMssql({ ...healthy, ...f }).map((x) => x.id)
const severity = (f: Partial<AdvisorFacts>, id: string) =>
  evaluateMssql({ ...healthy, ...f }).find((x) => x.id === id)?.severity
const values = (v: Record<string, string>) => ({ values: { ...healthy.values, ...v } })
const settings = (v: Record<string, string>) => ({ settings: { ...healthy.settings, ...v } })
const shop = (more: Partial<DatabaseFacts>) => ({
  databases: [healthy.databases[0] as DatabaseFacts, db('shop', more)],
})

describe('the SQL Server advisor', () => {
  it('finds nothing on a healthy server, and every rule has an id of its own and its texts', () => {
    expect(evaluateMssql(healthy)).toEqual([])
    expect(new Set(RULES.map((r) => r.id)).size).toBe(RULES.length)
    for (const r of RULES) {
      expect(r.id).toMatch(/^[a-z0-9-]+$/)
      expect(r.justification.length).toBeGreaterThan(20)
      expect(r.recommendation.length).toBeGreaterThan(10)
    }
  })

  it('holds each rule at its threshold, not below', () => {
    expect(ids({ suspectPages: 1 })).toEqual(['suspect-pages'])
    expect(ids({ suspectPages: null })).toEqual([])
    expect(ids(shop({ percentLogUsed: 75 }))).toEqual([])
    expect(severity(shop({ percentLogUsed: 76 }), 'log-nearly-full')).toBe('warning')
    expect(severity(shop({ percentLogUsed: 91 }), 'log-nearly-full')).toBe('critical')
    expect(evaluateMssql({ ...healthy, ...shop({ percentLogUsed: 91 }) })[0]?.value).toBe('shop: 91.0%')
    expect(ids(shop({ fullBackupAge: 7 * 86400 }))).toEqual([])
    expect(ids(shop({ fullBackupAge: 7 * 86400 + 1 }))).toEqual(['no-full-backup'])
    // never backed up: no full backup, and no log backups are asked for before the first one
    expect(ids(shop({ fullBackupAge: null, logBackupAge: null }))).toEqual(['no-full-backup'])
    // the history is not readable: nothing is said about backups
    expect(ids(shop({ fullBackupAge: undefined, logBackupAge: undefined }))).toEqual([])
    expect(ids(shop({ logBackupAge: 86401 }))).toEqual(['no-log-backup'])
    expect(ids(shop({ logBackupAge: null }))).toEqual(['no-log-backup'])
    expect(ids(shop({ logBackupAge: null, recovery: 'SIMPLE' }))).toEqual([])
    expect(ids(shop({ pageVerify: 'TORN_PAGE_DETECTION' }))).toEqual(['page-verify'])
    expect(ids(shop({ autoShrink: true }))).toEqual(['auto-shrink'])
    expect(ids(shop({ autoClose: true }))).toEqual(['auto-close'])
    // system and offline databases are not judged
    expect(ids(shop({ autoClose: true, online: false }))).toEqual([])
    expect(ids(values({ 'perf.memory_grants_pending': '1' }))).toEqual(['memory-grants-pending'])
    expect(ids(values({ 'perf.page_life_expectancy': '300' }))).toEqual([])
    expect(ids(values({ 'perf.page_life_expectancy': '299' }))).toEqual(['page-life-expectancy'])
    expect(severity(values({ 'perf.buffer_cache_hit_ratio': '94' }), 'cache-hit-ratio')).toBe('info')
    expect(severity(values({ 'perf.buffer_cache_hit_ratio': '89' }), 'cache-hit-ratio')).toBe('warning')
    expect(ids(settings({ 'max server memory (MB)': '2147483647' }))).toEqual(['max-server-memory'])
    expect(ids(values({ 'server.cpu_count': '8' }))).toEqual([])
    expect(ids(values({ 'server.cpu_count': '16' }))).toEqual(['maxdop'])
    expect(ids(settings({ 'cost threshold for parallelism': '5' }))).toEqual(['cost-threshold'])
    expect(ids(values({ 'server.max_connections': '100', 'server.connections': '79' }))).toEqual([])
    expect(
      severity(
        values({ 'server.max_connections': '100', 'server.connections': '80' }),
        'connections-near-limit',
      ),
    ).toBe('warning')
    expect(
      severity(
        values({ 'server.max_connections': '100', 'server.connections': '95' }),
        'connections-near-limit',
      ),
    ).toBe('critical')
    expect(ids({ longestBlock: 30 })).toEqual([])
    expect(severity({ longestBlock: 31 }, 'blocking')).toBe('warning')
    expect(severity({ longestBlock: 301 }, 'blocking')).toBe('critical')
    expect(ids({ oldestIdleTransaction: 300 })).toEqual([])
    expect(severity({ oldestIdleTransaction: 301 }, 'idle-transaction')).toBe('info')
    expect(severity({ oldestIdleTransaction: 3601 }, 'idle-transaction')).toBe('warning')
    expect(ids({ longestQuery: 600 })).toEqual([])
    expect(ids({ longestQuery: 601 })).toEqual(['long-running-query'])
    expect(ids(values({ 'perf.deadlocks': '1' }))).toEqual(['deadlocks'])
    // compilations count only after enough batches
    expect(ids(values({ 'perf.batch_requests': '9000', 'perf.compilations': '9000' }))).toEqual([])
    expect(ids(values({ 'perf.batch_requests': '20000', 'perf.compilations': '6000' }))).toEqual([
      'compilations',
    ])
    expect(ids({ tempdbDataFiles: 1 })).toEqual(['tempdb-files'])
    expect(ids({ tempdbDataFiles: 1, ...values({ 'server.cpu_count': '1' }) })).toEqual([])
  })

  it('lists the most severe first, with what was measured', () => {
    const found = evaluateMssql({
      ...healthy,
      ...settings({ 'cost threshold for parallelism': '5' }),
      ...values({ 'perf.deadlocks': '3' }),
      suspectPages: 2,
    })
    expect(found.map((f) => [f.id, f.severity])).toEqual([
      ['suspect-pages', 'critical'],
      ['deadlocks', 'warning'],
      ['cost-threshold', 'info'],
    ])
    expect(found[1]?.value).toBe('3')
    expect(found[2]?.settings).toEqual(['cost threshold for parallelism'])
  })
})

describe('the documentation of the advisor', () => {
  it('names every rule', async () => {
    const { readFileSync } = await import('node:fs')
    const doc = readFileSync(new URL('../../../docs/reference/sqlserver-advisor.md', import.meta.url), 'utf8')
    for (const r of RULES) expect(doc).toContain(`| \`${r.id}\` |`)
  })
})
