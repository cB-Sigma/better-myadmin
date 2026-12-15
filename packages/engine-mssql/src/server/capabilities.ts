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
  /** VIEW SERVER STATE: the DMVs show every session and the server's counters, not only the login's own. */
  viewServerState: boolean
  /** ALTER SETTINGS: sp_configure may change the configuration (sysadmin, serveradmin). */
  alterSettings: boolean
  /** ALTER ANY CONNECTION: KILL may end another session (sysadmin, processadmin). */
  alterAnyConnection: boolean
  /** ALTER ANY LOGIN: logins may be created and changed (sysadmin, securityadmin). */
  alterAnyLogin: boolean
  /** May use SQL Server Agent's procedures in msdb (sysadmin, or a SQLAgent role there). */
  agentJobs: boolean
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
  'structure.empty',
]

const FACTS = `SELECT CONVERT(nvarchar(60), DATABASEPROPERTYEX(DB_NAME(), 'Updateability')),
  ${['VIEW SERVER STATE', 'ALTER SETTINGS', 'ALTER ANY CONNECTION', 'ALTER ANY LOGIN']
    .map((p) => `CONVERT(int, ISNULL(HAS_PERMS_BY_NAME(NULL, NULL, '${p}'), 0))`)
    .join(',\n  ')},
  CONVERT(int, ISNULL(HAS_PERMS_BY_NAME('msdb.dbo.sp_help_job', 'OBJECT', 'EXECUTE'), 0))`

export async function mssqlConnectionFacts(session: Session): Promise<ConnectionFacts> {
  const s = ms(session)
  const r = await s.row(FACTS, undefined, 'capabilities')
  const has = (i: number) => String(r?.[i]) === '1'
  return {
    versionInt: s.identity.versionInt,
    flavor: s.identity.flavor,
    readOnly: r?.[0] === 'READ_ONLY',
    viewServerState: has(1),
    alterSettings: has(2),
    alterAnyConnection: has(3),
    alterAnyLogin: has(4),
    agentJobs: has(5),
  }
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
  if (ports.has('accounts')) {
    // what a login may change the server checks; the pages offer what changeKindsFor says
    keys.add('accounts').add('accounts.roles').add('accounts.memberships').add('accounts.changeOwnPassword')
  }
  // sign-on makes SQL logins with the creator account's ALTER ANY LOGIN
  if (ports.has('provisioning') && facts.alterAnyLogin) keys.add('signon.provision')
  // SQL Server Agent: msdb's procedures are offered to sysadmin and the SQLAgent roles
  if (ports.has('jobs') && facts.agentJobs) keys.add('jobs')
  if (ports.has('activity')) {
    // a login without VIEW SERVER STATE sees its own sessions; KILL needs ALTER ANY CONNECTION.
    // SQL Server cannot cancel another session's statement, only end the session
    keys.add('activity').add('activity.progress')
    if (facts.alterAnyConnection) keys.add('activity.terminate')
  }
  if (ports.has('settings')) {
    keys.add('settings')
    // the configuration needs ALTER SETTINGS; database options (the stored scope) need ALTER on
    // the database, which the server checks per database
    if (facts.alterSettings) keys.add('settings.write')
  }
  if (ports.has('status')) {
    // without VIEW SERVER STATE the page shows the version and why there is nothing more
    keys.add('status')
    if (facts.viewServerState) keys.add('status.advisor').add('status.statements')
  }
  // what each operation needs (ALTER on the table, db_owner for DBCC CHECKDB) the server checks
  if (ports.has('maintenance') && !facts.readOnly) keys.add('maintenance')
  // SHOWPLAN permission is the database's to give; a login without it is told so by the server
  if (ports.has('explain')) keys.add('query.explain').add('query.explain.visual').add('query.explain.analyze')
  return capabilitiesWithPorts(keys, (port) => ports.has(port))
}

export function createMssqlCapabilityProbe(ports: ReadonlySet<FeatureKey>) {
  return async (session: Session): Promise<CapabilitySet> =>
    capabilitySet(deriveMssqlCapabilities(await mssqlConnectionFacts(session), ports))
}
