import { describe, expect, it } from 'vitest'
import { cronLiteral, hidePasswords, jobSql, readJobChange } from '../../../src/server/admin/jobs.ts'

describe('pg_cron jobs', () => {
  it('writes literals the server reads the same in either string mode', () => {
    expect(cronLiteral("it's")).toBe("'it''s'")
    expect(cronLiteral('a\\b')).toBe("E'a\\\\b'")
    expect(() => cronLiteral('a\u0000')).toThrow(/NUL/)
  })

  it('schedules with cron.schedule, or schedule_in_database when more is named', () => {
    expect(
      jobSql(
        readJobChange({ kind: 'schedule', name: 'nightly', schedule: '0 3 * * *', command: "VACUUM 'x'" }),
      ),
    ).toBe("SELECT cron.schedule('nightly', '0 3 * * *', 'VACUUM ''x''')")
    expect(
      jobSql(
        readJobChange({
          kind: 'schedule',
          name: 'n',
          schedule: '30 seconds',
          command: 'SELECT 1',
          database: 'shop',
          user: 'app',
          active: false,
        }),
      ),
    ).toBe(
      "SELECT cron.schedule_in_database(job_name := 'n', schedule := '30 seconds', command := 'SELECT 1', database := 'shop', username := 'app', active := false)",
    )
    expect(
      jobSql(
        readJobChange({
          kind: 'schedule',
          name: 'n',
          schedule: '* * * * *',
          command: 'SELECT 1',
          active: true,
        }),
      ),
    ).toBe(
      "SELECT cron.schedule_in_database(job_name := 'n', schedule := '* * * * *', command := 'SELECT 1', database := pg_catalog.current_database(), active := true)",
    )
  })

  it('alters only what is named, and unschedules by number', () => {
    expect(jobSql(readJobChange({ kind: 'alter', id: '7', schedule: '@daily', active: false }))).toBe(
      "SELECT cron.alter_job(job_id := 7, schedule := '@daily', active := false)",
    )
    expect(jobSql(readJobChange({ kind: 'unschedule', id: 12 }))).toBe('SELECT cron.unschedule(12::bigint)')
  })

  it('refuses what it cannot read', () => {
    expect(() => readJobChange({ kind: 'drop' })).toThrow(/Unknown change/)
    expect(() => readJobChange({ kind: 'unschedule', id: '1; DROP TABLE x' })).toThrow(/number of a job/)
    expect(() => readJobChange({ kind: 'unschedule', id: '1', extra: 1 })).toThrow(/Unknown member/)
    expect(() => readJobChange({ kind: 'alter', id: '1' })).toThrow(/Nothing to change/)
    expect(() => readJobChange({ kind: 'schedule', name: 'n', schedule: '', command: 'x' })).toThrow(
      /schedule/,
    )
    expect(() => readJobChange({ kind: 'alter', id: '1', active: 'yes' })).toThrow(/true or false/)
  })

  it('hides passwords in commands and messages', () => {
    expect(hidePasswords("SELECT dblink_exec('host=h password=s3cret dbname=d', 'x')")).toBe(
      "SELECT dblink_exec('host=h password=******** dbname=d', 'x')",
    )
    expect(hidePasswords("ALTER ROLE r PASSWORD 'abc''d'")).toBe("ALTER ROLE r PASSWORD '********'")
    expect(hidePasswords('postgresql://app:pw@db/x')).toBe('postgresql://app:********@db/x')
    expect(hidePasswords("password='a b'")).toBe('password=********')
    expect(hidePasswords('VACUUM')).toBe('VACUUM')
  })
})
