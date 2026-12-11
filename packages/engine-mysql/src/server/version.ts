import type { ServerIdentity } from '@bettermyadmin/engine-api/server'

/** The flavours of the MySQL-family engine. */
export type MysqlFlavor = 'mysql' | 'mariadb' | 'percona'

/** "8.4.2-log" → 80402 (pma: DatabaseInterface::setVersion) */
export function versionInt(version: string): number {
  const [maj = 0, min = 0, pat = 0] = version.split(/[.-]/).map((p) => Number.parseInt(p, 10) || 0)
  return maj * 10000 + min * 100 + pat
}

/** pma: DatabaseInterface::setVersion (`mariadb` in @@version, `percona` in @@version_comment) */
export function flavorOf(version: string, comment: string): MysqlFlavor {
  if (version.toLowerCase().includes('mariadb')) return 'mariadb'
  if (comment.toLowerCase().includes('percona')) return 'percona'
  return 'mysql'
}

/** What a connection is: `@@version` and `@@version_comment` read once after connecting. */
export function serverIdentity(version: string, comment: string): ServerIdentity {
  return { flavor: flavorOf(version, comment), version, versionInt: versionInt(version), comment }
}

/** The first version of each flavour that has something; null: that flavour never has it. */
export interface Since {
  mysql: number | null
  mariadb: number | null
}

/**
 * A version condition over both flavours, in place of `isMariaDb ? v >= 100402 : v >= 50706`:
 * `since({ mysql: 50706, mariadb: 100402 })(identity)`. Percona Server follows MySQL's numbering.
 */
export function since(spec: Since): (identity: Pick<ServerIdentity, 'flavor' | 'versionInt'>) => boolean {
  return (identity) => {
    const min = identity.flavor === 'mariadb' ? spec.mariadb : spec.mysql
    return min !== null && identity.versionInt >= min
  }
}
