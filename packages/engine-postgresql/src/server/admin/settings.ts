/**
 * Configuration parameters (`engine.feature('settings')`): `pg_settings`, ALTER SYSTEM, SET, and
 * the values stored per database and per role. A role without `pg_read_all_settings` does not see
 * the parameters the server keeps for superusers; it sees the rest.
 */
import type { Session, SettingRow, SettingScope, SettingsPort } from '@bettermyadmin/engine-api/server'
import { PG_SQL } from '../../descriptor/index.ts'
import { PgEngineError } from '../errors.ts'
import { pg } from '../session.ts'
import { atLeast, major } from '../version.ts'
import { type ScopedSetting, parameterName, parameterValue, scopedSettingSql } from './role-sql.ts'
import { isTrue, parseTextArray, run } from './run.ts'

/** When a change of a parameter takes effect (`pg_settings.context`). */
export type SettingContext =
  | 'internal'
  | 'postmaster'
  | 'sighup'
  | 'superuser-backend'
  | 'backend'
  | 'superuser'
  | 'user'

export interface PgSettingRow extends SettingRow {
  /** The value in effect in this session, without its unit. */
  value: string | null
  unit: string | null
  category: string
  context: SettingContext
  /** 'bool', 'enum', 'integer', 'real' or 'string'. */
  type: string
  /** Where the value in effect comes from: 'default', 'configuration file', 'database', 'session', … */
  source: string
  min: string | null
  max: string | null
  enumValues: string[] | null
  bootValue: string | null
  resetValue: string | null
  /** Changed in the configuration and waiting for a restart. */
  pendingRestart: boolean
  /** A change with ALTER SYSTEM needs a restart, not only a reload. */
  needsRestart: boolean
  /** The connected role may change it with SET in its session. */
  sessionEditable: boolean
}

export interface StoredSetting {
  /** Null: for every database. */
  database: string | null
  /** Null: for every role. */
  role: string | null
  /** The same, under the neutral name. */
  account: string | null
  name: string
  value: string
}

export interface PgSettingsPort extends Required<Omit<SettingsPort, 'level'>> {
  list(s: Session): Promise<PgSettingRow[]>
  /**
   * Scope 'system' (the default): ALTER SYSTEM and, unless the parameter needs a restart, a reload.
   * 'session': SET. 'stored': ALTER DATABASE … SET or ALTER ROLE … [IN DATABASE …] SET.
   */
  set(s: Session, name: string, value: string, scope?: SettingScope): Promise<void>
  /** The same scopes: ALTER SYSTEM RESET and a reload, RESET, or the stored value removed. */
  reset(s: Session, name: string, scope?: SettingScope): Promise<void>
  /** The statements of the 'system' scope, as text. */
  previewSystem(s: Session, name: string, value: string | null): Promise<string[]>
  /** SET in this session only. */
  setSession(s: Session, name: string, value: string | null): Promise<void>
  reload(s: Session): Promise<void>
  /** The values stored with ALTER DATABASE … SET and ALTER ROLE … SET. */
  stored(s: Session): Promise<StoredSetting[]>
  previewStored(s: Session, change: ScopedSetting): Promise<string[]>
  applyStored(s: Session, change: ScopedSetting): Promise<void>
}

/** ALTER SYSTEM per parameter can be granted from 15; before, only a superuser may. */
const listSql = (v15: boolean) => `
SELECT s.name, s.setting, s.unit, s.category, s.short_desc, s.extra_desc, s.context, s.vartype,
       s.source, s.min_val, s.max_val, s.enumvals, s.boot_val, s.reset_val, s.pending_restart,
       s.context <> 'internal' AND (me.rolsuper${v15 ? " OR pg_catalog.has_parameter_privilege(s.name, 'ALTER SYSTEM')" : ''}),
       s.context = 'user' OR (s.context = 'superuser' AND (me.rolsuper${v15 ? " OR pg_catalog.has_parameter_privilege(s.name, 'SET')" : ''}))
  FROM pg_catalog.pg_settings s,
       (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER) me
 ORDER BY s.name`

const ONE = 'SELECT s.context FROM pg_catalog.pg_settings s WHERE s.name = pg_catalog.lower($1)'

function wrap<T>(fn: () => T): T {
  try {
    return fn()
  } catch (e) {
    if (e instanceof RangeError) throw new PgEngineError('other', e.message)
    throw e
  }
}

async function contextOf(s: Session, name: string): Promise<SettingContext> {
  const ctx = (await run(s, ONE, [name], 'settings')).rows[0]?.[0]
  if (ctx == null) {
    throw new PgEngineError('not-found', `There is no configuration parameter "${name}"`, {
      sqlState: '42704',
    })
  }
  return ctx as SettingContext
}

/** ALTER SYSTEM cannot run in a transaction block: each statement goes alone. */
async function systemStatements(s: Session, name: string, value: string | null): Promise<string[]> {
  const context = await contextOf(s, name)
  if (context === 'internal') {
    throw new PgEngineError(
      'other',
      `The parameter "${name}" is fixed when the server is built or initialised`,
    )
  }
  const alter = wrap(() =>
    value === null
      ? `ALTER SYSTEM RESET ${parameterName(name)}`
      : `ALTER SYSTEM SET ${parameterName(name)} TO ${parameterValue(name, value)}`,
  )
  return context === 'postmaster' ? [alter] : [alter, 'SELECT pg_catalog.pg_reload_conf()']
}

export function createSettingsPort(): PgSettingsPort {
  async function alterSystem(session: Session, name: string, value: string | null): Promise<void> {
    const s = pg(session)
    if (s.txStatus !== 'I') {
      throw new PgEngineError('other', 'ALTER SYSTEM cannot run inside a transaction block')
    }
    for (const text of await systemStatements(s, name, value)) await run(s, text, [], 'settings')
  }

  const sessionStatement = (name: string, value: string | null): string =>
    wrap(() =>
      value === null
        ? `RESET ${parameterName(name)}`
        : `SET ${parameterName(name)} TO ${parameterValue(name, value)}`,
    )

  async function setSession(s: Session, name: string, value: string | null): Promise<void> {
    const context = await contextOf(s, name)
    if (context !== 'user' && context !== 'superuser') {
      throw new PgEngineError('other', `The parameter "${name}" cannot be changed in a running session`)
    }
    await run(s, sessionStatement(name, value), [], 'settings')
  }

  const storedChange = (
    name: string,
    value: string | null,
    scope: Extract<SettingScope, { level: 'stored' }>,
  ): ScopedSetting => ({
    name,
    value,
    ...(scope.account !== null ? { role: scope.account } : {}),
    ...(scope.database !== null ? { database: scope.database } : {}),
  })

  async function write(s: Session, name: string, value: string | null, scope?: SettingScope): Promise<void> {
    if (scope === undefined || scope.level === 'system') return alterSystem(s, name, value)
    if (scope.level === 'session') return setSession(s, name, value)
    for (const text of wrap(() => scopedSettingSql(storedChange(name, value, scope)))) {
      await run(s, text, [], 'settings')
    }
  }

  return {
    async list(session) {
      const s = pg(session)
      const rows = (await run(s, listSql(atLeast(s.identity, major(15))), [], 'settings')).rows
      return rows.map((r): PgSettingRow => {
        const description = [r[4], r[5]].filter((d) => d != null && d !== '').join(' ')
        return {
          name: r[0] as string,
          value: r[1] ?? null,
          editable: isTrue(r[15]),
          ...(description !== '' ? { description } : {}),
          docUrl: 'https://www.postgresql.org/docs/current/runtime-config.html',
          unit: r[2] ?? null,
          category: r[3] ?? '',
          context: r[6] as SettingContext,
          type: r[7] ?? '',
          source: r[8] ?? '',
          min: r[9] ?? null,
          max: r[10] ?? null,
          enumValues: r[11] == null ? null : (parseTextArray(r[11]) as string[]),
          bootValue: r[12] ?? null,
          resetValue: r[13] ?? null,
          pendingRestart: isTrue(r[14]),
          needsRestart: r[6] === 'postmaster',
          sessionEditable: isTrue(r[16]),
        }
      })
    },

    scopes: ['system', 'session', 'stored'],
    set: (s, name, value, scope) => write(s, name, value, scope),
    reset: (s, name, scope) => write(s, name, null, scope),
    previewSystem: (s, name, value) => systemStatements(s, name, value),
    async preview(s, name, value, scope) {
      const texts =
        scope === undefined || scope.level === 'system'
          ? await systemStatements(s, name, value)
          : scope.level === 'session'
            ? [sessionStatement(name, value)]
            : wrap(() => scopedSettingSql(storedChange(name, value, scope)))
      return texts.map((text) => ({ language: PG_SQL, text }))
    },

    setSession,

    async reload(s) {
      await run(s, 'SELECT pg_catalog.pg_reload_conf()', [], 'settings')
    },

    async stored(s) {
      const rows = (
        await run(
          s,
          `SELECT d.datname, r.rolname, s.setconfig
             FROM pg_catalog.pg_db_role_setting s
             LEFT JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase
             LEFT JOIN pg_catalog.pg_roles r ON r.oid = s.setrole
            ORDER BY 1 NULLS FIRST, 2 NULLS FIRST`,
          [],
          'settings',
        )
      ).rows
      const out: StoredSetting[] = []
      for (const r of rows) {
        for (const item of parseTextArray(r[2] ?? null)) {
          if (item === null) continue
          const eq = item.indexOf('=')
          out.push({
            database: r[0] ?? null,
            role: r[1] ?? null,
            account: r[1] ?? null,
            name: eq === -1 ? item : item.slice(0, eq),
            value: eq === -1 ? '' : item.slice(eq + 1),
          })
        }
      }
      return out
    },

    previewStored: async (_s, change) => wrap(() => scopedSettingSql(change)),

    async applyStored(s, change) {
      for (const text of wrap(() => scopedSettingSql(change))) await run(s, text, [], 'settings')
    },
  }
}
