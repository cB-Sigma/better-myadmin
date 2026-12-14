/**
 * Server configuration and database options (`engine.feature('settings')`).
 *
 *   system   the server's configuration (sys.configurations): written with sp_configure and
 *            RECONFIGURE, which needs ALTER SETTINGS (sysadmin, serveradmin). An advanced option
 *            is only written while 'show advanced options' is on: the port says so rather than
 *            turning it on behind the person's back. A value that needs a restart shows as pending.
 *   stored   the options of each database (sys.databases): written with ALTER DATABASE … SET,
 *            which needs ALTER on the database. A stored value names a database, never an account.
 */
import type {
  NativeQuery,
  Session,
  SettingRow,
  SettingScope,
  SettingsPort,
  StoredSetting,
} from '@bettermyadmin/engine-api/server'
import { quoteConstant, quoteName } from '@bettermyadmin/mssql-sql'
import { MSSQL_TSQL } from '../../descriptor/index.ts'
import { MssqlEngineError } from '../errors.ts'
import { exec, mssqlRecords, mssqlRunAll } from './run.ts'

const DOCS =
  'https://learn.microsoft.com/sql/database-engine/configure-windows/server-configuration-options-sql-server'

/** A database option: how it is read from sys.databases and the values ALTER DATABASE takes. */
interface DatabaseOption {
  /** The keyword of ALTER DATABASE … SET. */
  name: string
  /** The column of sys.databases, read as text. */
  column: string
  /** The values the option takes; a bit column reads 0/1 and is written OFF/ON. */
  values: readonly string[]
  bit?: boolean
  /** Written as `name = value` rather than `name value`. */
  equals?: boolean
}

export const DATABASE_OPTIONS: readonly DatabaseOption[] = [
  { name: 'RECOVERY', column: 'recovery_model_desc', values: ['FULL', 'BULK_LOGGED', 'SIMPLE'] },
  { name: 'COMPATIBILITY_LEVEL', column: 'compatibility_level', values: [], equals: true },
  {
    name: 'PAGE_VERIFY',
    column: 'page_verify_option_desc',
    values: ['CHECKSUM', 'TORN_PAGE_DETECTION', 'NONE'],
  },
  {
    name: 'READ_COMMITTED_SNAPSHOT',
    column: 'is_read_committed_snapshot_on',
    values: ['ON', 'OFF'],
    bit: true,
  },
  { name: 'ALLOW_SNAPSHOT_ISOLATION', column: 'snapshot_isolation_state', values: ['ON', 'OFF'], bit: true },
  { name: 'AUTO_CLOSE', column: 'is_auto_close_on', values: ['ON', 'OFF'], bit: true },
  { name: 'AUTO_SHRINK', column: 'is_auto_shrink_on', values: ['ON', 'OFF'], bit: true },
  { name: 'AUTO_CREATE_STATISTICS', column: 'is_auto_create_stats_on', values: ['ON', 'OFF'], bit: true },
  { name: 'AUTO_UPDATE_STATISTICS', column: 'is_auto_update_stats_on', values: ['ON', 'OFF'], bit: true },
  {
    name: 'AUTO_UPDATE_STATISTICS_ASYNC',
    column: 'is_auto_update_stats_async_on',
    values: ['ON', 'OFF'],
    bit: true,
  },
  { name: 'ANSI_NULLS', column: 'is_ansi_nulls_on', values: ['ON', 'OFF'], bit: true },
  { name: 'QUOTED_IDENTIFIER', column: 'is_quoted_identifier_on', values: ['ON', 'OFF'], bit: true },
  { name: 'RECURSIVE_TRIGGERS', column: 'is_recursive_triggers_on', values: ['ON', 'OFF'], bit: true },
  { name: 'TRUSTWORTHY', column: 'is_trustworthy_on', values: ['ON', 'OFF'], bit: true },
  {
    name: 'MULTI_USER',
    column: 'user_access_desc',
    values: ['MULTI_USER', 'SINGLE_USER', 'RESTRICTED_USER'],
  },
  { name: 'READ_ONLY', column: 'is_read_only', values: ['READ_ONLY', 'READ_WRITE'] },
]

/** sys.databases columns the options above read; snapshot_isolation_state is 1 for ON. */
const DATABASES = `
SELECT d.name, ${DATABASE_OPTIONS.map((o) => `CONVERT(nvarchar(60), d.${o.column}) AS ${quoteName(o.name)}`).join(', ')}
  FROM sys.databases d
 WHERE HAS_DBACCESS(d.name) = 1
 ORDER BY d.name`

const CONFIGURATIONS = `
SELECT c.name, CONVERT(nvarchar(40), c.value_in_use) AS value_in_use, CONVERT(nvarchar(40), c.value) AS value,
       CONVERT(nvarchar(40), c.minimum) AS minimum, CONVERT(nvarchar(40), c.maximum) AS maximum,
       CONVERT(nvarchar(1), c.is_dynamic) AS is_dynamic, CONVERT(nvarchar(1), c.is_advanced) AS is_advanced,
       c.description,
       (SELECT CONVERT(nvarchar(40), a.value_in_use) FROM sys.configurations a WHERE a.name = 'show advanced options') AS show_advanced,
       CONVERT(nvarchar(1), ISNULL(HAS_PERMS_BY_NAME(NULL, NULL, 'ALTER SETTINGS'), 0)) AS can_alter
  FROM sys.configurations c
 ORDER BY c.name`

const optionOf = (name: string): DatabaseOption | undefined =>
  DATABASE_OPTIONS.find((o) => o.name === name.toUpperCase())

/** A database option's value as ALTER DATABASE takes it, from what the person typed or sys.databases says. */
function optionValue(o: DatabaseOption, raw: string): string {
  const v = raw.trim().toUpperCase()
  if (o.name === 'COMPATIBILITY_LEVEL') {
    if (!/^[1-9][0-9]{1,2}$/.test(v))
      throw new MssqlEngineError('invalid-value', 'A compatibility level is a number such as 150')
    return v
  }
  if (o.name === 'READ_ONLY') {
    if (v === '1' || v === 'ON' || v === 'READ_ONLY') return 'READ_ONLY'
    if (v === '0' || v === 'OFF' || v === 'READ_WRITE') return 'READ_WRITE'
  }
  if (o.bit === true) {
    if (v === '1' || v === 'ON') return 'ON'
    if (v === '0' || v === 'OFF') return 'OFF'
  }
  if (o.name === 'RECOVERY' && v === 'BULK-LOGGED') return 'BULK_LOGGED'
  if (o.values.includes(v)) return v
  throw new MssqlEngineError('invalid-value', `${o.name} takes ${o.values.join(', ')}`)
}

/** What sys.databases says, as the person reads it (ON/OFF for a bit). */
function shownOption(o: DatabaseOption, v: string | null): string {
  if (v === null) return ''
  if (o.name === 'READ_ONLY') return v === '1' ? 'READ_ONLY' : 'READ_WRITE'
  if (o.bit === true) return v === '0' ? 'OFF' : 'ON'
  return v
}

/** The statements of a database option; the database must be one the login can reach. */
export function databaseOptionSql(database: string, name: string, value: string): string[] {
  const o = optionOf(name)
  if (o === undefined)
    throw new MssqlEngineError('invalid-value', `${name} is not a database option this page sets`)
  const v = optionValue(o, value)
  const set =
    o.name === 'RECOVERY' || o.name === 'PAGE_VERIFY' || o.equals === true
      ? `${o.name}${o.equals === true ? ' = ' : ' '}${v}`
      : o.name === 'MULTI_USER' || o.name === 'READ_ONLY'
        ? v
        : `${o.name} ${v}`
  // changing these waits for every other connection; WITH ROLLBACK IMMEDIATE would end them, which
  // is the person's call to make in the console
  return [`ALTER DATABASE ${quoteName(database)} SET ${set}`]
}

export function configurationSql(name: string, value: string | null): string[] {
  if (value !== null && !/^-?[0-9]{1,19}$/.test(value.trim()))
    throw new MssqlEngineError('invalid-value', `${name} takes a whole number`)
  return [
    value === null
      ? `EXEC sys.sp_configure ${quoteConstant(name)}`
      : `EXEC sys.sp_configure ${quoteConstant(name)}, ${value.trim()}`,
    'RECONFIGURE',
  ]
}

export interface MssqlSettingsPort extends SettingsPort {
  set(s: Session, name: string, value: string, scope?: SettingScope): Promise<void>
  preview(s: Session, name: string, value: string | null, scope?: SettingScope): Promise<NativeQuery[]>
  stored(s: Session): Promise<StoredSetting[]>
}

export function createMssqlSettingsPort(): MssqlSettingsPort {
  async function configuration(s: Session, name: string) {
    const rows = await mssqlRecords(
      s,
      `${CONFIGURATIONS.replace('ORDER BY c.name', 'WHERE c.name = @p0')}`,
      [name],
      'settings',
    )
    const row = rows[0]
    if (row === undefined)
      throw new MssqlEngineError('not-found', `There is no configuration option "${name}"`)
    return row
  }

  async function statements(
    s: Session,
    name: string,
    value: string | null,
    scope?: SettingScope,
  ): Promise<string[]> {
    if (scope?.level === 'session')
      throw new MssqlEngineError('other', 'A session setting is set with SET in the SQL console')
    if (scope?.level === 'stored') {
      if (scope.account !== null)
        throw new MssqlEngineError('other', 'SQL Server stores options per database, not per login')
      if (scope.database === null)
        throw new MssqlEngineError('other', 'Name the database whose option is set')
      if (value === null)
        throw new MssqlEngineError(
          'other',
          'A database option has no default to go back to: set the value it should have',
        )
      return databaseOptionSql(scope.database, name, value)
    }
    const row = await configuration(s, name)
    if (row.is_advanced === '1' && row.show_advanced !== '1') {
      throw new MssqlEngineError(
        'other',
        `"${name}" is an advanced option: it can be changed while "show advanced options" is 1`,
      )
    }
    if (value === null)
      throw new MssqlEngineError(
        'other',
        'Set the value the option should have; SQL Server keeps no default to go back to',
      )
    const v = Number(value)
    if (row.minimum !== null && row.maximum !== null && (v < Number(row.minimum) || v > Number(row.maximum)))
      throw new MssqlEngineError(
        'invalid-value',
        `${name} takes a value from ${row.minimum} to ${row.maximum}`,
      )
    return configurationSql(row.name ?? name, value)
  }

  return {
    async list(s) {
      const rows = await mssqlRecords(s, CONFIGURATIONS, [], 'settings')
      return rows.map((r): SettingRow => {
        const pending = r.value !== r.value_in_use
        const advanced = r.is_advanced === '1'
        const notes = [
          r.description ?? '',
          `${r.minimum}–${r.maximum}`,
          r.is_dynamic === '1' ? '' : 'takes effect after a restart',
          pending ? `configured: ${r.value}, in use until then: ${r.value_in_use}` : '',
          advanced ? 'advanced option' : '',
        ].filter((n) => n !== '')
        return {
          name: r.name ?? '',
          value: r.value_in_use ?? null,
          editable: r.can_alter === '1' && (!advanced || r.show_advanced === '1'),
          description: notes.join('; '),
          docUrl: DOCS,
        }
      })
    },
    scopes: ['system', 'stored'],
    async preview(s, name, value, scope) {
      return (await statements(s, name, value, scope)).map((text) => ({ language: MSSQL_TSQL, text }))
    },
    async set(s, name, value, scope) {
      // ALTER DATABASE and RECONFIGURE are not taken inside a user transaction
      await mssqlRunAll(s, await statements(s, name, value, scope), 'settings', { atomic: false })
    },
    async reset(s, name, scope) {
      await mssqlRunAll(s, await statements(s, name, null, scope), 'settings', { atomic: false })
    },
    async reload(s) {
      await exec(s, 'RECONFIGURE', 'settings')
    },
    async stored(s) {
      const rows = await mssqlRecords(s, DATABASES, [], 'settings')
      const out: StoredSetting[] = []
      for (const r of rows) {
        for (const o of DATABASE_OPTIONS) {
          let v: string | null = r[o.name] ?? null
          if (o.name === 'ALLOW_SNAPSHOT_ISOLATION') v = v === '1' ? '1' : '0'
          out.push({ database: r.name ?? '', account: null, name: o.name, value: shownOption(o, v) })
        }
      }
      return out
    },
  }
}
