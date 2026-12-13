/**
 * The server half of the PostgreSQL engine (`@bettermyadmin/engine-postgresql`): the mandatory core
 * of docs/architecture/18-multi-engine.md over node-postgres, and the `sqlLanguage` port over
 * packages/pg-sql, definitions over packages/pg-ddl, the dump over packages/pg-dump and the object
 * kinds of ./ddl.ts. The administration ports are in ./admin.
 */
import { type Engine, type FeatureKey, defineEngine } from '@bettermyadmin/engine-api/server'
import { postgresqlDescriptor } from '../descriptor/index.ts'
import { ADMIN_PORT_KEYS, createAdminPorts } from './admin/index.ts'
import { createCapabilityProbe } from './capabilities.ts'
import { createCatalog } from './catalog.ts'
import { createComparePort } from './compare.ts'
import { PgConnector, type PgConnectorOptions } from './connector.ts'
import { withCopies } from './copy.ts'
import { createDataPort } from './data.ts'
import { createDdlPort } from './ddl.ts'
import { createDefinitionsPort } from './definitions.ts'
import { createNativeDumpPort } from './dump.ts'
import { createSqlLanguagePort } from './language.ts'
import { createNormalizationPort } from './normalization.ts'
import { withObjectKinds } from './objects/index.ts'
import { createLoginProvisioner } from './provision.ts'
import { createSpatialPort } from './spatial.ts'
import { createTypeCatalog } from './types.ts'

/** The feature ports this build has. Capabilities that need a port are off without it. */
const PORTS: ReadonlySet<FeatureKey> = new Set([
  'queryLanguage',
  'sqlLanguage',
  'provisioning',
  'definitions',
  'ddl',
  'nativeDump',
  'compare',
  'normalization',
  'spatial',
  ...ADMIN_PORT_KEYS,
])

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
      definitions: createDefinitionsPort(),
      ddl: withCopies(withObjectKinds(createDdlPort())),
      nativeDump: createNativeDumpPort(),
      compare: createComparePort(),
      normalization: createNormalizationPort(),
      spatial: createSpatialPort(),
      ...createAdminPorts(),
    },
  })
}

export * from '../descriptor/index.ts'
export * from './admin/index.ts'
export { createNormalizationPort, keyParts } from './normalization.ts'
export { COMPARE_OPTIONS, compareSnapshots, createComparePort } from './compare.ts'
export { MAX_SPATIAL_VALUES, createSpatialPort, spatialFactsOf } from './spatial.ts'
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
  identifyRows,
  insertForm,
  planRelation,
} from './data.ts'
export { type Definition, type DefinitionOptions, createDefinitionsPort, definition } from './definitions.ts'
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
  storedPasswordMatches,
} from './provision.ts'
export {
  SCRAM_ITERATIONS,
  md5Verifier,
  passwordVerifier,
  preparePassword,
  scramVerifier,
} from './password.ts'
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
