/**
 * What belongs to the SQL Server as a whole, as one T-SQL script (capability `export.globals`):
 * the logins with their options, the user-defined server roles, the memberships of server roles
 * and the server-level permissions. Batches end with `GO`; every login and role is made only where
 * the server does not have it, so the script can be loaded again.
 *
 * A SQL login keeps its password hash and its SID (`WITH PASSWORD = 0x… HASHED, SID = 0x…`), so its
 * database users find it again after a database is restored elsewhere. The hash is read only with
 * CONTROL SERVER; without it, or without the *passwords* switch, the login is made disabled with a
 * random password, and the script says so. `sa` and the server's own logins (`##…##`, NT SERVICE,
 * NT AUTHORITY) are left out: every server has its own.
 *
 * pma: src/Controllers/Server/ExportController.php (the users of the server, as MySQL's export
 * of the `mysql` database carries them)
 */
import type { Cell, PropertySpec } from '@bettermyadmin/engine-api'
import type { GlobalsExport, Session } from '@bettermyadmin/engine-api/server'
import { quoteConstant, quoteName } from '@bettermyadmin/mssql-sql'
import { MssqlEngineError } from './errors.ts'
import { ms } from './session.ts'

const flag = (name: string, label: string, help?: string): PropertySpec => ({
  name,
  label,
  type: 'boolean',
  default: 'true',
  ...(help !== undefined ? { help } : {}),
})

export const GLOBALS_OPTIONS: readonly PropertySpec[] = [
  flag('logins', 'Logins (SQL, Windows and Microsoft Entra)'),
  flag(
    'passwords',
    'Password hashes of SQL logins',
    'Only a login with CONTROL SERVER can read them; without them a SQL login is made disabled with a random password.',
  ),
  flag('roles', 'Server roles and their members'),
  flag('permissions', 'Server permissions (GRANT, DENY)'),
]

/** Logins every server has of its own. */
const OWN_LOGIN = `(p.name = N'sa' OR p.name LIKE N'##%##' OR p.name LIKE N'NT SERVICE\\%'
  OR p.name LIKE N'NT AUTHORITY\\%' OR p.name LIKE N'BUILTIN\\%')`

const text = (c: Cell | undefined): string => (typeof c === 'string' ? c : '')
const on = (c: Cell | undefined): boolean => c === '1'

function readGlobalsOptions(given: Readonly<Record<string, Cell>> | undefined): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const name of Object.keys(given ?? {}))
    if (!GLOBALS_OPTIONS.some((o) => o.name === name))
      throw new MssqlEngineError('other', `There is no option "${name}" here`)
  for (const o of GLOBALS_OPTIONS) {
    const c = given?.[o.name] ?? o.default ?? 'true'
    if (c !== 'true' && c !== 'false')
      throw new MssqlEngineError('other', `The option "${o.name}" is true or false`)
    out[o.name] = c === 'true'
  }
  return out
}

const ifNoLogin = (name: string, batch: string) =>
  `IF SUSER_ID(${quoteConstant(name)}) IS NULL\n  ${batch.replace(/\n/g, '\n  ')}`

export async function exportMssqlGlobals(
  session: Session,
  given?: Readonly<Record<string, Cell>>,
): Promise<GlobalsExport> {
  const s = ms(session)
  const o = readGlobalsOptions(given)
  const warnings: string[] = []
  const out: string[] = [
    '-- The logins, server roles and server permissions of a SQL Server',
    '-- Load into master as a login with ALTER ANY LOGIN and ALTER ANY SERVER ROLE.',
    'USE [master]',
    'GO',
  ]
  const batch = (b: string) => out.push(b, 'GO')

  if (o.logins === true) {
    const rows = await s.rows(
      `SELECT p.name, p.type, p.default_database_name, p.default_language_name, CONVERT(int, p.is_disabled),
              CONVERT(varchar(514), l.password_hash, 1), CONVERT(varchar(172), p.sid, 1),
              CONVERT(int, l.is_policy_checked), CONVERT(int, l.is_expiration_checked)
         FROM sys.server_principals p LEFT JOIN sys.sql_logins l ON l.principal_id = p.principal_id
        WHERE p.type IN ('S', 'U', 'G', 'E', 'X') AND NOT ${OWN_LOGIN}
        ORDER BY p.name`,
      [],
      'globals',
    )
    let unread = 0
    for (const r of rows) {
      const name = text(r[0])
      const type = text(r[1])
      const options = [
        r[2] !== null ? `DEFAULT_DATABASE = ${quoteName(text(r[2]))}` : null,
        r[3] !== null && text(r[3]) !== '' ? `DEFAULT_LANGUAGE = ${quoteName(text(r[3]))}` : null,
      ].filter((x): x is string => x !== null)
      const disabled = on(r[4])
      if (type === 'S') {
        const hash = o.passwords === true ? text(r[5]) : ''
        const policy = [
          `CHECK_POLICY = ${on(r[7]) ? 'ON' : 'OFF'}`,
          `CHECK_EXPIRATION = ${on(r[8]) ? 'ON' : 'OFF'}`,
        ]
        if (hash !== '') {
          batch(
            ifNoLogin(
              name,
              `CREATE LOGIN ${quoteName(name)} WITH PASSWORD = ${hash} HASHED, SID = ${text(r[6])}, ${[...options, ...policy].join(', ')}`,
            ),
          )
        } else {
          unread++
          // a password nobody knows, and the login disabled until one is set
          const esc = (t: string) => t.replace(/'/g, "''")
          const before = `CREATE LOGIN ${quoteName(name)} WITH PASSWORD = N'`
          const after = `', SID = ${text(r[6])}, ${[...options, 'CHECK_POLICY = OFF'].join(', ')}`
          out.push(
            `-- Warning: the password of ${name} is not in this script: the login is made disabled; set a password and enable it.`,
          )
          batch(
            ifNoLogin(
              name,
              `BEGIN\n  DECLARE @p nvarchar(128) = CONVERT(nvarchar(36), NEWID()) + N'-Aa1';\n  EXEC (N'${esc(before)}' + @p + N'${esc(after)}');\n  ALTER LOGIN ${quoteName(name)} DISABLE;\nEND`,
            ),
          )
          if (on(r[7]) || on(r[8])) batch(`ALTER LOGIN ${quoteName(name)} WITH ${policy.join(', ')}`)
          continue
        }
      } else {
        const from = type === 'E' || type === 'X' ? 'FROM EXTERNAL PROVIDER' : 'FROM WINDOWS'
        const withOptions = type === 'U' || type === 'G' ? options : []
        batch(
          ifNoLogin(
            name,
            `CREATE LOGIN ${quoteName(name)} ${from}${withOptions.length > 0 ? ` WITH ${withOptions.join(', ')}` : ''}`,
          ),
        )
      }
      if (disabled) batch(`ALTER LOGIN ${quoteName(name)} DISABLE`)
    }
    if (unread > 0)
      warnings.push(
        o.passwords === true
          ? `The password hashes of ${unread} SQL login(s) need CONTROL SERVER to be read: they are made disabled with a random password.`
          : `Password hashes were left out: ${unread} SQL login(s) are made disabled with a random password.`,
      )
  }

  if (o.roles === true) {
    const roles = await s.rows(
      `SELECT p.name, o.name FROM sys.server_principals p
         LEFT JOIN sys.server_principals o ON o.principal_id = p.owning_principal_id
        WHERE p.type = 'R' AND p.is_fixed_role = 0 AND p.name <> N'public' ORDER BY p.name`,
      [],
      'globals',
    )
    for (const r of roles) {
      const name = text(r[0])
      batch(
        `IF SUSER_ID(${quoteConstant(name)}) IS NULL\n  CREATE SERVER ROLE ${quoteName(name)}${r[1] !== null && text(r[1]) !== 'sa' ? ` AUTHORIZATION ${quoteName(text(r[1]))}` : ''}`,
      )
    }
    const members = await s.rows(
      `SELECT r.name, p.name FROM sys.server_role_members m
         JOIN sys.server_principals r ON r.principal_id = m.role_principal_id
         JOIN sys.server_principals p ON p.principal_id = m.member_principal_id
        WHERE NOT ${OWN_LOGIN} ORDER BY r.name, p.name`,
      [],
      'globals',
    )
    for (const r of members)
      batch(`ALTER SERVER ROLE ${quoteName(text(r[0]))} ADD MEMBER ${quoteName(text(r[1]))}`)
  }

  if (o.permissions === true) {
    const rows = await s.rows(
      `SELECT sp.state, sp.permission_name, p.name, sp.class
         FROM sys.server_permissions sp JOIN sys.server_principals p ON p.principal_id = sp.grantee_principal_id
        WHERE NOT ${OWN_LOGIN} AND p.name <> N'public'
          AND NOT (sp.class = 100 AND sp.permission_name = 'CONNECT SQL' AND sp.state = 'G')
        ORDER BY p.name, sp.permission_name`,
      [],
      'globals',
    )
    let skipped = 0
    for (const r of rows) {
      // on endpoints, logins and server roles: what a server of its own has is not named here
      if (Number(r[3]) !== 100) {
        skipped++
        continue
      }
      const state = text(r[0])
      const verb = state === 'D' ? 'DENY' : 'GRANT'
      batch(`${verb} ${text(r[1])} TO ${quoteName(text(r[2]))}${state === 'W' ? ' WITH GRANT OPTION' : ''}`)
    }
    if (skipped > 0)
      warnings.push(`${skipped} permission(s) on endpoints, logins or server roles are not in the script.`)
  }
  for (const w of warnings) out.push(`-- Warning: ${w}`)
  return { script: `${out.join('\n')}\n`, warnings }
}
