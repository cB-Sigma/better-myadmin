import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDatabase, dropCreatedDatabases } from '../../../../tests/pg/support/database.ts'
import { type Json, type PgApp, admin, pgApp, until } from './support.ts'

/** The monitor's charts and the advisor of a PostgreSQL server over the engine-neutral API. */
let db: string
let t: PgApp
let plain: PgApp

beforeAll(async () => {
  db = await createDatabase('status')
  for (const statement of [
    'CREATE TABLE public.churn (id integer PRIMARY KEY, pad text) WITH (autovacuum_enabled = false)',
    "INSERT INTO public.churn SELECT g, repeat('x', 20) FROM generate_series(1, 30000) g",
    'DELETE FROM public.churn WHERE id > 1000',
  ]) {
    await admin(statement, undefined, db)
  }
  t = pgApp()
  expect((await t.loginAs('super')).status).toBe(200)
  plain = pgApp()
  expect((await plain.loginAs('plain')).status).toBe(200)
})
afterAll(async () => {
  await t?.close()
  await plain?.close()
  await dropCreatedDatabases()
})

describe('status charts', () => {
  it('names series the snapshot has', async () => {
    const r = await t.get(`/api/servers/1/databases/${db}/status/charts`)
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    const charts = r.json.charts as Json[]
    expect(charts.map((c) => c.id)).toEqual(
      expect.arrayContaining(['connections', 'transactions', 'cache-hit', 'locks', 'replication']),
    )
    const snap = await t.get('/api/servers/1/status')
    const keys = charts.flatMap((c) => (c.series as Json[]).map((s) => s.key as string))
    const values = snap.json.values as Record<string, string>
    for (const key of [
      'server.connections',
      'database.xact_commit',
      'database.blks_hit',
      'locks.granted',
      'replication.standbys',
    ]) {
      expect(values[key], key).toBeDefined()
    }
    expect(keys.filter((k) => values[k] === undefined).every((k) => k.startsWith('replication.'))).toBe(true)
  })
})

describe('the advisor', () => {
  it('finds the dead rows of a table nothing vacuums, with the most severe first', async () => {
    let findings: Json[] = []
    // the statistics of the deleting backend arrive once it has gone
    const found = await until(async () => {
      const r = await t.get(`/api/servers/1/databases/${db}/status/advisor`)
      expect(r.status, JSON.stringify(r.json)).toBe(200)
      findings = r.json.findings as Json[]
      return findings.some((f) => f.id === 'dead-rows')
    }, 10_000)
    expect(found).toBe(true)
    const dead = findings.find((f) => f.id === 'dead-rows') as Json
    expect(dead).toMatchObject({ severity: 'warning', settings: ['autovacuum_vacuum_scale_factor'] })
    expect(dead.value).toContain('public.churn')
    const rank = { critical: 0, warning: 1, info: 2 } as Record<string, number>
    const ranks = findings.map((f) => rank[f.severity as string] as number)
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b))
    // the test server runs without fsync: the rule says so, first
    const fsync = (await admin('SHOW fsync'))[0]?.[0]
    expect(findings.some((f) => f.id === 'fsync-off')).toBe(fsync === 'off')
    if (fsync === 'off') expect(findings[0]?.id).toBe('fsync-off')
  })

  it('is refused to a role that cannot read every statistic', async () => {
    const r = await plain.get(`/api/servers/1/databases/${db}/status/advisor`)
    expect(r.status).toBe(404)
    expect((r.json.error as Json).code).toBe('UNSUPPORTED')
  })
})
