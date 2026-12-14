import type { CapabilityKey, EngineDescriptor } from '@bettermyadmin/engine-api'
import { quoteName } from '@bettermyadmin/mssql-sql'

/**
 * The browser-safe half of the SQL Server engine (`@bettermyadmin/engine-mssql/descriptor`): the
 * descriptor and what a client-side preview needs beside packages/mssql-sql, which has the
 * quoting. No driver, no Node API.
 */

export const MSSQL_ENGINE_ID = 'mssql'

/** The query language id of this engine: Transact-SQL, run a batch at a time. */
export const MSSQL_TSQL = 'sql:mssql'

/** Kinds Browse can open. A synonym is listed with the object it stands for as its target. */
export const MSSQL_CONTAINER_KINDS = ['table', 'view'] as const

/**
 * What is true of the engine before any connection exists. Only what this package implements is
 * listed: a key is switched on together with the port that serves it.
 */
export const MSSQL_STATIC_CAPABILITIES: readonly CapabilityKey[] = [
  'schemas',
  'query.native',
  'query.sql',
  'query.multi',
  'query.cancel',
  'query.session',
  'query.transactionStatus',
  'query.messages',
  'ddl.transactional',
  'transactions',
  'edit.rows',
  'edit.keyless',
  'edit.returning',
  'edit.explicitIdentity',
  'edit.version',
  'edit.findReplace',
  'filter.raw',
  'filter.text',
  'count.exact',
  'count.estimate',
  'paging.offset',
  'objects.view',
  'objects.routine',
  'objects.trigger',
  'objects.type',
  'objects.index',
  'objects.foreignKey',
  'objects.synonym',
  'objects.sequence',
  'structure.definitions',
  'export.nativeDump',
  'export.globals',
  'import.nativeDump',
  'export.bulk',
  'import.bulk',
  'structure.create',
  'structure.alter',
  'structure.rename',
  'structure.comments',
  'structure.duplicate',
  'structure.empty',
  'structure.normalize',
  'ddl.preview',
]

export const mssqlDescriptor: EngineDescriptor = {
  id: MSSQL_ENGINE_ID,
  label: 'SQL Server',
  namespaces: ['database', 'schema'],
  containers: MSSQL_CONTAINER_KINDS,
  searchKinds: ['procedure', 'function', 'trigger', 'sequence', 'synonym', 'type'],
  defaultPort: 1433,
  rootAccounts: ['sa'],
  connectionSettings: [
    {
      name: 'default_database',
      type: 'string',
      default: 'master',
      doc: 'The database server-wide pages connect to (logins, databases and settings are read from it).',
    },
    {
      name: 'encrypt',
      type: 'enum',
      values: ['strict', 'mandatory', 'optional'],
      default: 'mandatory',
      doc: "Encryption of the connection: 'mandatory' encrypts everything after the first packet, 'strict' is TLS from the first byte (TDS 8.0, SQL Server 2022 and later, the certificate is always verified), 'optional' encrypts the sign-in only.",
    },
    {
      name: 'trust_server_certificate',
      type: 'boolean',
      default: false,
      doc: "Accept the server's certificate without verifying it (a self-signed one). The connection is encrypted but the server is not authenticated; ignored with encrypt 'strict'.",
    },
    {
      name: 'ssl_ca',
      type: 'string',
      default: '',
      doc: "A file with the certificate authority (or the server's own certificate) to verify the server against, when it is not signed by one the system trusts.",
    },
    {
      name: 'host_name_in_certificate',
      type: 'string',
      default: '',
      doc: 'The name the certificate is issued to, when it is not the host connected to.',
    },
    {
      name: 'application_name',
      type: 'string',
      default: 'BetterMyAdmin',
      doc: "Shown in sys.dm_exec_sessions for this application's connections.",
    },
    {
      name: 'show_system_objects',
      type: 'boolean',
      default: false,
      doc: 'List the sys and INFORMATION_SCHEMA schemas and the objects the server ships in the tree.',
    },
  ],
  languages: [{ id: MSSQL_TSQL, label: 'T-SQL', editor: 'sql-mssql' }],
  staticCapabilities: MSSQL_STATIC_CAPABILITIES,
  quoteIdentifier: quoteName,
}
