import type { CapabilityKey, EngineDescriptor } from '@bettermyadmin/engine-api'
import { backquote } from '@bettermyadmin/sql-gen'

/**
 * The browser-safe half of the MySQL-family engine (docs/architecture/18-multi-engine.md#where-the-code-lives).
 * MariaDB and Percona Server are flavours of this engine, not engines of their own.
 */
export const MYSQL_ENGINE_ID = 'mysql'

/** The one query language of the engine. */
export const MYSQL_SQL = 'sql:mysql'

/** What is true of every MySQL-family server, before a connection exists. */
export const MYSQL_STATIC_CAPABILITIES: readonly CapabilityKey[] = [
  'structure.create',
  'structure.alter',
  'structure.rename',
  'structure.comments',
  'ddl.preview',
  'query.native',
  'query.sql',
  'query.multi',
  'query.cancel',
  'query.explain',
  'query.format',
  'query.lint',
  'edit.rows',
  'edit.keyless',
  'filter.raw',
  'filter.text',
  'count.exact',
  'count.estimate',
  'paging.offset',
  'transactions',
  'objects.view',
  'objects.routine',
  'objects.trigger',
  'objects.partition',
  'objects.index',
  'objects.foreignKey',
  'accounts.hosts',
  'accounts.changeOwnPassword',
  'activity.cancel',
  'activity.terminate',
  'settings.write',
  'status.advisor',
  'replication',
  'binlog',
  'storageEngines',
  'charsets',
  'plugins',
  'maintenance',
  'export.nativeDump',
  'import.nativeDump',
  'import.bulk',
  'metadata.pmadb',
  'metadata.tracking',
  'metadata.centralColumns',
  'metadata.designer',
]

export const mysqlDescriptor: EngineDescriptor = Object.freeze({
  id: MYSQL_ENGINE_ID,
  label: 'MySQL',
  namespaces: ['database'] as const,
  containers: ['table', 'view'] as const,
  searchKinds: ['function', 'procedure', 'event'] as const,
  defaultPort: 3306,
  rootAccounts: ['root'],
  // host, port, socket, ssl*, compress and the rest are phpMyAdmin's own Servers[i] directives
  // (packages/config): the engine reads them by name and declares no extra ones
  connectionSettings: [],
  languages: [{ id: MYSQL_SQL, label: 'SQL', editor: 'sql-mysql' as const }],
  staticCapabilities: MYSQL_STATIC_CAPABILITIES,
  quoteIdentifier: (name: string) => backquote(name),
})
