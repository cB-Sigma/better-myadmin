import type { Credentials } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  AGENT_NOT_RUNNING,
  type MssqlJobsPort,
  createMssqlEngine,
  describeSchedule,
  readSchedule,
  scheduleParams,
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

/**
 * SQL Server Agent jobs through the jobs port. The Agent's state is the server's: with it off
 * (the default of the image) jobs are made, changed and deleted, and starting one says the Agent
 * is not running; with it on (MSSQL_AGENT_ENABLED=true) a started job runs and its history shows.
 */
const DB = `bmas_jobs_${process.pid}`
const h = harness(DB)
const port = h.engine.feature('jobs') as MssqlJobsPort
const JOB = named('job')
const OWN = named('own_job')
const AGENTLESS = named('agentless')
const USER = named('agent_user')
const USER_CREDS: Credentials = { user: USER, password: 'Agent-User-2026!x' }
const NOBODY = named('no_agent')
let agentOn = false

const as = (creds: Credentials) => {
  const engine = createMssqlEngine()
  return {
    engine,
    using: async <T>(fn: (s: never) => Promise<T>): Promise<T> => {
      const s = await engine.connector.open({
        loginKey: `${creds.user}-jobs`,
        server: SERVER,
        creds,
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
}
const user = as(USER_CREDS)
const nobody = as({ user: NOBODY, password: 'No-Agent-2026!x' })
const apply = (c: Record<string, unknown>) => h.using((s) => port.applyChange(s, c as never))
const idOf = async (name: string) =>
  (await h.using((s) => port.list(s))).find((j) => j.name === name)?.id ?? ''

beforeAll(async () => {
  await freshDatabase(DB)
  await admin(DB, 'CREATE TABLE dbo.ticks (at datetime2 NOT NULL DEFAULT SYSDATETIME())')
  agentOn =
    String(
      (
        await adminRows('master', "SELECT value_in_use FROM sys.configurations WHERE name = N'Agent XPs'")
      )[0]?.[0],
    ) === '1'
  for (const login of [USER, NOBODY]) {
    await admin('master', `IF SUSER_ID(N'${login}') IS NOT NULL DROP LOGIN [${login}]`)
  }
  await admin(
    'master',
    `CREATE LOGIN [${USER}] WITH PASSWORD = N'${USER_CREDS.password}', CHECK_POLICY = OFF`,
    `CREATE LOGIN [${NOBODY}] WITH PASSWORD = N'No-Agent-2026!x', CHECK_POLICY = OFF`,
  )
  await admin(
    DB,
    `CREATE USER [${USER}] FOR LOGIN [${USER}]`,
    `CREATE USER [${NOBODY}] FOR LOGIN [${NOBODY}]`,
  )
  await admin(
    'msdb',
    `CREATE USER [${USER}] FOR LOGIN [${USER}]`,
    `ALTER ROLE SQLAgentUserRole ADD MEMBER [${USER}]`,
  )
})

afterAll(async () => {
  for (const name of [JOB, OWN, AGENTLESS])
    await admin(
      'msdb',
      `IF EXISTS (SELECT 1 FROM msdb.dbo.sysjobs WHERE name = N'${name}') EXEC msdb.dbo.sp_delete_job @job_name = N'${name}'`,
    )
  await h.close()
  await user.close()
  await nobody.close()
  await dropDatabase(DB)
  await admin('msdb', `IF USER_ID(N'${USER}') IS NOT NULL DROP USER [${USER}]`)
  for (const login of [USER, NOBODY])
    await admin('master', `IF SUSER_ID(N'${login}') IS NOT NULL DROP LOGIN [${login}]`)
})

describe('schedules', () => {
  it('reads a neutral schedule and writes the Agent parameters for it', () => {
    const weekly = readSchedule({ every: 'week', weekdays: ['mon', 'wed'], at: '06:30', interval: 2 })
    expect(scheduleParams(weekly)).toEqual([
      '@freq_type = 8',
      '@freq_interval = 10',
      '@freq_recurrence_factor = 2',
      '@freq_subday_type = 1',
      '@active_start_time = 63000',
    ])
    expect(describeSchedule(weekly)).toBe('Every 2 weeks on Monday, Wednesday at 06:30')
    const often = readSchedule({
      every: 'day',
      at: '08:00',
      repeat: { unit: 'minute', every: 15, until: '18:00' },
    })
    expect(scheduleParams(often)).toContain('@active_end_time = 180000')
    expect(() => readSchedule({ every: 'week' })).toThrow(/weekdays/)
    expect(() => readSchedule({ every: 'day', at: '25:00' })).toThrow(/time of day/)
    expect(() => readSchedule({ every: 'day', drop: 1 })).toThrow(/Unknown member/)
  })
})

describe('jobs', () => {
  it('is offered to sysadmin and the SQLAgent roles, not to a login without them', async () => {
    expect((await h.using((s) => h.engine.capabilities(s))).has('jobs')).toBe(true)
    expect((await user.using((s) => user.engine.capabilities(s))).has('jobs')).toBe(true)
    expect((await nobody.using((s) => nobody.engine.capabilities(s))).has('jobs')).toBe(false)
  })

  it('makes a job of steps with a schedule, and shows it back as it was made', async () => {
    const change = {
      kind: 'create-job',
      name: JOB,
      description: 'Ticks',
      steps: [
        { name: 'tick', database: DB, command: "INSERT INTO dbo.ticks DEFAULT VALUES; PRINT N'it''s done'" },
        { name: 'again', database: DB, command: 'INSERT INTO dbo.ticks DEFAULT VALUES' },
      ],
      schedules: [{ name: 'nightly', spec: { every: 'day', at: '02:00' } }],
    }
    const preview = (await h.using((s) => port.previewChange(s, change as never))).map((q) => q.text)
    expect(preview[0]).toBe(
      `EXEC msdb.dbo.sp_add_job @job_name = N'${JOB}', @enabled = 1, @description = N'Ticks'`,
    )
    expect(preview[1]).toContain("N'INSERT INTO dbo.ticks DEFAULT VALUES; PRINT N''it''''s done'''")
    expect(preview[1]).toContain('@on_success_action = 3')
    expect(preview[2]).toContain('@on_success_action = 1')
    expect(preview.at(-1)).toBe(
      `EXEC msdb.dbo.sp_add_jobserver @job_name = N'${JOB}', @server_name = N'(local)'`,
    )
    await apply(change)
    const id = await idOf(JOB)
    const d = await h.using((s) => port.detail(s, id))
    expect(d.job).toMatchObject({
      name: JOB,
      active: true,
      user: 'sa',
      database: DB,
      schedule: 'Every day at 02:00:00',
    })
    expect(d.description).toBe('Ticks')
    // the list, read without the Agent, says of the job what its detail says
    expect((await h.using((s) => port.list(s))).find((j) => j.id === id)).toEqual(d.job)
    expect(d.steps.map((x) => [x.id, x.name, x.onSuccess])).toEqual([
      [1, 'tick', 'goto next step'],
      [2, 'again', 'quit with success'],
    ])
    expect(d.schedules[0]).toMatchObject({
      name: 'nightly',
      enabled: true,
      spec: { every: 'day', interval: 1, at: '02:00:00' },
    })
  })

  it('changes the job, its steps and its schedules', async () => {
    const id = await idOf(JOB)
    await apply({ kind: 'alter-job', id, active: false, description: 'Ticks twice' })
    await apply({ kind: 'add-step', id, step: { name: 'third', database: DB, command: 'SELECT 3' } })
    await apply({
      kind: 'alter-step',
      id,
      stepId: 1,
      step: { command: 'INSERT INTO dbo.ticks DEFAULT VALUES' },
    })
    await apply({
      kind: 'add-schedule',
      id,
      name: 'mondays',
      spec: { every: 'week', weekdays: ['mon'], at: '07:00' },
    })
    let d = await h.using((s) => port.detail(s, id))
    expect(d.job.active).toBe(false)
    expect(d.steps.map((x) => [x.name, x.onSuccess])).toEqual([
      ['tick', 'goto next step'],
      ['again', 'goto next step'],
      ['third', 'quit with success'],
    ])
    const mondays = d.schedules.find((x) => x.name === 'mondays')
    expect(mondays?.spec).toMatchObject({ every: 'week', weekdays: ['mon'] })
    await apply({ kind: 'alter-schedule', id, scheduleId: Number(mondays?.id), active: false })
    await apply({ kind: 'delete-step', id, stepId: 3 })
    await apply({ kind: 'delete-schedule', id, scheduleId: Number(mondays?.id) })
    d = await h.using((s) => port.detail(s, id))
    expect(d.steps.map((x) => [x.name, x.onSuccess])).toEqual([
      ['tick', 'goto next step'],
      ['again', 'quit with success'],
    ])
    expect(d.schedules.map((x) => x.name)).toEqual(['nightly'])
    await apply({ kind: 'alter-job', id, active: true })
  })

  it('refuses what is not a change of a job', async () => {
    await expect(apply({ kind: 'create-job', name: 'x', steps: [] })).rejects.toThrow(/needs a step/)
    await expect(apply({ kind: 'alter-job', id: 'not-an-id', active: true })).rejects.toThrow(/id of a job/)
    await expect(
      apply({
        kind: 'create-job',
        name: 'x',
        steps: [{ name: 's', command: 'x', subsystem: 'ActiveScripting' }],
      }),
    ).rejects.toThrow(/TSQL/)
    // a new job whose later statement fails is not left half made
    await expect(
      apply({
        kind: 'create-job',
        name: AGENTLESS,
        steps: [{ name: 's', command: 'SELECT 1', database: 'no_such_db_zz' }],
      }),
    ).rejects.toMatchObject({ kind: expect.any(String) })
    expect(await idOf(AGENTLESS)).toBe('')
  })

  it('a login of SQLAgentUserRole makes its own jobs and does not see or start the others', async () => {
    await user.using((s) =>
      port.applyChange(s, {
        kind: 'create-job',
        name: OWN,
        steps: [{ name: 's', command: 'SELECT 1' }],
      } as never),
    )
    const mine = await user.using((s) => port.list(s))
    expect(mine.map((j) => j.name)).toEqual([OWN])
    expect(mine[0]?.user).toBe(USER)
    const other = await idOf(JOB)
    await expect(
      user.using((s) => port.applyChange(s, { kind: 'delete-job', id: other } as never)),
    ).rejects.toMatchObject({
      kind: expect.stringMatching(/permission|not-found/),
    })
  })

  it('says when the Agent is not running, and why a job cannot start', async (ctx) => {
    if (agentOn) ctx.skip()
    expect(await h.using((s) => port.notice(s))).toBe(AGENT_NOT_RUNNING)
    await expect(apply({ kind: 'start-job', id: await idOf(JOB) })).rejects.toThrow(AGENT_NOT_RUNNING)
  })

  it('runs a job now, and its history shows the run and its steps', async (ctx) => {
    if (!agentOn) ctx.skip()
    expect(await h.using((s) => port.notice(s))).toBeNull()
    const id = await idOf(JOB)
    await apply({ kind: 'start-job', id })
    let runs = { runs: [] as { status: string; message: string | null }[], total: 0 }
    for (let i = 0; i < 120; i++) {
      runs = await h.using((s) => port.runs(s, { job: id, offset: 0, limit: 10 }))
      if (runs.runs.some((r) => r.status === 'succeeded' && r.message?.startsWith('The job') === true)) break
      await new Promise((r) => setTimeout(r, 500))
    }
    expect(runs.total).toBeGreaterThanOrEqual(3)
    expect(runs.runs.map((r) => r.status)).toContain('succeeded')
    expect(runs.runs.some((r) => r.message?.startsWith('1. tick:') === true)).toBe(true)
    expect((await adminRows(DB, 'SELECT COUNT(*) FROM dbo.ticks'))[0]?.[0]).toBe('2')
    const d = await h.using((s) => port.detail(s, id))
    expect(d.lastRun?.status).toBe('succeeded')
  })

  it('deletes a job', async () => {
    const id = await idOf(JOB)
    await apply({ kind: 'delete-job', id })
    expect(await idOf(JOB)).toBe('')
    await expect(h.using((s) => port.detail(s, id))).rejects.toMatchObject({
      kind: expect.stringMatching(/not-found|other|invalid-value/),
    })
  })
})
