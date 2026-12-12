/**
 * Scheduled jobs of pg_cron: the jobs of `cron.job`, their runs in `cron.job_run_details`, and the
 * calls of `cron.schedule`, `cron.schedule_in_database`, `cron.alter_job` and `cron.unschedule`
 * that change them. pg_cron keeps its jobs in the one database named by `cron.database_name`; the
 * port answers on a connection to that database (the capability `jobs` is on only there).
 */
import type { JobRun, JobsPort, ScheduledJob, Session } from '@bettermyadmin/engine-api/server'
import { PG_SQL } from '../../descriptor/index.ts'
import { PgEngineError } from '../errors.ts'
import { pg } from '../session.ts'
import { run } from './run.ts'

export const JOB_CHANGE_KINDS = ['schedule', 'alter', 'unschedule'] as const
export type JobChangeKind = (typeof JOB_CHANGE_KINDS)[number]

export type PgJobChange =
  | {
      kind: 'schedule'
      name: string
      schedule: string
      command: string
      /** Another database than the one of pg_cron; the job runs there. */
      database?: string
      /** The role the job runs as (a superuser may name another one). */
      user?: string
      active?: boolean
    }
  | {
      kind: 'alter'
      id: string
      schedule?: string
      command?: string
      database?: string
      user?: string
      active?: boolean
    }
  | { kind: 'unschedule'; id: string }

const bad = (message: string): never => {
  throw new PgEngineError('other', message)
}

/** A string literal the server reads the same whatever `standard_conforming_strings` is. */
export function cronLiteral(v: string): string {
  if (v.includes('\u0000')) bad('A value may not hold a NUL character')
  const quoted = v.replace(/'/g, "''")
  return v.includes('\\') ? `E'${quoted.replace(/\\/g, '\\\\')}'` : `'${quoted}'`
}

/**
 * A password in a command or a message (a libpq connection string, a URI, a PASSWORD clause),
 * hidden: the job list and the run history never show one.
 */
export function hidePasswords(text: string): string {
  return text
    .replace(/(\bpassword\s*=\s*)('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|[^\s'";]+)/gi, '$1********')
    .replace(/(\bpassword\s+)('(?:[^']|'')*')/gi, "$1'********'")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s@/]*@/gi, '$1********@')
}

const ID = /^[1-9][0-9]{0,18}$/
const LIMIT = 1024 * 1024

function text(v: unknown, what: string, max = 1024): string {
  if (typeof v !== 'string' || v.trim() === '') return bad(`${what} is needed`)
  if (v.length > max) return bad(`${what} is too long`)
  return v
}
const optText = (v: unknown, what: string, max = 1024): string | undefined =>
  v === undefined ? undefined : text(v, what, max)
function optBool(v: unknown, what: string): boolean | undefined {
  if (v === undefined) return undefined
  if (typeof v !== 'boolean') return bad(`${what} must be true or false`)
  return v
}

/** A change from outside, every member read; an unknown member is refused. */
export function readJobChange(given: unknown): PgJobChange {
  if (given === null || typeof given !== 'object' || Array.isArray(given)) return bad('A change is needed')
  const c = given as Record<string, unknown>
  const allowed: Record<JobChangeKind, readonly string[]> = {
    schedule: ['kind', 'name', 'schedule', 'command', 'database', 'user', 'active'],
    alter: ['kind', 'id', 'schedule', 'command', 'database', 'user', 'active'],
    unschedule: ['kind', 'id'],
  }
  const kind = c.kind as JobChangeKind
  if (!(JOB_CHANGE_KINDS as readonly string[]).includes(kind)) return bad(`Unknown change: ${String(c.kind)}`)
  const extra = Object.keys(c).find((k) => !allowed[kind].includes(k))
  if (extra !== undefined) bad(`Unknown member of the change: ${extra}`)
  const id = (): string => {
    const v = typeof c.id === 'number' ? String(c.id) : c.id
    return typeof v === 'string' && ID.test(v) ? v : bad('id must be the number of a job')
  }
  const common = {
    ...(c.database !== undefined ? { database: text(c.database, 'database') } : {}),
    ...(c.user !== undefined ? { user: text(c.user, 'user') } : {}),
    ...(c.active !== undefined ? { active: optBool(c.active, 'active') as boolean } : {}),
  }
  switch (kind) {
    case 'schedule':
      return {
        kind,
        name: text(c.name, 'name', 256),
        schedule: text(c.schedule, 'schedule', 256),
        command: text(c.command, 'command', LIMIT),
        ...common,
      }
    case 'alter': {
      const schedule = optText(c.schedule, 'schedule', 256)
      const command = optText(c.command, 'command', LIMIT)
      const out = {
        kind,
        id: id(),
        ...(schedule !== undefined ? { schedule } : {}),
        ...(command !== undefined ? { command } : {}),
        ...common,
      }
      if (Object.keys(out).length === 2) bad('Nothing to change')
      return out
    }
    case 'unschedule':
      return { kind, id: id() }
  }
}

/** The statement of a change: one call of pg_cron. */
export function jobSql(c: PgJobChange): string {
  switch (c.kind) {
    case 'schedule': {
      if (c.database === undefined && c.user === undefined && c.active === undefined) {
        return `SELECT cron.schedule(${cronLiteral(c.name)}, ${cronLiteral(c.schedule)}, ${cronLiteral(c.command)})`
      }
      const args = [
        `job_name := ${cronLiteral(c.name)}`,
        `schedule := ${cronLiteral(c.schedule)}`,
        `command := ${cronLiteral(c.command)}`,
        `database := ${c.database === undefined ? 'pg_catalog.current_database()' : cronLiteral(c.database)}`,
        ...(c.user !== undefined ? [`username := ${cronLiteral(c.user)}`] : []),
        ...(c.active !== undefined ? [`active := ${c.active}`] : []),
      ]
      return `SELECT cron.schedule_in_database(${args.join(', ')})`
    }
    case 'alter': {
      const args = [
        `job_id := ${c.id}`,
        ...(c.schedule !== undefined ? [`schedule := ${cronLiteral(c.schedule)}`] : []),
        ...(c.command !== undefined ? [`command := ${cronLiteral(c.command)}`] : []),
        ...(c.database !== undefined ? [`database := ${cronLiteral(c.database)}`] : []),
        ...(c.user !== undefined ? [`username := ${cronLiteral(c.user)}`] : []),
        ...(c.active !== undefined ? [`active := ${c.active}`] : []),
      ]
      return `SELECT cron.alter_job(${args.join(', ')})`
    }
    case 'unschedule':
      return `SELECT cron.unschedule(${c.id}::bigint)`
  }
}

function stepOf(c: PgJobChange): { classes: string[]; note: string; warnings: string[] } {
  switch (c.kind) {
    case 'schedule':
      return {
        classes: ['metadata'],
        note: 'Stores the job in cron.job; its command runs later, on its schedule, not now.',
        warnings: [
          'A job of the same name and owner is replaced by this one.',
          ...(c.active === false ? [] : ['The command runs at the next time the schedule names.']),
        ],
      }
    case 'alter':
      return {
        classes: ['metadata'],
        note: 'Changes the stored job; a run in progress finishes as it began.',
        warnings: [],
      }
    case 'unschedule':
      // no data is lost: the job's definition goes, its run history stays
      return {
        classes: ['metadata'],
        note: 'Removes the job: it no longer runs. Its run history is kept.',
        warnings: ['To keep the job without running it, make it inactive instead.'],
      }
  }
}

const JOBS = `
SELECT j.jobid::text, j.jobname, j.schedule, j.command, j.database, j.username, j.active
  FROM cron.job j
 ORDER BY j.jobid`

const RUNS = `
SELECT d.jobid::text, d.runid::text, d.status, d.start_time::text, d.end_time::text, d.return_message,
       d.database, d.username, pg_catalog.count(*) OVER ()
  FROM cron.job_run_details d
 WHERE $1::bigint IS NULL OR d.jobid = $1::bigint
 ORDER BY d.start_time DESC NULLS FIRST, d.runid DESC
 LIMIT $2 OFFSET $3`

/** pg_cron answers in the database of `cron.database_name` only: elsewhere its schema is missing. */
function notHere(e: unknown): never {
  const state = (e as { engineError?: { sqlState?: string | null } }).engineError?.sqlState
  if (state === '3F000' || state === '42P01') {
    throw new PgEngineError('not-found', 'pg_cron is not installed in this database', { sqlState: '3F000' })
  }
  throw e
}

export function createJobsPort(): JobsPort & {
  previewChange(
    s: Session,
    change: PgJobChange | Record<string, unknown>,
  ): ReturnType<JobsPort['previewChange']>
} {
  return {
    changeKinds: JOB_CHANGE_KINDS,

    async list(session): Promise<ScheduledJob[]> {
      const rows = (await run(pg(session), JOBS, [], 'jobs').catch(notHere)).rows
      return rows.map((r) => ({
        id: r[0] as string,
        name: r[1] ?? null,
        schedule: r[2] ?? '',
        command: hidePasswords(r[3] ?? ''),
        database: r[4] ?? '',
        user: r[5] ?? '',
        active: r[6] === 't' || r[6] === 'true',
      }))
    },

    async runs(session, q) {
      if (q.job !== null && !ID.test(q.job)) bad('job must be the number of a job')
      const limit = Math.min(Math.max(Math.trunc(q.limit), 1), 500)
      const offset = Math.max(Math.trunc(q.offset), 0)
      const rows = (
        await run(pg(session), RUNS, [q.job, String(limit), String(offset)], 'job runs').catch(notHere)
      ).rows
      const runs: JobRun[] = rows.map((r) => ({
        job: r[0] as string,
        run: r[1] as string,
        status: r[2] ?? '',
        start: r[3] ?? null,
        end: r[4] ?? null,
        message: r[5] === null || r[5] === undefined ? null : hidePasswords(r[5]),
        database: r[6] ?? null,
        user: r[7] ?? null,
      }))
      let total = Number(rows[0]?.[8] ?? 0)
      if (rows.length === 0 && offset > 0) {
        // past the end: the window function had no row to count on
        const all = await run(
          pg(session),
          'SELECT pg_catalog.count(*) FROM cron.job_run_details WHERE $1::bigint IS NULL OR jobid = $1::bigint',
          [q.job],
          'job runs',
        )
        total = Number(all.rows[0]?.[0] ?? 0)
      }
      return { runs, total }
    },

    async previewChange(_session, change) {
      const c = readJobChange(change)
      const statement = jobSql(c)
      // the command of a job is what it runs: shown as typed, as the statement holds it
      return [{ language: PG_SQL, text: statement, step: { ...stepOf(c), statement } }]
    },

    async applyChange(session, change) {
      const c = readJobChange(change)
      const statement = jobSql(c)
      const shown = hidePasswords(statement)
      await run(pg(session), statement, [], 'jobs', shown).catch(notHere)
      return [{ language: PG_SQL, text: shown }]
    },
  }
}
