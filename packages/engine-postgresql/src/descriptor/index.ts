import type { CapabilityKey, EngineDescriptor } from '@bettermyadmin/engine-api'
import { quoteIdent } from '@bettermyadmin/pg-sql'

/**
 * The browser-safe half of the PostgreSQL engine (`@bettermyadmin/engine-postgresql/descriptor`):
 * the descriptor and what a client-side preview needs beside packages/pg-sql, which has the quoting.
 * No driver, no Node API.
 */
export { likeEscape } from '../like.ts'

/** The query language id of this engine. */
export const PG_SQL = 'sql:postgresql'

/** Kinds Browse can open: relations that hold or produce rows. */
export const PG_CONTAINER_KINDS = ['table', 'view', 'matview', 'foreign-table'] as const

/**
 * What is true of the engine before any connection exists. Only what this package implements is
 * listed: a key is switched on together with the port that serves it.
 */
export const PG_STATIC_CAPABILITIES: readonly CapabilityKey[] = [
  'schemas',
  'query.native',
  'query.sql',
  'query.multi',
  'query.cancel',
  'query.session',
  'query.transactionStatus',
  'query.readOnly',
  'query.defaultSchema',
  'ddl.transactional',
  'transactions',
  'edit.rows',
  'edit.keyless',
  'edit.unset',
  'edit.returning',
  'edit.findReplace',
  'edit.findReplaceRegex',
  'filter.raw',
  'filter.text',
  'count.exact',
  'count.estimate',
  'paging.offset',
  'objects.view',
  'objects.matview',
  'objects.routine',
  'objects.trigger',
  'objects.sequence',
  'objects.type',
  'objects.partition',
  'objects.index',
  'objects.foreignKey',
  'objects.foreignTable',
]

export const postgresqlDescriptor: EngineDescriptor = {
  id: 'postgresql',
  label: 'PostgreSQL',
  namespaces: ['database', 'schema'],
  containers: PG_CONTAINER_KINDS,
  searchKinds: ['sequence', 'function', 'procedure', 'type'],
  defaultPort: 5432,
  rootAccounts: ['postgres'],
  connectionSettings: [
    {
      name: 'maintenance_db',
      type: 'string',
      default: 'postgres',
      doc: 'The database server-wide pages connect to (roles, databases and settings are shared by all databases).',
    },
    {
      name: 'ssl_mode',
      type: 'enum',
      values: ['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full'],
      default: 'prefer',
      doc: "When to use TLS and what to verify, as libpq's sslmode.",
    },
    {
      name: 'application_name',
      type: 'string',
      default: 'BetterMyAdmin',
      doc: "Shown in pg_stat_activity and in the server log for this application's connections.",
    },
    {
      name: 'show_system_schemas',
      type: 'boolean',
      default: false,
      doc: 'List pg_catalog, information_schema and the pg_toast and pg_temp schemas in the tree.',
    },
    {
      name: 'show_inaccessible',
      type: 'boolean',
      default: false,
      doc: 'List also the databases, schemas and objects the signed-in role has no privilege on.',
    },
  ],
  languages: [{ id: PG_SQL, label: 'SQL', editor: 'sql-postgresql' }],
  staticCapabilities: PG_STATIC_CAPABILITIES,
  // quoted only when the name needs it, as the server prints names; a preview, not a statement
  quoteIdentifier: quoteIdent,
}
