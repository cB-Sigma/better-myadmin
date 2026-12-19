/**
 * SQL Server Agent jobs through the `jobs` port, `steps` model (revision 6): the jobs, steps,
 * schedules and history the msdb procedures show this login (`sp_help_job`, `sp_help_jobhistory`),
 * and the procedures that change them (`sp_add_job`, `sp_add_jobstep`, `sp_add_jobschedule`,
 * `sp_start_job`, ...). msdb decides who may do what: sysadmin every job; SQLAgentUserRole its own
 * jobs; SQLAgentReaderRole also reads the others'; SQLAgentOperatorRole also starts them. A
 * refusal is the server's, as a permission error.
 *
 * Jobs are kept in msdb whether the Agent runs or not; only running a job and its schedules need
 * it. `notice` says so when the Agent is off (SQL Server Express has none; on Linux it is enabled
 * with `mssql-conf set sqlagent.enabled true`, in a container with `MSSQL_AGENT_ENABLED=true`).
 */
import type { NativeQuery } from '@bettermyadmin/engine-api'
import type {
  JobDetail,
  JobRun,
  JobScheduleInfo,
  JobScheduleSpec,
  JobStep,
  JobsPort,
  ScheduledJob,
  Session,
} from '@bettermyadmin/engine-api/server'
import { quoteConstant } from '@bettermyadmin/mssql-sql'
import { MSSQL_TSQL } from '../../descriptor/index.ts'
import { MssqlEngineError } from '../errors.ts'
import { ms } from '../session.ts'
import { type TextRecord, mssqlRecords, mssqlRunAll, rethrowMssql } from './run.ts'

export const MSSQL_JOB_CHANGE_KINDS = [
  'create-job',
  'alter-job',
  'delete-job',
  'start-job',
  'add-step',
  'alter-step',
  'delete-step',
  'add-schedule',
  'alter-schedule',
  'delete-schedule',
] as const
type Kind = (typeof MSSQL_JOB_CHANGE_KINDS)[number]

export const AGENT_NOT_RUNNING =
  'SQL Server Agent is not running: jobs are kept, but none runs on its schedule and none can be started. Start the Agent (on Linux: mssql-conf set sqlagent.enabled true and restart; in a container: MSSQL_AGENT_ENABLED=true).'
const AGENT_NONE = 'This edition of SQL Server (Express) has no SQL Server Agent: jobs cannot run here.'

const LABEL = 'jobs'
const bad = (message: string): never => {
  throw new MssqlEngineError('invalid-value', message)
}

// ── reading a change ───────────────────────────────────────────────────────────────────────────

const UUID = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
const SUBSYSTEMS = ['TSQL', 'CmdExec', 'PowerShell'] as const

function text(v: unknown, what: string, max = 128): string {
  if (typeof v !== 'string' || v.trim() === '') return bad(`${what} is needed`)
  if (v.length > max) return bad(`${what} is too long`)
  if (v.includes('\0')) return bad(`${what} may not hold a NUL character`)
  return v
}
const optText = (v: unknown, what: string, max = 128) => (v === undefined ? undefined : text(v, what, max))
function optBool(v: unknown, what: string): boolean | undefined {
  if (v === undefined) return undefined
  return typeof v === 'boolean' ? v : bad(`${what} must be true or false`)
}
function int(v: unknown, what: string, min: number, max: number): number {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max)
    return bad(`${what} must be a whole number from ${min} to ${max}`)
  return n
}
const jobId = (v: unknown) =>
  typeof v === 'string' && UUID.test(v) ? v.toUpperCase() : bad('id must be the id of a job')
function only(c: Record<string, unknown>, members: readonly string[]): void {
  const extra = Object.keys(c).find((k) => !members.includes(k))
  if (extra !== undefined) bad(`Unknown member of the change: ${extra}`)
}

interface StepSpec {
  name: string
  subsystem: string
  database?: string
  command: string
  retries?: number
}
function readStep(v: unknown, partial = false): Partial<StepSpec> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return bad('A step is needed')
  const c = v as Record<string, unknown>
  only(c, ['name', 'subsystem', 'database', 'command', 'retries'])
  const subsystem = c.subsystem === undefined ? (partial ? undefined : 'TSQL') : String(c.subsystem)
  if (subsystem !== undefined && !(SUBSYSTEMS as readonly string[]).includes(subsystem))
    bad(`A step runs one of ${SUBSYSTEMS.join(', ')}`)
  const out: Partial<StepSpec> = {
    ...(partial && c.name === undefined ? {} : { name: text(c.name, 'The step name') }),
    ...(subsystem !== undefined ? { subsystem } : {}),
    ...(c.database !== undefined && c.database !== '' ? { database: text(c.database, 'The database') } : {}),
    ...(partial && c.command === undefined ? {} : { command: text(c.command, 'The command', 1_000_000) }),
    ...(c.retries !== undefined ? { retries: int(c.retries, 'Retries', 0, 9999) } : {}),
  }
  return out
}

const TIME = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const timeInt = (v: string, what: string): number => {
  const m = TIME.exec(v) ?? bad(`${what} is a time of day, HH:MM or HH:MM:SS`)
  return Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3] ?? 0)
}
const checkedTime = (v: unknown, what: string): string => {
  timeInt(String(v), what)
  return String(v)
}
const dateInt = (v: string): number => {
  const m = DATE.exec(v) ?? bad('A date is YYYY-MM-DD')
  return Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3])
}

export function readSchedule(v: unknown): JobScheduleSpec {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return bad('A schedule is needed')
  const c = v as Record<string, unknown>
  only(c, ['every', 'interval', 'weekdays', 'day', 'at', 'date', 'repeat'])
  const every = c.every as JobScheduleSpec['every']
  if (!['once', 'day', 'week', 'month', 'start', 'idle'].includes(every as string))
    bad('every is once, day, week, month, start or idle')
  const out: { -readonly [K in keyof JobScheduleSpec]: JobScheduleSpec[K] } = { every }
  if (c.interval !== undefined) out.interval = int(c.interval, 'The interval', 1, 100)
  if (c.weekdays !== undefined) {
    if (!Array.isArray(c.weekdays) || c.weekdays.some((d) => !(WEEKDAYS as readonly unknown[]).includes(d)))
      bad(`weekdays are of ${WEEKDAYS.join(', ')}`)
    out.weekdays = c.weekdays as NonNullable<JobScheduleSpec['weekdays']>
  }
  if (c.day !== undefined) out.day = int(c.day, 'The day of the month', 1, 31)
  if (c.at !== undefined) {
    timeInt(String(c.at), 'The time')
    out.at = String(c.at)
  }
  if (c.date !== undefined) {
    dateInt(String(c.date))
    out.date = String(c.date)
  }
  if (c.repeat !== undefined) {
    const r = c.repeat as Record<string, unknown>
    if (r === null || typeof r !== 'object') bad('repeat is { unit, every, until? }')
    only(r, ['unit', 'every', 'until'])
    if (!['second', 'minute', 'hour'].includes(r.unit as string)) bad('repeat.unit is second, minute or hour')
    const max = r.unit === 'hour' ? 24 : r.unit === 'minute' ? 1440 : 86400
    out.repeat = {
      unit: r.unit as 'second' | 'minute' | 'hour',
      every: int(r.every, 'repeat.every', r.unit === 'second' ? 10 : 1, max),
      ...(r.until !== undefined ? { until: checkedTime(r.until, 'repeat.until') } : {}),
    }
  }
  if (every === 'once' && out.date === undefined) bad('A schedule that runs once needs its date')
  if (every === 'week' && (out.weekdays === undefined || out.weekdays.length === 0))
    bad('A weekly schedule needs its weekdays')
  if (every === 'month' && out.day === undefined) bad('A monthly schedule needs its day of the month')
  return out
}

/** The parameters of `sp_add_jobschedule` for a neutral schedule. */
export function scheduleParams(s: JobScheduleSpec): string[] {
  const freq = { once: 1, day: 4, week: 8, month: 16, start: 64, idle: 128 }[s.every]
  const out = [`@freq_type = ${freq}`]
  if (s.every === 'day') out.push(`@freq_interval = ${s.interval ?? 1}`)
  if (s.every === 'week') {
    const mask = (s.weekdays ?? []).reduce((m, d) => m | (1 << WEEKDAYS.indexOf(d)), 0)
    out.push(`@freq_interval = ${mask}`, `@freq_recurrence_factor = ${s.interval ?? 1}`)
  }
  if (s.every === 'month')
    out.push(`@freq_interval = ${s.day ?? 1}`, `@freq_recurrence_factor = ${s.interval ?? 1}`)
  if (s.every === 'day' || s.every === 'week' || s.every === 'month' || s.every === 'once') {
    if (s.repeat !== undefined) {
      const sub = { second: 2, minute: 4, hour: 8 }[s.repeat.unit]
      out.push(`@freq_subday_type = ${sub}`, `@freq_subday_interval = ${s.repeat.every}`)
      if (s.repeat.until !== undefined)
        out.push(`@active_end_time = ${timeInt(s.repeat.until, 'repeat.until')}`)
    } else out.push('@freq_subday_type = 1')
    out.push(`@active_start_time = ${s.at === undefined ? 0 : timeInt(s.at, 'The time')}`)
  }
  if (s.date !== undefined) out.push(`@active_start_date = ${dateInt(s.date)}`)
  return out
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0')
const timeText = (v: number) =>
  `${pad(Math.floor(v / 10000))}:${pad(Math.floor(v / 100) % 100)}:${pad(v % 100)}`
const dateText = (v: number) =>
  v <= 0 ? null : `${pad(Math.floor(v / 10000), 4)}-${pad(Math.floor(v / 100) % 100)}-${pad(v % 100)}`

/** A schedule of `sp_help_jobschedule` in neutral form; null when the neutral form cannot hold it. */
export function scheduleSpecOf(r: TextRecord): JobScheduleSpec | null {
  const n = (k: string) => Number(r[k] ?? 0)
  const type = n('freq_type')
  const every = ({ 1: 'once', 4: 'day', 8: 'week', 16: 'month', 64: 'start', 128: 'idle' } as const)[
    type as 1 | 4 | 8 | 16 | 64 | 128
  ]
  if (every === undefined) return null // 32: monthly relative ("the first Monday")
  const spec: { -readonly [K in keyof JobScheduleSpec]: JobScheduleSpec[K] } = { every }
  if (every === 'start' || every === 'idle') return spec
  if (every === 'day') spec.interval = n('freq_interval') || 1
  if (every === 'week') {
    spec.interval = n('freq_recurrence_factor') || 1
    spec.weekdays = WEEKDAYS.filter((_, i) => (n('freq_interval') & (1 << i)) !== 0)
  }
  if (every === 'month') {
    spec.interval = n('freq_recurrence_factor') || 1
    spec.day = n('freq_interval')
  }
  spec.at = timeText(n('active_start_time'))
  const date = dateText(n('active_start_date'))
  if (date !== null) spec.date = date
  const sub = n('freq_subday_type')
  if (sub === 2 || sub === 4 || sub === 8) {
    const end = n('active_end_time')
    spec.repeat = {
      unit: sub === 2 ? 'second' : sub === 4 ? 'minute' : 'hour',
      every: n('freq_subday_interval'),
      ...(end !== 235959 ? { until: timeText(end) } : {}),
    }
  }
  return spec
}

const DAY_NAMES: Record<string, string> = {
  sun: 'Sunday',
  mon: 'Monday',
  tue: 'Tuesday',
  wed: 'Wednesday',
  thu: 'Thursday',
  fri: 'Friday',
  sat: 'Saturday',
}
/** The schedule in a sentence, as the job list shows it. */
export function describeSchedule(s: JobScheduleSpec | null): string {
  if (s === null) return 'Monthly, on a relative day'
  if (s.every === 'start') return 'When SQL Server Agent starts'
  if (s.every === 'idle') return 'When the CPUs are idle'
  const n = s.interval ?? 1
  const base =
    s.every === 'once'
      ? `Once on ${s.date ?? ''}`
      : s.every === 'day'
        ? n === 1
          ? 'Every day'
          : `Every ${n} days`
        : s.every === 'week'
          ? `${n === 1 ? 'Every week' : `Every ${n} weeks`} on ${(s.weekdays ?? []).map((d) => DAY_NAMES[d]).join(', ')}`
          : `${n === 1 ? 'Every month' : `Every ${n} months`} on day ${s.day ?? 1}`
  const when =
    s.repeat === undefined
      ? ` at ${s.at ?? '00:00:00'}`
      : `, every ${s.repeat.every} ${s.repeat.unit}${s.repeat.every === 1 ? '' : 's'} from ${s.at ?? '00:00:00'}${
          s.repeat.until !== undefined ? ` to ${s.repeat.until}` : ''
        }`
  return base + when
}

type Change =
  | {
      kind: 'create-job'
      name: string
      description?: string
      active?: boolean
      steps: StepSpec[]
      schedules: { name: string; spec: JobScheduleSpec }[]
    }
  | { kind: 'alter-job'; id: string; name?: string; description?: string; active?: boolean }
  | { kind: 'delete-job'; id: string }
  | { kind: 'start-job'; id: string; step?: string }
  | { kind: 'add-step'; id: string; step: StepSpec }
  | { kind: 'alter-step'; id: string; stepId: number; step: Partial<StepSpec> }
  | { kind: 'delete-step'; id: string; stepId: number }
  | { kind: 'add-schedule'; id: string; name: string; spec: JobScheduleSpec }
  | { kind: 'alter-schedule'; id: string; scheduleId: number; active: boolean }
  | { kind: 'delete-schedule'; id: string; scheduleId: number }

function readJobChange(given: unknown): Change {
  if (given === null || typeof given !== 'object' || Array.isArray(given)) return bad('A change is needed')
  const c = given as Record<string, unknown>
  const kind = c.kind as Kind
  if (!(MSSQL_JOB_CHANGE_KINDS as readonly string[]).includes(kind))
    return bad(`Unknown change: ${String(c.kind)}`)
  const schedule = (v: unknown) => {
    const r = (v ?? {}) as Record<string, unknown>
    return { name: text(r.name, 'The schedule name'), spec: readSchedule(r.spec) }
  }
  switch (kind) {
    case 'create-job': {
      only(c, ['kind', 'name', 'description', 'active', 'steps', 'schedules'])
      if (!Array.isArray(c.steps) || c.steps.length === 0) bad('A job needs a step')
      if (c.schedules !== undefined && !Array.isArray(c.schedules)) bad('schedules is a list')
      const description = optText(c.description, 'The description', 512)
      const active = optBool(c.active, 'active')
      return {
        kind,
        name: text(c.name, 'The job name'),
        ...(description !== undefined ? { description } : {}),
        ...(active !== undefined ? { active } : {}),
        steps: (c.steps as unknown[]).map((s) => readStep(s) as StepSpec),
        schedules: ((c.schedules as unknown[] | undefined) ?? []).map(schedule),
      }
    }
    case 'alter-job': {
      only(c, ['kind', 'id', 'name', 'description', 'active'])
      const name = optText(c.name, 'The job name')
      const description = optText(c.description, 'The description', 512)
      const active = optBool(c.active, 'active')
      if (name === undefined && description === undefined && active === undefined) bad('Nothing to change')
      return {
        kind,
        id: jobId(c.id),
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(active !== undefined ? { active } : {}),
      }
    }
    case 'delete-job':
      only(c, ['kind', 'id'])
      return { kind, id: jobId(c.id) }
    case 'start-job': {
      only(c, ['kind', 'id', 'step'])
      const step = optText(c.step, 'The step name')
      return { kind, id: jobId(c.id), ...(step !== undefined ? { step } : {}) }
    }
    case 'add-step':
      only(c, ['kind', 'id', 'step'])
      return { kind, id: jobId(c.id), step: readStep(c.step) as StepSpec }
    case 'alter-step': {
      only(c, ['kind', 'id', 'stepId', 'step'])
      const step = readStep(c.step, true)
      if (Object.keys(step).length === 0) bad('Nothing to change')
      return { kind, id: jobId(c.id), stepId: int(c.stepId, 'stepId', 1, 1000), step }
    }
    case 'delete-step':
      only(c, ['kind', 'id', 'stepId'])
      return { kind, id: jobId(c.id), stepId: int(c.stepId, 'stepId', 1, 1000) }
    case 'add-schedule': {
      only(c, ['kind', 'id', 'name', 'spec'])
      return { kind, id: jobId(c.id), ...schedule(c) }
    }
    case 'alter-schedule':
      only(c, ['kind', 'id', 'scheduleId', 'active'])
      return {
        kind,
        id: jobId(c.id),
        scheduleId: int(c.scheduleId, 'scheduleId', 1, 2_147_483_647),
        active: optBool(c.active, 'active') ?? bad('active is needed'),
      }
    case 'delete-schedule':
      only(c, ['kind', 'id', 'scheduleId'])
      return { kind, id: jobId(c.id), scheduleId: int(c.scheduleId, 'scheduleId', 1, 2_147_483_647) }
  }
}

// ── statements ─────────────────────────────────────────────────────────────────────────────────

const q = quoteConstant
const exec = (proc: string, args: readonly string[]) => `EXEC msdb.dbo.${proc} ${args.join(', ')}`
const byId = (id: string) => `@job_id = ${q(id)}`

function stepArgs(step: Partial<StepSpec>): string[] {
  return [
    ...(step.name !== undefined ? [`@step_name = ${q(step.name)}`] : []),
    ...(step.subsystem !== undefined ? [`@subsystem = ${q(step.subsystem)}`] : []),
    ...(step.database !== undefined ? [`@database_name = ${q(step.database)}`] : []),
    ...(step.command !== undefined ? [`@command = ${q(step.command)}`] : []),
    ...(step.retries !== undefined ? [`@retry_attempts = ${step.retries}`] : []),
  ]
}
/** 1 quit reporting success, 3 go to the next step. */
const flow = (last: boolean) => [`@on_success_action = ${last ? 1 : 3}`, '@on_fail_action = 2']

/** The statements of a change. `steps` is the number of steps the job has now (add-step). */
function jobSql(c: Change, steps = 0): string[] {
  switch (c.kind) {
    case 'create-job': {
      const name = `@job_name = ${q(c.name)}`
      return [
        exec('sp_add_job', [
          name,
          `@enabled = ${c.active === false ? 0 : 1}`,
          ...(c.description !== undefined ? [`@description = ${q(c.description)}`] : []),
        ]),
        ...c.steps.map((s, i) =>
          exec('sp_add_jobstep', [name, ...stepArgs(s), ...flow(i === c.steps.length - 1)]),
        ),
        ...c.schedules.map((s) =>
          exec('sp_add_jobschedule', [name, `@name = ${q(s.name)}`, ...scheduleParams(s.spec)]),
        ),
        // the job runs on this server
        exec('sp_add_jobserver', [name, "@server_name = N'(local)'"]),
      ]
    }
    case 'alter-job':
      return [
        exec('sp_update_job', [
          byId(c.id),
          ...(c.name !== undefined ? [`@new_name = ${q(c.name)}`] : []),
          ...(c.description !== undefined ? [`@description = ${q(c.description)}`] : []),
          ...(c.active !== undefined ? [`@enabled = ${c.active ? 1 : 0}`] : []),
        ]),
      ]
    case 'delete-job':
      return [exec('sp_delete_job', [byId(c.id)])]
    case 'start-job':
      return [
        exec('sp_start_job', [byId(c.id), ...(c.step !== undefined ? [`@step_name = ${q(c.step)}`] : [])]),
      ]
    case 'add-step':
      return [
        // the step that was last goes on to the new one
        ...(steps > 0
          ? [exec('sp_update_jobstep', [byId(c.id), `@step_id = ${steps}`, '@on_success_action = 3'])]
          : []),
        exec('sp_add_jobstep', [byId(c.id), `@step_id = ${steps + 1}`, ...stepArgs(c.step), ...flow(true)]),
      ]
    case 'alter-step':
      return [exec('sp_update_jobstep', [byId(c.id), `@step_id = ${c.stepId}`, ...stepArgs(c.step)])]
    case 'delete-step':
      return [
        exec('sp_delete_jobstep', [byId(c.id), `@step_id = ${c.stepId}`]),
        // the step that is now last ends the job
        ...(c.stepId === steps && steps > 1
          ? [exec('sp_update_jobstep', [byId(c.id), `@step_id = ${steps - 1}`, '@on_success_action = 1'])]
          : []),
      ]
    case 'add-schedule':
      return [exec('sp_add_jobschedule', [byId(c.id), `@name = ${q(c.name)}`, ...scheduleParams(c.spec)])]
    case 'alter-schedule':
      return [
        exec('sp_update_schedule', [`@schedule_id = ${c.scheduleId}`, `@enabled = ${c.active ? 1 : 0}`]),
      ]
    case 'delete-schedule':
      return [
        exec('sp_detach_schedule', [
          byId(c.id),
          `@schedule_id = ${c.scheduleId}`,
          '@delete_unused_schedule = 1',
        ]),
      ]
  }
}

// ── reading ────────────────────────────────────────────────────────────────────────────────────

/** Every result set of a statement, by column name. */
async function sets(
  session: Session,
  text: string,
  params: readonly (string | null)[] = [],
): Promise<TextRecord[][]> {
  const s = ms(session)
  try {
    const tables = await s.tables(text, params.length > 0 ? params : undefined, LABEL)
    return tables.map((t) =>
      t.rows.map((row) => {
        const out: TextRecord = {}
        t.columns.forEach((c, i) => {
          const v = row[i]
          out[c.name] = typeof v === 'string' ? v : v === null || v === undefined ? null : String(v)
        })
        return out
      }),
    )
  } catch (e) {
    rethrowMssql(e, text)
  }
}
const setWith = (all: TextRecord[][], column: string) =>
  all.find((t) => t[0] !== undefined && column in (t[0] as object)) ?? []

const RUN_STATUS: Record<string, string> = {
  '0': 'failed',
  '1': 'succeeded',
  '2': 'retry',
  '3': 'canceled',
  '4': 'running',
  '5': 'unknown',
}
/** run_date (yyyymmdd) and run_time (hhmmss) as ISO text; run_duration hhmmss added for the end. */
function runTimes(r: TextRecord): { start: string | null; end: string | null } {
  const d = Number(r.run_date ?? 0)
  if (d <= 0) return { start: null, end: null }
  const t = Number(r.run_time ?? 0)
  const start = new Date(
    Date.UTC(
      Math.floor(d / 10000),
      (Math.floor(d / 100) % 100) - 1,
      d % 100,
      Math.floor(t / 10000),
      Math.floor(t / 100) % 100,
      t % 100,
    ),
  )
  const dur = Number(r.run_duration ?? 0)
  const secs = Math.floor(dur / 10000) * 3600 + (Math.floor(dur / 100) % 100) * 60 + (dur % 100)
  const iso = (x: Date) =>
    x
      .toISOString()
      .replace('T', ' ')
      .replace(/\.000Z$/, '')
  return { start: iso(start), end: iso(new Date(start.getTime() + secs * 1000)) }
}

function stepOf(r: TextRecord): JobStep {
  return {
    id: Number(r.step_id),
    name: r.step_name ?? '',
    subsystem: r.subsystem ?? '',
    database: r.database_name ?? null,
    command: r.command ?? '',
    onSuccess: (r.on_success_action ?? '').replace(/^\d+\s*\(?|\)$/g, '').trim(),
    onFailure: (r.on_fail_action ?? '').replace(/^\d+\s*\(?|\)$/g, '').trim(),
    retries: Number(r.retry_attempts ?? 0),
  }
}
function scheduleOf(r: TextRecord): JobScheduleInfo {
  const spec = scheduleSpecOf(r)
  const nd = Number(r.next_run_date ?? 0)
  const nt = Number(r.next_run_time ?? 0)
  return {
    id: r.schedule_id ?? '',
    name: r.schedule_name ?? '',
    enabled: r.enabled === '1',
    description: describeSchedule(spec),
    spec,
    next: nd > 0 ? `${dateText(nd)} ${timeText(nt)}` : null,
  }
}

/** A job of the list: its row (job_id, name, enabled, owner), its steps and its schedules. */
function jobOf(job: TextRecord, id: string, steps: JobStep[], schedules: JobScheduleInfo[]): ScheduledJob {
  const first = steps[0]
  return {
    id: (job.job_id ?? id).toUpperCase(),
    name: job.name ?? null,
    schedule: schedules.map((x) => x.description).join('; '),
    command:
      steps.length === 1 && first !== undefined
        ? first.command
        : steps.map((x) => `${x.id}. ${x.name}`).join(' → '),
    database: first?.database ?? '',
    user: job.owner ?? '',
    active: job.enabled === '1',
  }
}

async function detailOf(s: Session, id: string): Promise<JobDetail> {
  const all = await sets(s, 'EXEC msdb.dbo.sp_help_job @job_id = @p0', [id])
  const job = setWith(all, 'originating_server')[0]
  if (job === undefined)
    throw new MssqlEngineError('not-found', 'There is no such job, or this login may not see it')
  const steps = setWith(all, 'step_name').map(stepOf)
  const schedules = setWith(all, 'schedule_name').map(scheduleOf)
  const outcome = job.last_run_outcome ?? '5'
  const lastDate = Number(job.last_run_date ?? 0)
  return {
    job: jobOf(job, id, steps, schedules),
    description: job.description === 'No description available.' ? null : (job.description ?? null),
    category: job.category ?? null,
    steps,
    schedules,
    lastRun:
      lastDate > 0
        ? {
            status: RUN_STATUS[outcome] ?? 'unknown',
            at: runTimes({ run_date: job.last_run_date ?? '0', run_time: job.last_run_time ?? '0' }).start,
          }
        : null,
    // 4 is idle; 1 to 3 and 5 to 7 are executing, waiting, retrying, suspended, ...
    running: !['4', '0'].includes((job.current_execution_status ?? '4').split(' ')[0] ?? '4'),
  }
}

export type MssqlJobsPort = JobsPort & {
  detail(s: Session, id: string): Promise<JobDetail>
  notice(s: Session): Promise<string | null>
}

export function createMssqlJobsPort(): MssqlJobsPort {
  async function statements(s: Session, change: unknown): Promise<string[]> {
    const c = readJobChange(change)
    let steps = 0
    if (c.kind === 'add-step' || c.kind === 'delete-step') steps = (await detailOf(s, c.id)).steps.length
    return jobSql(c, steps)
  }
  const native = (text: string): NativeQuery => ({ language: MSSQL_TSQL, text })
  return {
    model: 'steps',
    changeKinds: MSSQL_JOB_CHANGE_KINDS,

    // The list asks nothing of SQL Server Agent: sp_help_job reads the state of every job from the
    // Agent (xp_sqlagent_enum_jobs), which waits while the Agent is busy (tens of seconds under load,
    // seen on SQL Server 2025), and the list shows no run state. The jobs come from sysjobs_view,
    // which shows a login the jobs sp_help_job would; their steps and schedules from the procedures
    // the Agent roles may run.
    async list(s) {
      const jobs = await mssqlRecords(
        s,
        `SELECT CONVERT(nvarchar(36), job_id) AS job_id, name, CONVERT(nvarchar(1), enabled) AS enabled,
                SUSER_SNAME(owner_sid) AS owner
           FROM msdb.dbo.sysjobs_view`,
        [],
        LABEL,
      )
      const out: ScheduledJob[] = []
      for (const j of jobs.sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))) {
        if (j.job_id == null) continue
        const all = await sets(
          s,
          'EXEC msdb.dbo.sp_help_jobstep @job_id = @p0; EXEC msdb.dbo.sp_help_jobschedule @job_id = @p0',
          [j.job_id],
        ).catch((e) => {
          // a job deleted since the list was read is left out
          if (e instanceof MssqlEngineError && e.kind === 'not-found') return null
          throw e
        })
        if (all === null) continue
        out.push(
          jobOf(
            j,
            j.job_id,
            setWith(all, 'step_name').map(stepOf),
            setWith(all, 'schedule_name').map(scheduleOf),
          ),
        )
      }
      return out
    },

    detail: (s, id) => detailOf(s, jobId(id)),

    async notice(s) {
      const r = (
        await mssqlRecords(
          s,
          `SELECT CONVERT(nvarchar(10), SERVERPROPERTY('EngineEdition')) AS edition,
                  (SELECT CONVERT(nvarchar(1), value_in_use) FROM sys.configurations WHERE name = N'Agent XPs') AS agent`,
          [],
          LABEL,
        )
      )[0]
      if (r?.edition === '4') return AGENT_NONE
      return r?.agent === '1' ? null : AGENT_NOT_RUNNING
    },

    async runs(s, query) {
      const all = await mssqlRecords(
        s,
        query.job === null
          ? "EXEC msdb.dbo.sp_help_jobhistory @mode = N'FULL'"
          : "EXEC msdb.dbo.sp_help_jobhistory @job_id = @p0, @mode = N'FULL'",
        query.job === null ? [] : [jobId(query.job)],
        LABEL,
      ).catch((e) => {
        if (e instanceof MssqlEngineError && e.kind !== 'permission') return []
        throw e
      })
      all.sort((a, b) => Number(b.instance_id) - Number(a.instance_id))
      const runs: JobRun[] = all.slice(query.offset, query.offset + query.limit).map((r) => ({
        job: r.job_name ?? '',
        run: r.instance_id ?? '',
        status: RUN_STATUS[r.run_status ?? '5'] ?? 'unknown',
        ...runTimes(r),
        message:
          r.step_id === '0' || r.step_id == null
            ? (r.message ?? null)
            : `${r.step_id}. ${r.step_name ?? ''}: ${r.message ?? ''}`,
        database: null,
        user: null,
      }))
      return { runs, total: all.length }
    },

    async previewChange(s, change) {
      return (await statements(s, change)).map(native)
    },

    async applyChange(s, change) {
      const texts = await statements(s, change)
      const c = readJobChange(change)
      // msdb's procedures keep their own transactions: a new job is made all or nothing by
      // deleting it again when a later statement fails (never one that was there before)
      let made = false
      try {
        for (const text of texts) {
          await mssqlRunAll(s, [text], LABEL, { atomic: false })
          if (c.kind === 'create-job') made = true
        }
      } catch (e) {
        if (made && c.kind === 'create-job')
          await mssqlRunAll(s, [exec('sp_delete_job', [`@job_name = ${q(c.name)}`])], LABEL).catch(() => {})
        if (e instanceof MssqlEngineError && String(e.extra?.code) === '22022')
          // the server's own message ("SQLServerAgent is not currently running ...") gives way to ours
          throw new MssqlEngineError('other', AGENT_NOT_RUNNING, { ...e.extra, message: AGENT_NOT_RUNNING })
        throw e
      }
      return texts.map(native)
    },
  }
}
