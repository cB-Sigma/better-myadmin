import type { CapabilityKey } from './capabilities.ts'
import type { FeatureKey } from './features.ts'

/**
 * The feature port that serves a capability (docs/architecture/18-multi-engine.md#capabilities):
 * a connection has such a capability only when the engine has the port, so a page never opens on a
 * capability with nothing behind it. A capability that is not listed is served by the mandatory
 * core, or by pages of the engine's own.
 */
export const CAPABILITY_PORT: Readonly<Partial<Record<CapabilityKey, FeatureKey>>> = Object.freeze({
  'structure.create': 'ddl',
  'structure.alter': 'ddl',
  'structure.rename': 'ddl',
  'structure.comments': 'ddl',
  'ddl.preview': 'ddl',
  'structure.definitions': 'definitions',
  'structure.compare': 'compare',
  'structure.duplicate': 'ddl',
  'structure.empty': 'ddl',
  'structure.normalize': 'normalization',
  'types.spatial': 'spatial',
  'query.native': 'queryLanguage',
  'query.sql': 'sqlLanguage',
  'query.format': 'queryLanguage',
  'query.lint': 'queryLanguage',
  'query.explain': 'explain',
  'query.explain.visual': 'explain',
  'query.explain.analyze': 'explain',
  accounts: 'accounts',
  'accounts.hosts': 'accounts',
  'accounts.roles': 'accounts',
  'accounts.memberships': 'accounts',
  'accounts.changeOwnPassword': 'accounts',
  'accounts.locking': 'accounts',
  'accounts.authPlugins': 'accounts',
  'accounts.activeRoles': 'accounts',
  'signon.provision': 'provisioning',
  activity: 'activity',
  'activity.cancel': 'activity',
  'activity.terminate': 'activity',
  'activity.progress': 'activity',
  settings: 'settings',
  'settings.write': 'settings',
  status: 'status',
  'status.advisor': 'status',
  'status.statements': 'status',
  replication: 'replication',
  maintenance: 'maintenance',
  jobs: 'jobs',
  'export.nativeDump': 'nativeDump',
  'export.globals': 'nativeDump',
  'import.nativeDump': 'nativeDump',
  'import.bulk': 'nativeDump',
  'export.bulk': 'nativeDump',
  'export.file': 'nativeDump',
})

/** The keys whose feature port the engine has, or that need none. */
export function capabilitiesWithPorts(
  keys: Iterable<CapabilityKey>,
  hasPort: (port: FeatureKey) => boolean,
): CapabilityKey[] {
  const out: CapabilityKey[] = []
  for (const key of keys) {
    const port = CAPABILITY_PORT[key]
    if (port === undefined || hasPort(port)) out.push(key)
  }
  return out
}
