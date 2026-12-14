/**
 * The script of the server's logins, roles and permissions (`NativeDumpPort.exportGlobals`): a SQL
 * login comes back with its password and SID, a role with its members, a permission as it was
 * granted or denied; without the password hashes a login comes back disabled.
 */
import { splitBatches } from '@bettermyadmin/mssql-sql'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MssqlConn } from '../../src/server/conn.ts'
import { SERVER, admin, adminRows, harness, named } from './support.ts'

const LOGIN = named('glob_login')
const ROLE = named('glob_role')
const PASSWORD = 'Globals-Pass-2026!'
const h = harness('master')

const drop = () =>
  admin(
    'master',
    `IF SUSER_ID(N'${LOGIN}') IS NOT NULL DROP LOGIN [${LOGIN}]`,
    `IF SUSER_ID(N'${ROLE}') IS NOT NULL DROP SERVER ROLE [${ROLE}]`,
  )

const make = () =>
  admin(
    'master',
    `CREATE LOGIN [${LOGIN}] WITH PASSWORD = N'${PASSWORD}', CHECK_POLICY = OFF, DEFAULT_DATABASE = [master]`,
    `CREATE SERVER ROLE [${ROLE}]`,
    `ALTER SERVER ROLE [${ROLE}] ADD MEMBER [${LOGIN}]`,
    `GRANT VIEW SERVER STATE TO [${LOGIN}]`,
    `DENY ALTER ANY DATABASE TO [${LOGIN}]`,
  )

async function exported(options: Record<string, string> = {}) {
  const port = h.engine.feature('nativeDump')
  if (port?.exportGlobals === undefined) throw new Error('no globals export')
  return h.using((s) => port.exportGlobals!(s, options))
}

/** Loads a script as the administrator, batch by batch. */
async function load(script: string): Promise<void> {
  await admin(
    'master',
    ...splitBatches(script)
      .map((b) => b.text)
      .filter((t) => t.trim() !== ''),
  )
}

beforeAll(async () => {
  await drop()
  await make()
})
afterAll(async () => {
  await h.close()
  await drop()
})

describe('the script of the logins, roles and permissions of the server', () => {
  it('is offered with its switches', async () => {
    expect(
      h.engine
        .feature('nativeDump')
        ?.globalsOptions?.({} as never)
        .map((o) => o.name),
    ).toEqual(['logins', 'passwords', 'roles', 'permissions'])
    const caps = await h.using((s) => h.engine.capabilities(s))
    expect(caps.has('export.globals')).toBe(true)
  })

  it('makes the login again with its password and SID, its role, membership and permissions', async () => {
    const sid = (await adminRows('master', `SELECT CONVERT(varchar(172), SUSER_SID(N'${LOGIN}'), 1)`))[0]?.[0]
    const got = await exported()
    expect(got.script).toContain(`CREATE LOGIN [${LOGIN}] WITH PASSWORD = 0x`)
    expect(got.script).toContain(`CREATE SERVER ROLE [${ROLE}]`)
    expect(got.script).not.toMatch(/CREATE LOGIN \[sa\]/)
    expect(got.warnings).toEqual([])

    await drop()
    await load(got.script)
    // loaded twice: what is there already is left alone
    await load(got.script)
    expect(
      (await adminRows('master', `SELECT CONVERT(varchar(172), SUSER_SID(N'${LOGIN}'), 1)`))[0]?.[0],
    ).toBe(sid)
    const conn = await MssqlConn.open(SERVER, { user: LOGIN, password: PASSWORD }, 'master')
    try {
      expect(await conn.rows(`SELECT IS_SRVROLEMEMBER(N'${ROLE}')`)).toEqual([['1']])
      expect(await conn.rows("SELECT HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW SERVER STATE')")).toEqual([['1']])
      expect(await conn.rows("SELECT HAS_PERMS_BY_NAME(NULL, NULL, 'ALTER ANY DATABASE')")).toEqual([['0']])
    } finally {
      conn.close()
    }
  })

  it('makes a login disabled when the password hashes are left out', async () => {
    const got = await exported({ passwords: 'false', roles: 'false', permissions: 'false' })
    expect(got.script).not.toContain('HASHED')
    expect(got.warnings.join(' ')).toMatch(/disabled with a random password/)
    await drop()
    await load(got.script)
    expect(
      (
        await adminRows(
          'master',
          `SELECT CONVERT(int, is_disabled) FROM sys.server_principals WHERE name = N'${LOGIN}'`,
        )
      )[0]?.[0],
    ).toBe('1')
    await drop()
    await make()
  })

  it('refuses a switch it does not have', async () => {
    await expect(exported({ tablespaces: 'true' })).rejects.toThrow('There is no option "tablespaces" here')
  })
})
