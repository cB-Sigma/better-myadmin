import { type CapabilityKey, type CapabilitySet, capabilitySet } from '@bettermyadmin/engine-api'
import { capabilitiesWithPorts } from '@bettermyadmin/engine-api/server'
import type { FeatureKey, Session } from '@bettermyadmin/engine-api/server'
import { SQLITE_STATIC_CAPABILITIES } from '../descriptor/index.ts'
import { sq } from './session.ts'

/** What a connection is able to do. */
export interface ConnectionFacts {
  /** The database file is open read-only: by its rule, or because the file cannot be written to. */
  readOnly: boolean
}

/** What a connection that cannot write does not have. */
const WRITING: readonly CapabilityKey[] = [
  'edit.rows',
  'edit.keyless',
  'edit.returning',
  'edit.findReplace',
  'structure.create',
  'structure.alter',
  'structure.rename',
  'structure.duplicate',
  'structure.empty',
  'structure.normalize',
  'ddl.preview',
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
  return capabilitiesWithPorts(keys, (port) => ports.has(port))
}

export function createSqliteCapabilityProbe(ports: ReadonlySet<FeatureKey>) {
  return async (session: Session): Promise<CapabilitySet> =>
    capabilitySet(deriveSqliteCapabilities({ readOnly: sq(session).readOnly }, ports))
}
