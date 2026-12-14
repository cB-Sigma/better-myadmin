/**
 * The server half of the SQL Server engine (`@bettermyadmin/engine-mssql`): the mandatory core of
 * docs/architecture/18-multi-engine.md over tedious, and the `sqlLanguage` port over
 * packages/mssql-sql. SQL logins only; the feature ports are the language, the object definitions,
 * the forms that change objects (`ddl`, `normalization`), export and import (`nativeDump`), the
 * administration ports (admin/), Agent jobs and sign-on provisioning.
 */
import { type Engine, type FeatureKey, defineEngine } from '@bettermyadmin/engine-api/server'
import { mssqlDescriptor } from '../descriptor/index.ts'
import { MSSQL_ADMIN_PORT_KEYS, createMssqlAdminPorts } from './admin/index.ts'
import { createMssqlJobsPort } from './admin/jobs.ts'
import { createMssqlLoginProvisioner } from './admin/provision.ts'
import { createMssqlCapabilityProbe } from './capabilities.ts'
import { createMssqlCatalog } from './catalog.ts'
import { MssqlConnector, type MssqlConnectorOptions } from './connector.ts'
import { createMssqlDataPort } from './data.ts'
import { createMssqlDdlPort } from './ddl/index.ts'
import { createMssqlDefinitionsPort } from './definitions.ts'
import { createMssqlNativeDumpPort } from './dump.ts'
import { createTsqlLanguagePort } from './language.ts'
import { createMssqlNormalizationPort } from './normalization.ts'
import { createMssqlTypeCatalog } from './types.ts'

/** The feature ports this build has. Capabilities that need a port are off without it. */
const PORTS: ReadonlySet<FeatureKey> = new Set([
  'queryLanguage',
  'sqlLanguage',
  'definitions',
  'ddl',
  'normalization',
  'nativeDump',
  ...MSSQL_ADMIN_PORT_KEYS,
  'provisioning',
  'jobs',
])

/** A SQL Server engine with its own connection pools. One per application. */
export function createMssqlEngine(opts: MssqlConnectorOptions = {}): Engine {
  return defineEngine({
    descriptor: mssqlDescriptor,
    connector: new MssqlConnector(opts),
    catalog: createMssqlCatalog(),
    data: createMssqlDataPort(),
    types: createMssqlTypeCatalog(),
    capabilities: createMssqlCapabilityProbe(PORTS),
    features: {
      sqlLanguage: createTsqlLanguagePort(),
      definitions: createMssqlDefinitionsPort(),
      nativeDump: createMssqlNativeDumpPort(),
      ddl: createMssqlDdlPort(),
      normalization: createMssqlNormalizationPort(),
      ...createMssqlAdminPorts(),
      provisioning: createMssqlLoginProvisioner(),
      jobs: createMssqlJobsPort(),
    },
  })
}

export * from '../descriptor/index.ts'
export { type ConnectionFacts, mssqlConnectionFacts, deriveMssqlCapabilities } from './capabilities.ts'
export {
  type Column,
  type Plan,
  SCHEMA_KINDS,
  aliasBase,
  createMssqlCatalog,
  nameParts,
  tablePlan,
  declaredType,
} from './catalog.ts'
export { type Param, type RunEvent, MssqlConn, tdsColumnMeta, realText, mssqlServerSettings } from './conn.ts'
export { MssqlConnector, type MssqlConnectorOptions } from './connector.ts'
export {
  MSSQL_OBJECT_KINDS,
  RELATION_RULES,
  createMssqlDdlPort,
  mssqlDefaultRelationName,
} from './ddl/index.ts'
export { createMssqlDefinitionsPort } from './definitions.ts'
export { createMssqlNormalizationPort } from './normalization.ts'
export {
  createMssqlNativeDumpPort,
  decodeText,
  dependencyOrder,
  mssqlDumpScope,
  dumpSettings,
  literalOf,
  mssqlCopyByDump,
  streamBatches,
  unicodeLiteral,
  valueExpression,
} from './dump.ts'
export { type DelimitedFormat, delimitedDefaults, readRecords, writeRecord } from './delimited.ts'
export * from './admin/activity.ts'
export * from './admin/settings.ts'
export * from './admin/accounts.ts'
export * from './admin/provision.ts'
export * from './admin/jobs.ts'
export { createMssqlExplainPort, type MssqlExplainPort } from './admin/explain.ts'
export { parseXml, planTree } from './admin/showplan.ts'
export { createMssqlMaintenancePort, type MssqlMaintenancePort } from './admin/maintenance.ts'
export {
  createMssqlStatusPort,
  STATEMENT_ORDERS as MSSQL_STATEMENT_ORDERS,
  type MssqlStatusPort,
} from './admin/status.ts'
export {
  RULES as MSSQL_ADVISOR_RULES,
  type AdvisorFacts as MssqlAdvisorFacts,
  evaluateMssql as evaluateMssqlAdvisor,
} from './admin/advisor.ts'
export {
  EXACT_COUNT_LIMIT,
  compileMssqlChange,
  createMssqlDataPort,
  decodeRecordId,
  idOf,
  mssqlInsertForm,
} from './data.ts'
export {
  MssqlEngineError,
  type ServerMessage,
  fromServerMessage,
  kindOfNumber,
  normaliseMssqlError,
} from './errors.ts'
export { type FilterColumn, MssqlParams, bindAs, compileMssqlFilter, paramOf } from './filter.ts'
export { createTsqlLanguagePort } from './language.ts'
export { MssqlSession, ms, paramOfCell } from './session.ts'
export {
  TYPE_GROUPS,
  type TypeSpec,
  UNARY_FUNCTIONS,
  VALUE_FUNCTIONS,
  baseName,
  createMssqlTypeCatalog,
  specOf,
  typeInfo,
} from './types.ts'
export {
  IDENTITY_QUERY,
  MIN_VERSION,
  SUPPORTED_FROM,
  atLeastMajor,
  mssqlIdentityOf,
  releaseName,
  mssqlVersionInt,
} from './version.ts'
