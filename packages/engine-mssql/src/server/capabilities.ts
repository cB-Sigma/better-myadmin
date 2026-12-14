import { type CapabilityKey, type CapabilitySet, capabilitySet } from '@bettermyadmin/engine-api'
import { capabilitiesWithPorts } from '@bettermyadmin/engine-api/server'
import type { FeatureKey, Session } from '@bettermyadmin/engine-api/server'
import { MSSQL_STATIC_CAPABILITIES } from '../descriptor/index.ts'
import { REGEX_FROM_MAJOR } from './replace.ts'
import { ms } from './session.ts'
import { mssqlVersionInt } from './version.ts'

/** What a connection is allowed and able to do, read once per capability computation. */
export interface ConnectionFacts {
  versionInt: number
  flavor: string
  /** The database of the connection cannot be written to (READ_ONLY, a readable secondary). */
  readOnly: boolean
}

/** What a connection that cannot write does not have. */
const WRITING: readonly CapabilityKey[] = [
  'edit.rows',
  'edit.keyless',
  'edit.returning',
  'edit.explicitIdentity',
  'edit.version',
  'import.nativeDump',
  'import.bulk',
  'edit.findReplace',
  'edit.findReplaceRegex',
]

export async function mssqlConnectionFacts(session: Session): Promise<ConnectionFacts> {
  const s = ms(session)
  const r = await s.row(
    "SELECT CONVERT(nvarchar(60), DATABASEPROPERTYEX(DB_NAME(), 'Updateability'))",
    undefined,
    'capabilities',
  )
  return { versionInt: s.identity.versionInt, flavor: s.identity.flavor, readOnly: r?.[0] === 'READ_ONLY' }
}

/**
 * The capability keys of a connection: what the descriptor promises, without what this connection
 * cannot do, and only where the port that serves a key exists in this build.
 */
export function deriveMssqlCapabilities(
  facts: ConnectionFacts,
  ports: ReadonlySet<FeatureKey>,
): CapabilityKey[] {
  const keys = new Set<CapabilityKey>(MSSQL_STATIC_CAPABILITIES)
  // regular expressions came with SQL Server 2025
  if (facts.versionInt >= mssqlVersionInt(REGEX_FROM_MAJOR)) keys.add('edit.findReplaceRegex')
  if (facts.readOnly) for (const key of WRITING) keys.delete(key)
  return capabilitiesWithPorts(keys, (port) => ports.has(port))
}

export function createMssqlCapabilityProbe(ports: ReadonlySet<FeatureKey>) {
  return async (session: Session): Promise<CapabilitySet> =>
    capabilitySet(deriveMssqlCapabilities(await mssqlConnectionFacts(session), ports))
}
