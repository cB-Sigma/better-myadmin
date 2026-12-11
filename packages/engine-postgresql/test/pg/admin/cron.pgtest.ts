import type { Session } from '@bettermyadmin/engine-api/server'
import pgDriver from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PgJobChange } from '../../../src/server/admin/jobs.ts'
import { createPostgresqlEngine } from '../../../src/server/index.ts'
import { HOST, PORT, SUPER, admin, dbScope, dropDatabase, freshDatabase, named, request } from '../support.ts'

/**
 * pg_cron's jobs against a server that preloads it (docker/dev.compose.yml, profile pgcron:
 * BMA_PG_PORT=5421). The jobs live in the database of `cron.database_name`; every job of this file
 * is named after the run and removed at the end. Without pg_cron the file is skipped.
 */
async function cronDatabase(): Promise<string | null> {
  const client = new pgDriver.Client({
    host: HOST,
    port: PORT,
    user: SUPER.user,
    password: SUPER.password,
    database: 'postgres',
  })
  await client.connect()
  try {
    const r = await client.query<{ db: string | null; loaded: boolean }>(
      `SELECT pg_catalog.current_setting('cron.database_name', true) AS db,
              EXISTS (SELECT 1 FROM pg_catalog.pg_available_extensions WHERE name = 'pg_cron') AS loaded`,
    )
    const row = r.rows[0]
    return row?.loaded === true && row.db !== null && row.db !== '' ? row.db : null
  } catch {
    return null
  } finally {
    await client.end()
  }
}

const CRON = await cronDatabase()
const P = named('job')
const OTHER = named('nocron')
const engine = createPostgresqlEngine()
const jobs = engine.feature('jobs')
let s: Session
let elsewhere: Session

describe.skipIf(CRON === null)('pg_cron jobs', () => {
  beforeAll(async () => {
    await admin(CRON as string, 'CREATE EXTENSION IF NOT EXISTS pg_cron')
    await freshDatabase(OTHER)
    s = await engine.connector.openDedicated(request(dbScope(CRON as string)))
    elsewhere = await engine.connector.openDedicated(request(dbScope(OTHER)))
  })
  afterAll(async () => {
    s?.destroy()
    elsewhere?.destroy()
    await engine.connector.closeAll()
    await admin(
      CRON as string,
      `SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname LIKE '${P}%';
       DELETE FROM cron.job_run_details WHERE command LIKE '%${P}%'`,
    )
    await dropDatabase(OTHER)
  })

  it('is a capability of the database that holds pg_cron only', async () => {
    expect((await engine.capabilities(s)).has('jobs')).toBe(true)
    expect((await engine.capabilities(elsewhere)).has('jobs')).toBe(false)
    await expect(jobs?.list(elsewhere)).rejects.toMatchObject({ engineError: { kind: 'not-found' } })
  })

  it('schedules, lists, alters and unschedules a job, each previewed first', async () => {
    if (jobs === null) throw new Error('no jobs port')
    const change: PgJobChange = {
      kind: 'schedule',
      name: `${P}_a`,
      schedule: '0 3 * * *',
      command: `SELECT dblink_connect('host=x password=hunter2') -- ${P}`,
    }
    const [preview] = await jobs.previewChange(s, change)
    expect(preview?.text).toContain('cron.schedule(')
    expect(preview?.step?.classes).toEqual(['metadata'])
    await jobs.applyChange(s, change)
    const listed = (await jobs.list(s)).find((j) => j.name === `${P}_a`)
    expect(listed).toMatchObject({ schedule: '0 3 * * *', database: CRON, user: SUPER.user, active: true })
    // the stored command holds a password: the list never shows it
    expect(listed?.command).toContain('password=********')
    expect(listed?.command).not.toContain('hunter2')

    await jobs.applyChange(s, {
      kind: 'alter',
      id: listed?.id as string,
      schedule: '*/10 * * * *',
      active: false,
    })
    expect((await jobs.list(s)).find((j) => j.id === listed?.id)).toMatchObject({
      schedule: '*/10 * * * *',
      active: false,
    })
    // a schedule pg_cron cannot read is its error, not a statement that half ran
    await expect(
      jobs.applyChange(s, { kind: 'alter', id: listed?.id as string, schedule: 'now and then' }),
    ).rejects.toThrow()

    const [drop] = await jobs.previewChange(s, { kind: 'unschedule', id: listed?.id as string })
    expect(drop?.step?.classes).toEqual(['metadata'])
    await jobs.applyChange(s, { kind: 'unschedule', id: listed?.id as string })
    expect((await jobs.list(s)).some((j) => j.id === listed?.id)).toBe(false)
  })

  it('schedules a job that runs in another database', async () => {
    if (jobs === null) throw new Error('no jobs port')
    await jobs.applyChange(s, {
      kind: 'schedule',
      name: `${P}_b`,
      schedule: '@daily',
      command: 'SELECT 1',
      database: OTHER,
      active: false,
    })
    expect((await jobs.list(s)).find((j) => j.name === `${P}_b`)).toMatchObject({
      database: OTHER,
      active: false,
    })
  })

  it('pages the run history, newest first, passwords hidden', async () => {
    if (jobs === null) throw new Error('no jobs port')
    await admin(
      CRON as string,
      `INSERT INTO cron.job_run_details (jobid, runid, database, username, command, status, return_message, start_time, end_time)
       SELECT 900000001, nextval('cron.runid_seq'), 'db', 'u', 'SELECT 1 -- ${P}',
              CASE WHEN i % 2 = 0 THEN 'succeeded' ELSE 'failed' END,
              CASE WHEN i = 30 THEN 'could not connect: password=topsecret' ELSE 'SELECT 1' END,
              now() - make_interval(mins => 100 - i), now() - make_interval(mins => 100 - i)
         FROM generate_series(1, 30) i`,
    )
    const first = await jobs.runs(s, { job: '900000001', offset: 0, limit: 25 })
    expect(first.total).toBe(30)
    expect(first.runs).toHaveLength(25)
    expect(first.runs[0]?.message).toBe('could not connect: password=********')
    expect(first.runs[0]?.status).toBe('succeeded')
    const second = await jobs.runs(s, { job: '900000001', offset: 25, limit: 25 })
    expect(second.runs).toHaveLength(5)
    expect((await jobs.runs(s, { job: '900000001', offset: 40, limit: 25 })).total).toBe(30)
  })
})
