/**
 * The server half of the PostgreSQL engine (`@bettermyadmin/engine-postgresql`): the mandatory core
 * of docs/architecture/18-multi-engine.md over node-postgres. The optional feature ports (DDL,
 * accounts, activity, settings, status, maintenance, explain, dump, replication) are absent:
 * `engine.feature(key)` is null for each until it is written. The one exception is `accounts`,
 * present for sign-on provisioning only (`provision` and a bare role list): it is not in `PORTS`,
 * so the account-management capabilities stay off.
 */
import { type Engine, type FeatureKey, defineEngine } from '@bettermyadmin/engine-api/server'
import { postgresqlDescriptor } from './descriptor.ts'
import { createCapabilityProbe } from './server/capabilities.ts'
import { createCatalog } from './server/catalog.ts'
import { PgConnector, type PgConnectorOptions } from './server/connector.ts'
import { createDataPort } from './server/data.ts'
import { createProvisioningAccountsPort } from './server/provision.ts'
import { createTypeCatalog } from './server/types.ts'

/** The feature ports this build has. Capabilities that need a port are off without it. */
const PORTS: ReadonlySet<FeatureKey> = new Set()

/** A PostgreSQL engine with its own connection pools. One per application. */
export function createPostgresqlEngine(opts: PgConnectorOptions = {}): Engine {
  return defineEngine({
    descriptor: postgresqlDescriptor,
    connector: new PgConnector(opts),
    catalog: createCatalog(),
    data: createDataPort(),
    types: createTypeCatalog(),
    capabilities: createCapabilityProbe(PORTS),
    features: { accounts: createProvisioningAccountsPort() },
  })
}

export * from './descriptor-entry.ts'
export { type ConnectionFacts, connectionFacts, deriveCapabilities } from './server/capabilities.ts'
export {
  type PgAddress,
  type PgContainerDescription,
  type PgRelationNative,
  describeRelation,
} from './server/catalog.ts'
export { PgConnector, type PgConnectorOptions, serverSettings } from './server/connector.ts'
export {
  type CountMode,
  type DataColumn,
  EXACT_COUNT_LIMIT,
  type InsertField,
  type PgBrowsePage,
  type RelationPlan,
  compileChange,
  insertDefaults,
  planRelation,
} from './server/data.ts'
export { PgEngineError, kindOfSqlState, normalisePgError } from './server/errors.ts'
export { type FilterColumn, PgParams, compileFilter, compileSort } from './server/filter.ts'
export { type DecodedId, type IdentityPlan, decodeId, keyId, rowId } from './server/identity.ts'
export {
  type EnsureLoginResult,
  type LockLoginResult,
  LoginProvisionError,
  MAX_ROLE_NAME_BYTES,
  type PgLoginProvisioner,
  type ProvisionRefusal,
  createLoginProvisioner,
  pgLoginName,
  scramVerifier,
  storedPasswordMatches,
} from './server/provision.ts'
export { PgSession, SESSION_SETUP } from './server/session.ts'
export {
  OPERATORS,
  type PgType,
  type TypeMap,
  VALUE_FUNCTIONS,
  describeIn,
  describeStatic,
  describeType,
  stripTypeModifier,
} from './server/types.ts'
export { MIN_VERSION, SUPPORTED_FROM, flavorOf, major, since } from './server/version.ts'
