import type { ServerIdentity } from '@bettermyadmin/engine-api/server'
import { type MysqlServerFacts, mysqlIdentityOf } from './capabilities.ts'
import { since } from './version.ts'

type Has = (identity: Pick<ServerIdentity, 'flavor' | 'versionInt'>) => boolean

/**
 * What differs in the SQL the MySQL-family flavours and versions accept or answer: syntax and
 * catalogue differences, not product features (those are capabilities). Application code asks
 * `mysqlDialectFact(conn.serverInfo, 'windowFunctions')` instead of comparing versions itself.
 */
const FACTS = {
  /** `information_schema.COLLATION_CHARACTER_SET_APPLICABILITY.FULL_COLLATION_NAME`: MariaDB 10.10 */
  fullCollationNames: since({ mysql: null, mariadb: 101000 }),
  /** ROW_NUMBER() and the other window functions: MySQL 8.0, MariaDB 10.2 */
  windowFunctions: since({ mysql: 80000, mariadb: 100200 }),
  /** the `'axis-order=long-lat'` option of the spatial text functions: MySQL 8.0.1, never MariaDB */
  spatialAxisOrder: since({ mysql: 80001, mariadb: null }),
  /** the `ST_` names of the spatial functions: 5.6.0 in both numberings */
  spatialStPrefix: since({ mysql: 50600, mariadb: 50600 }),
  /** `@@innodb_file_format` is gone: MySQL 8.0, MariaDB 10.3 */
  innodbFileFormatRemoved: since({ mysql: 80000, mariadb: 100300 }),
  /** `@@default_storage_engine` in place of `@@storage_engine`: 5.5.3 */
  defaultStorageEngineVariable: since({ mysql: 50503, mariadb: 50503 }),
  /** utf8mb4 is the character set to prefer: after 5.5.3 (pma compares with `>`) */
  utf8mb4Preferred: since({ mysql: 50504, mariadb: 50504 }),
  /** `PROCEDURE ANALYSE()`: removed in MySQL 8.0, kept by MariaDB */
  procedureAnalyse: (identity) => identity.flavor === 'mariadb' || identity.versionInt < 80000,
  /** comments of 1024 characters on columns and indexes (255 before): 5.5.3 */
  longComments: since({ mysql: 50503, mariadb: 50503 }),
  /** a column bound in a foreign key can be renamed: 5.6.6 */
  renameForeignKeyColumns: since({ mysql: 50606, mariadb: 50606 }),
  /** SPATIAL indexes on storage engines other than MyISAM: 5.7.5 */
  spatialIndexAnyEngine: since({ mysql: 50705, mariadb: 50705 }),
  /** FULLTEXT indexes on InnoDB: 5.6.4 */
  innodbFulltext: since({ mysql: 50604, mariadb: 50604 }),
  /** partitioning is always there, with no plugin and no variable to ask: 8.0 */
  partitioningBuiltIn: since({ mysql: 80000, mariadb: 80000 }),
  /** partitioning is a plugin listed by SHOW PLUGINS (`@@have_partitioning` before): 5.6.0 */
  partitioningPlugin: since({ mysql: 50600, mariadb: 50600 }),
  /** JSON is LONGTEXT with a json_valid() check constraint: MariaDB */
  jsonAsCheckedText: since({ mysql: null, mariadb: 0 }),
} satisfies Record<string, Has>

export type MysqlDialectFact = keyof typeof FACTS

export const MYSQL_DIALECT_FACTS = Object.keys(FACTS) as MysqlDialectFact[]

export function mysqlDialectFact(
  facts: MysqlServerFacts | null | undefined,
  fact: MysqlDialectFact,
): boolean {
  return FACTS[fact](mysqlIdentityOf(facts))
}
