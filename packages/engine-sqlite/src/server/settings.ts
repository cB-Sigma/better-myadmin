/**
 * The settings of a database file (`engine.feature('settings')`, at the level of a database):
 * SQLite's PRAGMA values. Those kept in the file (journal mode, user_version, application_id,
 * auto_vacuum, page size) are changed here when the file is writable for the person; those that
 * hold for one connection only (synchronous, cache_size, foreign_keys, …) are shown with the value
 * a connection of this server has, and are set with PRAGMA on the SQL page, for its tab.
 */
import type { NativeQuery } from '@bettermyadmin/engine-api'
import type { Session, SettingRow, SettingScope, SettingsPort } from '@bettermyadmin/engine-api/server'
import { SQLITE_SQL } from '../descriptor/index.ts'
import { SqliteEngineError } from './errors.ts'
import type { SqlValue } from './protocol.ts'
import { type SqliteSession, sq } from './session.ts'

const DOC = 'https://www.sqlite.org/pragma.html#pragma_'

interface Pragma {
  name: string
  description: string
  /** Kept in the database file: changed here where the file is writable. */
  persistent: boolean
  category: 'File' | 'Connection' | 'Header'
  type: 'enum' | 'integer' | 'bool' | 'text'
  enumValues?: readonly string[]
  /** The values a number may take: inclusive. */
  range?: readonly [bigint, bigint]
  /** The change is only made by rebuilding the file: VACUUM runs after it. */
  vacuum?: boolean
  /** Shown as SQLite answers it: a number SQLite names by a word is shown by the word. */
  words?: readonly string[]
}

const INT32: readonly [bigint, bigint] = [-(2n ** 31n), 2n ** 31n - 1n]

const PRAGMAS: readonly Pragma[] = [
  {
    name: 'journal_mode',
    description:
      'How changes are made safe: a rollback journal (delete, truncate, persist) or a write-ahead log (wal), which lets readers go on while one connection writes.',
    persistent: true,
    category: 'File',
    type: 'enum',
    enumValues: ['delete', 'truncate', 'persist', 'wal'],
  },
  {
    name: 'auto_vacuum',
    description:
      'Whether the file gives back the pages freed by deletes: none, full (at every commit) or incremental (on PRAGMA incremental_vacuum). Changing it rebuilds the file (VACUUM).',
    persistent: true,
    category: 'File',
    type: 'enum',
    enumValues: ['none', 'full', 'incremental'],
    words: ['none', 'full', 'incremental'],
    vacuum: true,
  },
  {
    name: 'page_size',
    description:
      'The size of a page of the file, in bytes: a power of two from 512 to 65536. Changing it rebuilds the file (VACUUM); not in WAL mode.',
    persistent: true,
    category: 'File',
    type: 'enum',
    enumValues: ['512', '1024', '2048', '4096', '8192', '16384', '32768', '65536'],
    vacuum: true,
  },
  {
    name: 'user_version',
    description: 'A number the application keeps in the file, often the version of its schema.',
    persistent: true,
    category: 'Header',
    type: 'integer',
    range: INT32,
  },
  {
    name: 'application_id',
    description: 'A number that says which application the file belongs to.',
    persistent: true,
    category: 'Header',
    type: 'integer',
    range: INT32,
  },
  {
    name: 'encoding',
    description: 'The text encoding of the file; set before anything is stored.',
    persistent: false,
    category: 'Header',
    type: 'text',
  },
  {
    name: 'page_count',
    description: 'The pages of the file.',
    persistent: false,
    category: 'Header',
    type: 'integer',
  },
  {
    name: 'freelist_count',
    description: 'The pages of the file that are unused.',
    persistent: false,
    category: 'Header',
    type: 'integer',
  },
  {
    name: 'schema_version',
    description: 'Counts the changes of the schema.',
    persistent: false,
    category: 'Header',
    type: 'integer',
  },
  {
    name: 'synchronous',
    description: 'How often SQLite waits for the disk: off, normal, full or extra. Holds for one connection.',
    persistent: false,
    category: 'Connection',
    type: 'enum',
    words: ['off', 'normal', 'full', 'extra'],
  },
  {
    name: 'cache_size',
    description: 'The page cache of a connection: pages, or KiB when negative. Holds for one connection.',
    persistent: false,
    category: 'Connection',
    type: 'integer',
  },
  {
    name: 'foreign_keys',
    description: 'Foreign keys are enforced. Holds for one connection.',
    persistent: false,
    category: 'Connection',
    type: 'bool',
  },
  {
    name: 'busy_timeout',
    description: 'How long a connection waits for a lock, in milliseconds.',
    persistent: false,
    category: 'Connection',
    type: 'integer',
  },
  {
    name: 'temp_store',
    description: 'Where temporary tables and indexes are kept: default, file or memory.',
    persistent: false,
    category: 'Connection',
    type: 'enum',
    words: ['default', 'file', 'memory'],
  },
  {
    name: 'locking_mode',
    description: 'normal or exclusive. Holds for one connection.',
    persistent: false,
    category: 'Connection',
    type: 'text',
  },
  {
    name: 'wal_autocheckpoint',
    description: 'A checkpoint runs when the WAL holds this many pages.',
    persistent: false,
    category: 'Connection',
    type: 'integer',
  },
  {
    name: 'journal_size_limit',
    description: 'The size a journal or WAL is cut to after a transaction, in bytes (-1: no limit).',
    persistent: false,
    category: 'Connection',
    type: 'integer',
  },
  {
    name: 'mmap_size',
    description: 'Bytes of the file read through memory mapping.',
    persistent: false,
    category: 'Connection',
    type: 'integer',
  },
  {
    name: 'recursive_triggers',
    description: 'A trigger may fire itself.',
    persistent: false,
    category: 'Connection',
    type: 'bool',
  },
  {
    name: 'secure_delete',
    description: 'Deleted content is overwritten with zeros.',
    persistent: false,
    category: 'Connection',
    type: 'bool',
  },
  {
    name: 'trusted_schema',
    description: 'Views and triggers may call functions that have side effects (off here).',
    persistent: false,
    category: 'Connection',
    type: 'bool',
  },
  {
    name: 'cell_size_check',
    description: 'Pages are checked for corruption as they are read (on here).',
    persistent: false,
    category: 'Connection',
    type: 'bool',
  },
]

const byName = new Map(PRAGMAS.map((p) => [p.name, p]))

const shown = (p: Pragma, v: SqlValue | undefined): string | null => {
  if (v === undefined || v === null) return null
  if (p.words !== undefined && typeof v === 'bigint') return p.words[Number(v)] ?? String(v)
  if (p.type === 'bool' && typeof v === 'bigint') return v === 0n ? 'off' : 'on'
  return typeof v === 'string' ? v.toLowerCase() : String(v)
}

function file(session: Session): SqliteSession {
  const s = sq(session)
  if (s.database === null)
    throw new SqliteEngineError(
      'not-found',
      'A session of the server itself has no database file: its settings are of a database',
    )
  return s
}

/** The statements that set a PRAGMA of the file to a value; checked against what it takes. */
function statementsOf(
  s: SqliteSession,
  name: string,
  value: string | null,
  scope?: SettingScope,
): NativeQuery[] {
  if (scope !== undefined && scope.level !== 'system')
    throw new SqliteEngineError('other', 'A setting of a SQLite file is written to the file')
  const p = byName.get(name)
  if (p === undefined) throw new SqliteEngineError('not-found', `There is no setting "${name}" here`)
  if (!p.persistent)
    throw new SqliteEngineError(
      'permission',
      `${name} holds for one connection: set it with PRAGMA ${name} on the SQL page, for that tab`,
    )
  if (s.readOnly) throw new SqliteEngineError('permission', `"${s.database ?? ''}" is read-only for you`)
  if (value === null)
    throw new SqliteEngineError('other', `${name} has no default to go back to: give it a value`)
  const v = value.trim().toLowerCase()
  let literal: string
  if (p.type === 'enum') {
    if (!(p.enumValues ?? []).includes(v))
      throw new SqliteEngineError('invalid-value', `${name} is one of ${(p.enumValues ?? []).join(', ')}`)
    literal = v
  } else {
    if (!/^[+-]?\d{1,20}$/.test(v)) throw new SqliteEngineError('invalid-value', `${name} is a whole number`)
    const n = BigInt(v)
    if (p.range !== undefined && (n < p.range[0] || n > p.range[1]))
      throw new SqliteEngineError('invalid-value', `${name} is between ${p.range[0]} and ${p.range[1]}`)
    literal = String(n)
  }
  const q = (text: string): NativeQuery => ({ language: SQLITE_SQL, text })
  return [q(`PRAGMA main.${name} = ${literal}`), ...(p.vacuum === true ? [q('VACUUM main')] : [])]
}

export function createSqliteSettingsPort(): SettingsPort {
  return {
    level: 'database',
    scopes: ['system'],

    async list(session): Promise<SettingRow[]> {
      const s = file(session)
      const rows: SettingRow[] = []
      for (const p of PRAGMAS) {
        const r = await s.rows(`PRAGMA main.${p.name}`, [], 'settings')
        const row: SettingRow & Record<string, unknown> = {
          name: p.name,
          value: shown(p, r[0]?.[0]),
          editable: p.persistent && !s.readOnly,
          description: p.description,
          docUrl: `${DOC}${p.name}`,
          category: p.category,
          type: p.type,
          ...(p.enumValues !== undefined ? { enumValues: [...p.enumValues] } : {}),
          ...(p.range !== undefined ? { min: String(p.range[0]), max: String(p.range[1]) } : {}),
        }
        rows.push(row)
      }
      return rows
    },

    async preview(session, name, value, scope) {
      return statementsOf(file(session), name, value, scope)
    },

    async set(session, name, value, scope) {
      const s = file(session)
      const list = statementsOf(s, name, value, scope)
      if (s.conn.inTransaction)
        throw new SqliteEngineError('other', 'A setting of the file is not changed inside a transaction')
      for (const st of list) {
        for await (const item of s.execute(st, { label: 'settings' }))
          if (item.kind === 'error') throw new SqliteEngineError(item.error.kind, item.error.message)
      }
      // a journal mode SQLite could not take is answered with the mode it kept, not with an error
      if (name === 'journal_mode') {
        const [[now]] = (await s.rows('PRAGMA main.journal_mode', [], 'settings')) as [[SqlValue]]
        if (String(now).toLowerCase() !== value.trim().toLowerCase())
          throw new SqliteEngineError(
            'busy',
            `The journal mode stayed ${String(now)}: another connection may have the file open`,
          )
      }
    },
  }
}
