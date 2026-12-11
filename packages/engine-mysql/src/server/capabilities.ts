import { type CapabilityKey, type CapabilitySet, capabilitySet } from '@bettermyadmin/engine-api'
import type { ServerIdentity } from '@bettermyadmin/engine-api/server'
import { MYSQL_STATIC_CAPABILITIES } from '../descriptor/index.ts'
import { since } from './version.ts'

type Identity = Pick<ServerIdentity, 'flavor' | 'versionInt'>

/** The capabilities that depend on the flavour and version of the connected server. */
const VERSIONED: ReadonlyArray<readonly [CapabilityKey, (identity: Identity) => boolean]> = [
  // SHOW PROFILE: 5.0.37 in both flavours
  ['query.profiling', since({ mysql: 50037, mariadb: 50037 })],
  // the event scheduler: 5.1.6 in both flavours
  ['objects.event', since({ mysql: 50106, mariadb: 50106 })],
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
