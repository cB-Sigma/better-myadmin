import { type CapabilityKey, type CapabilitySet, capabilitySet } from '@bettermyadmin/engine-api'
import { capabilitiesWithPorts } from '@bettermyadmin/engine-api/server'
import type { FeatureKey, Session } from '@bettermyadmin/engine-api/server'
import { SQLITE_STATIC_CAPABILITIES } from '../descriptor/index.ts'
import { sq } from './session.ts'

/** What a connection is able to do. */
export interface ConnectionFacts {
  /** The database file is open read-only: by its rule, or because the file cannot be written to. */
  readOnly: boolean
  /** The connection has a database file open; false for the server's own session, which has none. */
  file?: boolean
}

/** What a connection that cannot write does not have. */
const WRITING: readonly CapabilityKey[] = [
  'edit.rows',
  'edit.keyless',
  'edit.returning',
  'import.nativeDump',
  'import.bulk',
  'settings.write',
  'edit.findReplace',
  'edit.findReplaceRegex',
  'structure.create',
  'structure.alter',
  'structure.rename',
  'structure.duplicate',
  'structure.empty',
  'structure.normalize',
  'ddl.preview',
]

/** What only a connection to a database file has: the server's own session is a database in memory. */
const OF_A_FILE: readonly CapabilityKey[] = [
  'export.nativeDump',
  'export.bulk',
  'export.file',
  'import.nativeDump',
  'import.bulk',
  'settings',
  'settings.write',
]

/**
 * The capability keys of a connection: what the descriptor promises, without what this connection
 * cannot do, and only where the port that serves a key exists in this build.
 */
export function deriveSqliteCapabilities(
  facts: ConnectionFacts,
  ports: ReadonlySet<FeatureKey>,
): CapabilityKey[] {
  const keys = new Set<CapabilityKey>(SQLITE_STATIC_CAPABILITIES)
  if (facts.readOnly) for (const key of WRITING) keys.delete(key)
  if (facts.file === false) for (const key of OF_A_FILE) keys.delete(key)
  // EXPLAIN QUERY PLAN runs nothing, so a file that is only read has it too; SQLite measures no plan
  if (ports.has('explain')) keys.add('query.explain').add('query.explain.visual')
  return capabilitiesWithPorts(keys, (port) => ports.has(port))
}

export function createSqliteCapabilityProbe(ports: ReadonlySet<FeatureKey>) {
  return async (session: Session): Promise<CapabilitySet> =>
    capabilitySet(
      deriveSqliteCapabilities(
        { readOnly: sq(session).readOnly, file: sq(session).database !== null },
        ports,
      ),
    )
}
