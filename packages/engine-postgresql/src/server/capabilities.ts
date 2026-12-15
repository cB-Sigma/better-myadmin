import { type CapabilityKey, type CapabilitySet, capabilitySet } from '@bettermyadmin/engine-api'
import type { FeatureKey, Session } from '@bettermyadmin/engine-api/server'
import { PG_STATIC_CAPABILITIES } from '../descriptor/index.ts'
import { pg } from './session.ts'

/** What a connection's role may do, read once per capability computation. */
export interface ConnectionFacts {
  versionNum: number
  flavor: string
  role: string
  superuser: boolean
  createRole: boolean
  createDb: boolean
  replication: boolean
  bypassRls: boolean
  /** Member (with the privileges in effect) of these predefined roles. */
  monitor: boolean
  readAllStats: boolean
  readAllSettings: boolean
  signalBackend: boolean
  /** CREATE on the connection's database: may add schemas. */
  createInDatabase: boolean
  /** Installed extensions of the connection's database, by name, with their version. */
  extensions: Record<string, string>
  /** Whether a call of pg_stat_statements would be answered (installed and loaded). */
  statStatements: boolean
  /** A standby in recovery: every transaction is read-only. */
  inRecovery: boolean
  /** `default_transaction_read_only` of the connection: a transaction is read-only unless it says otherwise. */
  readOnly: boolean
}

/** What a connection that cannot write does not have. */
const WRITING: readonly CapabilityKey[] = [
  'edit.rows',
  'edit.keyless',
  'edit.unset',
  'edit.returning',
  'edit.findReplace',
  'edit.findReplaceRegex',
]

const FACTS = `
SELECT r.rolname, r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolreplication, r.rolbypassrls,
       pg_catalog.pg_has_role('pg_monitor', 'USAGE'),
       pg_catalog.pg_has_role('pg_read_all_stats', 'USAGE'),
       pg_catalog.pg_has_role('pg_read_all_settings', 'USAGE'),
       pg_catalog.pg_has_role('pg_signal_backend', 'USAGE'),
       pg_catalog.has_database_privilege(pg_catalog.current_database(), 'CREATE'),
       (SELECT pg_catalog.json_object_agg(e.extname, e.extversion) FROM pg_catalog.pg_extension e),
       CASE WHEN r.rolsuper OR pg_catalog.pg_has_role('pg_read_all_settings', 'USAGE')
            THEN pg_catalog.current_setting('shared_preload_libraries', true) END,
       pg_catalog.pg_is_in_recovery(),
       pg_catalog.current_setting('default_transaction_read_only')
  FROM pg_catalog.pg_roles r
 WHERE r.rolname = CURRENT_USER`

export async function connectionFacts(session: Session): Promise<ConnectionFacts> {
  const s = pg(session)
  const r = (await s.row(FACTS, [], 'capabilities')) ?? []
  const b = (i: number) => r[i] === 't'
  const extensions = r[11] == null ? {} : (JSON.parse(r[11]) as Record<string, string>)
  // the setting is hidden from roles without pg_read_all_settings: then the extension's presence is all that is known
  const preload = r[12] ?? null
  return {
    versionNum: s.identity.versionInt,
    flavor: s.identity.flavor,
    role: r[0] ?? '',
    superuser: b(1),
    createRole: b(2),
    createDb: b(3),
    replication: b(4),
    bypassRls: b(5),
    monitor: b(1) || b(6),
    readAllStats: b(1) || b(6) || b(7),
    readAllSettings: b(1) || b(6) || b(8),
    signalBackend: b(1) || b(9),
    createInDatabase: b(10),
    extensions,
    statStatements:
      'pg_stat_statements' in extensions &&
      (preload === null || /(^|,)\s*pg_stat_statements\s*(,|$)/.test(preload)),
    inRecovery: b(13),
    readOnly: r[14] === 'on',
  }
}

/**
 * The capability keys of a connection. A key is on only when the port that serves the feature
 * exists in this build (`ports`), so a page never opens on a capability with nothing behind it:
 * the core keys come from the descriptor, the rest are added as their feature ports are written.
 * What the descriptor promises of the engine and this connection cannot do is taken away: a standby,
 * or a connection whose transactions are read-only by default, edits nothing.
 */
export function deriveCapabilities(facts: ConnectionFacts, ports: ReadonlySet<FeatureKey>): CapabilityKey[] {
  const keys = new Set<CapabilityKey>(PG_STATIC_CAPABILITIES)
  if (facts.inRecovery || facts.readOnly) for (const key of WRITING) keys.delete(key)
  if (ports.has('definitions') && facts.versionNum >= 150000) keys.add('structure.definitions')
  if (ports.has('ddl')) {
    // the kinds of ./ddl.ts: databases, schemas, extensions and sequences
    keys.add('structure.create').add('structure.alter').add('structure.rename').add('structure.comments')
    keys.add('ddl.preview').add('objects.extension')
    if (!facts.inRecovery && !facts.readOnly) keys.add('structure.duplicate').add('structure.empty')
  }
  if (ports.has('normalization') && !facts.inRecovery && !facts.readOnly) keys.add('structure.normalize')
  if (ports.has('explain')) keys.add('query.explain').add('query.explain.visual').add('query.explain.analyze')
  if (ports.has('accounts')) {
    keys.add('accounts').add('accounts.roles').add('accounts.changeOwnPassword')
    // per-grant ADMIN, INHERIT and SET options exist from 16; plain membership always
    keys.add('accounts.memberships')
  }
  // a role with CREATEROLE makes and alters the logins it made; a superuser any
  if (ports.has('provisioning') && (facts.superuser || facts.createRole)) keys.add('signon.provision')
  if (ports.has('activity')) {
    // a role always sees and may signal its own backends; others need pg_signal_backend
    keys.add('activity').add('activity.cancel').add('activity.terminate')
  }
  if (ports.has('settings')) {
    keys.add('settings')
    // ALTER SYSTEM: superuser, or from 15 a role granted the privilege per parameter
    if (facts.superuser) keys.add('settings.write')
  }
  if (ports.has('status')) {
    keys.add('status')
    if (facts.readAllStats) keys.add('status.advisor')
    if (facts.statStatements) keys.add('status.statements')
  }
  if (ports.has('replication') && (facts.superuser || facts.replication || facts.monitor))
    keys.add('replication')
  if (ports.has('maintenance')) keys.add('maintenance')
  // pg_cron lives in one database (cron.database_name): its jobs are on a connection to that one
  if (ports.has('jobs') && 'pg_cron' in facts.extensions) keys.add('jobs')
  // reading the catalogs is all a comparison does; applying its statements is the caller's
  if (ports.has('compare')) keys.add('structure.compare')
  // PostGIS is an extension of one database: a connection to another one has no spatial types
  if (ports.has('spatial') && 'postgis' in facts.extensions) keys.add('types.spatial')
  // COPY in both directions belongs to the dump port
  if (ports.has('nativeDump')) {
    keys.add('export.nativeDump').add('import.nativeDump').add('import.bulk').add('export.bulk')
    // the roles and tablespaces of the server: any role reads them, a superuser also the password hashes
    keys.add('export.globals')
  }
  // version differences inside the supported range (15 to 19) change data, not the vocabulary
  return [...keys]
}

/** The capability probe of the engine. */
export function createCapabilityProbe(ports: ReadonlySet<FeatureKey>) {
  return async (session: Session): Promise<CapabilitySet> =>
    capabilitySet(deriveCapabilities(await connectionFacts(session), ports))
}
