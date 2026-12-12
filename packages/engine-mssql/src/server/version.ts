import type { ServerIdentity } from '@bettermyadmin/engine-api/server'

/** major * 1 000 000 + minor * 10 000 + build: 16.0.4335 is 16 004 335. */
export const mssqlVersionInt = (major: number, minor = 0, build = 0): number =>
  major * 1_000_000 + minor * 10_000 + build

/**
 * SQL Server 2012: the version the catalogue and data queries are written for (OFFSET … FETCH,
 * sys.dm_exec_describe_first_result_set). An older server is refused.
 */
export const MIN_VERSION = mssqlVersionInt(11)
/** SQL Server 2017: the oldest version the engine is tested against. */
export const SUPPORTED_FROM = mssqlVersionInt(14)

/** The release a product version belongs to, as it is sold. */
export function releaseName(v: number): string {
  const major = Math.floor(v / 1_000_000)
  const names: Readonly<Record<number, string>> = {
    11: '2012',
    12: '2014',
    13: '2016',
    14: '2017',
    15: '2019',
    16: '2022',
    17: '2025',
  }
  return names[major] ?? String(major)
}

export const atLeastMajor = (identity: Pick<ServerIdentity, 'versionInt'>, major: number): boolean =>
  identity.versionInt >= mssqlVersionInt(major)

/** `SERVERPROPERTY('EngineEdition')`: what the service is, apart from its version. */
const FLAVOURS: Readonly<Record<string, string>> = {
  '5': 'azuresqldb',
  '6': 'azuresynapse',
  '8': 'azuresqlmi',
  '9': 'azuresqledge',
}

/** One row, three columns: read by `mssqlIdentityOf`. */
export const IDENTITY_QUERY =
  "SELECT CONVERT(nvarchar(128), SERVERPROPERTY('ProductVersion')), CONVERT(nvarchar(16), SERVERPROPERTY('EngineEdition')), @@VERSION"

export function mssqlIdentityOf(row: readonly unknown[] | undefined): ServerIdentity {
  const version = String(row?.[0] ?? '0')
  const [major = 0, minor = 0, build = 0] = version.split('.').map((n) => Number.parseInt(n, 10) || 0)
  return {
    flavor: FLAVOURS[String(row?.[1])] ?? 'sqlserver',
    version,
    versionInt: mssqlVersionInt(major, minor, build),
    comment: String(row?.[2] ?? '').split('\n')[0] ?? '',
  }
}
