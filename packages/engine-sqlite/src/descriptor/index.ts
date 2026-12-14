import type { CapabilityKey, EngineDescriptor } from '@bettermyadmin/engine-api'
import { quoteSqliteName } from '@bettermyadmin/sqlite-sql'

/**
 * The browser-safe half of the SQLite engine (`@bettermyadmin/engine-sqlite/descriptor`): the
 * descriptor and what a client-side preview needs beside packages/sqlite-sql, which has the
 * quoting. No driver, no Node API.
 */

export const SQLITE_ENGINE_ID = 'sqlite'

/** The query language id of this engine: SQLite's SQL, run a statement at a time. */
export const SQLITE_SQL = 'sql:sqlite'

/** Kinds Browse can open. */
export const SQLITE_CONTAINER_KINDS = ['table', 'view'] as const

/** The file name endings a directory rule lists when it names none. */
export const SQLITE_DEFAULT_EXTENSIONS = '.db .sqlite .sqlite3 .db3'

/**
 * The storage classes a value can have beside the one its column's type would give it
 * (`TypeInfo.valueTags`): the tags of the cells that say so.
 */
export const SQLITE_VALUE_TAGS = ['integer', 'real', 'text'] as const

/**
 * What a column takes beside what its declared type makes of a value (`ColumnMeta.valueKinds`):
 * every storage class, in any column that is not bound to its type by a STRICT table.
 */
export const SQLITE_VALUE_KINDS = { tags: SQLITE_VALUE_TAGS, bytes: 'blob' } as const

/**
 * What is true of the engine before any connection exists. Only what this package implements is
 * listed: a key is switched on together with the port that serves it.
 */
export const SQLITE_STATIC_CAPABILITIES: readonly CapabilityKey[] = [
  'schemas',
  'query.native',
  'query.sql',
  'query.multi',
  'query.cancel',
  'query.session',
  'query.transactionStatus',
  'query.readOnly',
  'ddl.transactional',
  'transactions',
  'edit.rows',
  'edit.keyless',
  'edit.returning',
  'edit.findReplace',
  'edit.findReplaceRegex',
  'filter.raw',
  'filter.text',
  'count.exact',
  'paging.offset',
  'objects.view',
  'objects.trigger',
  'objects.index',
  'objects.foreignKey',
  'structure.definitions',
  'export.nativeDump',
  'export.bulk',
  'export.file',
  'import.nativeDump',
  'import.bulk',
  'maintenance',
  'settings',
  'settings.write',
  'structure.create',
  'structure.alter',
  'structure.rename',
  'structure.duplicate',
  'structure.empty',
  'structure.normalize',
  'ddl.preview',
]

export const sqliteDescriptor: EngineDescriptor = {
  id: SQLITE_ENGINE_ID,
  label: 'SQLite',
  // a database is a file; its schemas are `main`, `temp` and what the connection attached
  namespaces: ['database', 'schema'],
  containers: SQLITE_CONTAINER_KINDS,
  // files of the machine the application runs on: nothing listens
  defaultPort: 0,
  authentication: 'none',
  // a statement inside one step of SQLite ends only with the connection's process
  cancel: 'session',
  connectionSettings: [
    {
      name: 'sqlite_files',
      type: 'list',
      default: [],
      doc: 'Database files this server offers, one record each. Nothing else can be opened: the browser names a database by the name listed here, never by a path. Its `allow` block names who may open it and who may change it (`open`, `write`: user names, e-mail addresses, `group:<name>`, `*`); without one everyone signed in may open it and nobody may change it, and a person it does not name does not see it.',
      item: [
        {
          name: 'path',
          type: 'string',
          default: '',
          doc: 'The absolute path of the file. The file itself must not be a symbolic link.',
        },
        {
          name: 'name',
          type: 'string',
          default: '',
          doc: 'The name the database is listed under; the file name when empty.',
        },
        {
          name: 'read_only',
          type: 'boolean',
          default: true,
          doc: 'Open the file read-only, whatever the file system would allow. On unless set to false: writing is granted, never assumed, and only to the people `allow.write` names.',
        },
      ],
    },
    {
      name: 'sqlite_directories',
      type: 'list',
      default: [],
      doc: 'Directories whose database files this server offers, one record each. A file is offered when its name ends in one of the extensions; symbolic links are never followed. Its `allow` block names who may open it and who may change it (`open`, `write`: user names, e-mail addresses, `group:<name>`, `*`); without one everyone signed in may open it and nobody may change it, and a person it does not name does not see it.',
      item: [
        { name: 'path', type: 'string', default: '', doc: 'The absolute path of the directory.' },
        {
          name: 'name',
          type: 'string',
          default: '',
          doc: 'A prefix for the names of its databases (`prefix/file.db`); none when empty.',
        },
        {
          name: 'extensions',
          type: 'string',
          default: SQLITE_DEFAULT_EXTENSIONS,
          doc: 'The file name endings that make a file a database, separated by spaces.',
        },
        {
          name: 'recursive',
          type: 'boolean',
          default: false,
          doc: 'Also offer the files of the directories below it.',
        },
        {
          name: 'read_only',
          type: 'boolean',
          default: true,
          doc: 'Open every file of the directory read-only. On unless set to false: writing is granted, never assumed, and only to the people `allow.write` names.',
        },
      ],
    },
    {
      name: 'busy_timeout',
      type: 'integer',
      default: 5000,
      doc: 'How long a statement waits for a lock another connection holds before it fails as busy, in milliseconds.',
    },
    {
      name: 'foreign_keys',
      type: 'boolean',
      default: true,
      doc: 'Enforce foreign key constraints on the connections of this server (PRAGMA foreign_keys).',
    },
    {
      name: 'double_quoted_strings',
      type: 'boolean',
      default: false,
      doc: 'Read a double-quoted name that is no column as a string, as old SQLite schemas expect. Off, such a name is an error.',
    },
    {
      name: 'show_system_objects',
      type: 'boolean',
      default: false,
      doc: "List SQLite's own tables (sqlite_sequence, sqlite_stat1), the shadow tables of virtual tables and an empty temp schema in the tree.",
    },
  ],
  languages: [{ id: SQLITE_SQL, label: 'SQL', editor: 'sql-sqlite' }],
  staticCapabilities: SQLITE_STATIC_CAPABILITIES,
  quoteIdentifier: quoteSqliteName,
}
