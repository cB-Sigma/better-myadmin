/**
 * The server half of the PostgreSQL engine (`@bettermyadmin/engine-postgresql`): the mandatory core
 * of docs/architecture/18-multi-engine.md over node-postgres, and the `sqlLanguage` port over
 * packages/pg-sql. The administration ports are in ./admin. The DDL and dump ports are absent:
 * `engine.feature(key)` is null for each until it is written.
 */
import { type Engine, type FeatureKey, defineEngine } from '@bettermyadmin/engine-api/server'
import { postgresqlDescriptor } from '../descriptor/index.ts'
import { ADMIN_PORT_KEYS, createAdminPorts } from './admin/index.ts'
import { createCapabilityProbe } from './capabilities.ts'
import { createCatalog } from './catalog.ts'
import { PgConnector, type PgConnectorOptions } from './connector.ts'
import { createDataPort } from './data.ts'
import { createSqlLanguagePort } from './language.ts'
import { createLoginProvisioner } from './provision.ts'
import { createTypeCatalog } from './types.ts'

/** The feature ports this build has. Capabilities that need a port are off without it. */
const PORTS: ReadonlySet<FeatureKey> = new Set(['sqlLanguage', 'provisioning', ...ADMIN_PORT_KEYS])

/** A PostgreSQL engine with its own connection pools. One per application. */
export function createPostgresqlEngine(opts: PgConnectorOptions = {}): Engine {
  return defineEngine({
    descriptor: postgresqlDescriptor,
    connector: new PgConnector(opts),
    catalog: createCatalog(),
    data: createDataPort(),
    types: createTypeCatalog(),
    capabilities: createCapabilityProbe(PORTS),
    features: {
      sqlLanguage: createSqlLanguagePort(),
      provisioning: createLoginProvisioner(),
      ...createAdminPorts(),
    },
  })
}

export * from '../descriptor/index.ts'
export * from './admin/index.ts'
export { type ConnectionFacts, connectionFacts, deriveCapabilities } from './capabilities.ts'
export {
  type PgAddress,
  type PgContainerDescription,
  type PgRelationNative,
  describeRelation,
} from './catalog.ts'
export { PgConnector, type PgConnectorOptions, serverSettings } from './connector.ts'
export {
  type DataColumn,
  EXACT_COUNT_LIMIT,
  type RelationPlan,
  compileChange,
  insertForm,
  planRelation,
} from './data.ts'
export {
  type Definition,
  type DefinitionOptions,
  currentRole,
  definition,
  identifyRows,
  isSuperuser,
} from './extras.ts'
export { createSqlLanguagePort } from './language.ts'
export { PgEngineError, kindOfSqlState, normalisePgError } from './errors.ts'
export {
  type CompileFilterOptions,
  type FilterColumn,
  PgParams,
  compileFilter,
  compileSort,
} from './filter.ts'
export { type DecodedId, type IdentityPlan, decodeId, keyId, rowId } from './identity.ts'
export {
  LoginProvisionError,
  MAX_ROLE_NAME_BYTES,
  type PgLoginProvisioner,
  type ProvisionRefusal,
  createLoginProvisioner,
  pgLoginName,
  scramVerifier,
  storedPasswordMatches,
} from './provision.ts'
export { PgSession, SESSION_SETUP, setUpClient } from './session.ts'
export {
  OPERATORS,
  type PgType,
  type TypeMap,
  VALUE_FUNCTIONS,
  describeIn,
  describeStatic,
  describeType,
  stripTypeModifier,
} from './types.ts'
export { MIN_VERSION, SUPPORTED_FROM, atLeast, major, pgFlavor } from './version.ts'
