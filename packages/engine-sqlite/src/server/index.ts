/**
 * The server half of the SQLite engine (`@bettermyadmin/engine-sqlite`): the mandatory core of
 * docs/architecture/18-multi-engine.md over Node's own SQLite (`node:sqlite`), and the
 * `sqlLanguage`, `definitions` and `explain` ports over packages/sqlite-sql. A server is a set of database
 * files its configuration names (files.ts); every connection is a process of its own (conn.ts).
 */
import { type Engine, type FeatureKey, defineEngine } from '@bettermyadmin/engine-api/server'
import { sqliteDescriptor } from '../descriptor/index.ts'
import { createSqliteCapabilityProbe } from './capabilities.ts'
import { createSqliteCatalog } from './catalog.ts'
import { SqliteConnector, type SqliteConnectorOptions } from './connector.ts'
import { createSqliteDataPort } from './data.ts'
import { createSqliteDdlPort } from './ddl/index.ts'
import { createSqliteDefinitionsPort } from './definitions.ts'
import { createSqliteDumpPort } from './dump.ts'
import { createSqliteExplainPort } from './explain.ts'
import { createSqliteLanguagePort } from './language.ts'
import { createSqliteMaintenancePort } from './maintenance.ts'
import { createSqliteNormalizationPort } from './normalization.ts'
import { createSqliteSettingsPort } from './settings.ts'
import { createSqliteTypeCatalog } from './types.ts'

/** The feature ports this build has. Capabilities that need a port are off without it. */
const PORTS: ReadonlySet<FeatureKey> = new Set([
  'queryLanguage',
  'sqlLanguage',
  'definitions',
  'nativeDump',
  'maintenance',
  'settings',
  'ddl',
  'normalization',
  'explain',
])

/** A SQLite engine with its own connection processes. One per application. */
export function createSqliteEngine(opts: SqliteConnectorOptions = {}): Engine {
  return defineEngine({
    descriptor: sqliteDescriptor,
    connector: new SqliteConnector(opts),
    catalog: createSqliteCatalog(),
    data: createSqliteDataPort(),
    types: createSqliteTypeCatalog(),
    capabilities: createSqliteCapabilityProbe(PORTS),
    features: {
      sqlLanguage: createSqliteLanguagePort(),
      definitions: createSqliteDefinitionsPort(),
      nativeDump: createSqliteDumpPort(),
      maintenance: createSqliteMaintenancePort(),
      settings: createSqliteSettingsPort(),
      ddl: createSqliteDdlPort(),
      normalization: createSqliteNormalizationPort(),
      explain: createSqliteExplainPort(),
    },
  })
}

export * from '../descriptor/index.ts'
export { type ConnectionFacts, deriveSqliteCapabilities } from './capabilities.ts'
export {
  type Column,
  type Identity,
  type Plan,
  createSqliteCatalog,
  sqliteFieldOf,
  sqliteRefParts,
  schemasOf,
  sqliteTablePlan,
} from './catalog.ts'
export { MIN_NODE, type QueryResult, type RunEvent, SqliteConn, nodeIsRecentEnough } from './conn.ts'
export {
  SqliteConnector,
  type SqliteConnectorOptions,
  type SqliteServerSettings,
  sqliteIdentity,
  sqliteServerSettings,
} from './connector.ts'
export {
  compileSqliteChange,
  createSqliteDataPort,
  decodeSqliteRecordId,
  sqliteIdOf,
  sqliteInsertForm,
} from './data.ts'
export { createSqliteDefinitionsPort } from './definitions.ts'
export { createSqliteDumpPort, sqliteLiteral } from './dump.ts'
export { createSqliteExplainPort, sqlitePlanText, sqlitePlanTree } from './explain.ts'
export { CsvError, type CsvDialect, csvField, readCsv } from './csv.ts'
export { createSqliteDdlPort } from './ddl/index.ts'
export { createSqliteNormalizationPort, sqliteKeyParts } from './normalization.ts'
export {
  SqliteEngineError,
  errorOfFileRule,
  errorOfReply,
  kindOfSqliteError,
  normaliseSqliteError,
} from './errors.ts'
export {
  type AllowRule,
  DEFAULT_EXTENSIONS,
  type DatabaseFile,
  type DirectoryRule,
  type FileRule,
  FileRuleError,
  type FilePerson,
  type FileSettings,
  allowedBy,
  listDatabaseFiles,
  readFileSettings,
  readOnlyUri,
  resolveDatabase,
  rulesForPerson,
  sameFile,
} from './files.ts'
export { type FilterColumn, SqliteParams, compileSqliteFilter } from './filter.ts'
export { createSqliteLanguagePort } from './language.ts'
export { createSqliteMaintenancePort } from './maintenance.ts'
export { createSqliteSettingsPort } from './settings.ts'
export type { ColumnInfo, SqlValue } from './protocol.ts'
export { type ResultColumn, SqliteSession, resultColumns, sq } from './session.ts'
export {
  type Affinity,
  type StorageClass,
  TYPE_GROUPS,
  type TypeSpec,
  UNARY_FUNCTIONS,
  VALUE_FUNCTIONS,
  affinityOf,
  sqliteBaseName,
  createSqliteTypeCatalog,
  sqliteSpecOf,
  specOfValues,
  sqliteTypeInfo,
} from './types.ts'
export { bindOf, cellOf, classOf, sqliteRealText } from './values.ts'
