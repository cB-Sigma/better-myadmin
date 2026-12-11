import { type CapabilityKey, type CapabilitySet, capabilitySet } from '@bettermyadmin/engine-api'
import type { ServerIdentity } from '@bettermyadmin/engine-api/server'
import { MYSQL_STATIC_CAPABILITIES } from '../descriptor/index.ts'
import { type MysqlFlavor, since } from './version.ts'

type Identity = Pick<ServerIdentity, 'flavor' | 'versionInt'>

/** The capabilities that depend on the flavour and version of the connected server. */
const VERSIONED: ReadonlyArray<readonly [CapabilityKey, (identity: Identity) => boolean]> = [
  // SHOW PROFILE: 5.0.37 in both flavours
  ['query.profiling', since({ mysql: 50037, mariadb: 50037 })],
  // the event scheduler: 5.1.6 in both flavours
  ['objects.event', since({ mysql: 50106, mariadb: 50106 })],
  // pma: Compatibility::hasAccountLocking
  ['accounts.locking', since({ mysql: 50706, mariadb: 100402 })],
  // pma: Privileges::getHtmlForLoginInformationFields (the plugin list in place of the fixed one)
  ['accounts.authPlugins', since({ mysql: 50507, mariadb: 50200 })],
  // pma: DatabaseInterface::getCurrentRoles (CURRENT_ROLE() is read from these versions on)
  ['accounts.activeRoles', since({ mysql: 80000, mariadb: 100500 })],
  // the Progress column of SHOW PROCESSLIST: MariaDB only
  ['activity.progress', since({ mysql: null, mariadb: 0 })],
  // @@disabled_storage_engines: MySQL 5.7.8, never in MariaDB
  ['storageEngines.disabled', since({ mysql: 50708, mariadb: null })],
]

/**
 * Connection scope of the MySQL-family engine: what the flavour and version decide. It runs no
 * statement. What the user's privileges decide (`isSuperUser`, `hasBinaryLogs`, …) stays in the
 * engine's own `ServerCapabilities` payload until the pages that read it move behind these keys.
 */
export function mysqlCapabilities(identity: Identity): CapabilitySet {
  const keys: CapabilityKey[] = [...MYSQL_STATIC_CAPABILITIES]
  for (const [key, has] of VERSIONED) if (has(identity)) keys.push(key)
  return capabilitySet(keys)
}

/** What the application code holds of a connection: `ServerInfo`, a table reader's `server`, or nothing yet. */
export type MysqlServerFacts =
  | { isMariaDb: boolean; isPercona?: boolean; versionInt: number }
  | { vendor: MysqlFlavor; version: number }

/** The identity behind either shape; no connection yet reads as MySQL of version 0, as the callers always did. */
export function mysqlIdentityOf(facts: MysqlServerFacts | null | undefined): {
  flavor: MysqlFlavor
  versionInt: number
} {
  if (facts === null || facts === undefined) return { flavor: 'mysql', versionInt: 0 }
  if ('vendor' in facts) return { flavor: facts.vendor, versionInt: facts.version }
  return {
    flavor: facts.isMariaDb ? 'mariadb' : facts.isPercona === true ? 'percona' : 'mysql',
    versionInt: facts.versionInt,
  }
}

/** MariaDB or not: Percona Server counts as MySQL, as it does wherever only the two are told apart. */
export function mysqlFamilyOf(facts: MysqlServerFacts | null | undefined): 'mysql' | 'mariadb' {
  return mysqlIdentityOf(facts).flavor === 'mariadb' ? 'mariadb' : 'mysql'
}

const SETS = new Map<string, CapabilitySet>()

/**
 * The connection-scope capabilities for what a caller holds of the connection, in place of a
 * flavour or version comparison at the call site: `mysqlCapabilitiesOf(conn.serverInfo).has(key)`.
 */
export function mysqlCapabilitiesOf(facts: MysqlServerFacts | null | undefined): CapabilitySet {
  const identity = mysqlIdentityOf(facts)
  const key = `${identity.flavor}:${identity.versionInt}`
  let set = SETS.get(key)
  if (set === undefined) {
    if (SETS.size >= 64) SETS.clear()
    set = mysqlCapabilities(identity)
    SETS.set(key, set)
  }
  return set
}
