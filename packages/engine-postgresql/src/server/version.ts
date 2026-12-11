import type { ServerIdentity } from '@bettermyadmin/engine-api/server'

/** The oldest major a connection is accepted from. 15 to 19 are supported; 13 and 14 are best effort. */
export const MIN_VERSION = 130000
export const SUPPORTED_FROM = 150000

/** `server_version_num` of a major: `major(18)` is 180000. */
export const major = (n: number): number => n * 10000

/**
 * The one place version conditions are written: `atLeast(identity, major(18))`.
 * Accepts an identity or a bare `server_version_num`.
 */
export function atLeast(v: ServerIdentity | number, min: number): boolean {
  return (typeof v === 'number' ? v : v.versionInt) >= min
}

/** The flavour of a server from what `version()` prints. Forks answer as PostgreSQL to everything else. */
export function pgFlavor(versionText: string): string {
  if (/CockroachDB/i.test(versionText)) return 'cockroachdb'
  if (/-YB-|YugabyteDB/i.test(versionText)) return 'yugabytedb'
  if (/Redshift/i.test(versionText)) return 'redshift'
  if (/EnterpriseDB/i.test(versionText)) return 'edb'
  return 'postgresql'
}

/** The identity of a server from `server_version`, `server_version_num` and `version()`. */
export function identityOf(serverVersion: string, versionNum: string, versionText: string): ServerIdentity {
  const versionInt = Number.parseInt(versionNum, 10)
  return {
    flavor: pgFlavor(versionText),
    version: serverVersion,
    versionInt: Number.isFinite(versionInt) ? versionInt : 0,
    comment: versionText,
  }
}
