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
  // (packages/config): the engine reads them by name. Its own are the two that say where the
  // server's RSA public key comes from (server/connection/public-key.ts)
  connectionSettings: [
    {
      name: 'server_public_key',
      type: 'string' as const,
      default: '',
      doc: "A file with the server's RSA public key (PEM), for accounts of the caching_sha2_password or sha256_password plugin on a connection without TLS: the password is encrypted with it, and the server is not asked for its key.",
    },
    {
      name: 'allow_public_key_retrieval',
      type: 'boolean' as const,
      default: true,
      doc: "On a connection without TLS and without server_public_key, ask the server for its RSA public key when the login needs it. The answer cannot be verified: someone in the path of the connection can give a key of their own and read the password. false refuses, and such a login fails until TLS or the server's key is configured.",
    },
  ],
  languages: [{ id: MYSQL_SQL, label: 'SQL', editor: 'sql-mysql' as const }],
  staticCapabilities: MYSQL_STATIC_CAPABILITIES,
  quoteIdentifier: (name: string) => backquote(name),
})
