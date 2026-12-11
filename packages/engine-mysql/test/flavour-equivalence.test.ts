import type { CapabilityKey } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import {
  MYSQL_DIALECT_FACTS,
  type MysqlDialectFact,
  mysqlCapabilitiesOf,
  mysqlDialectFact,
  mysqlFamilyOf,
  mysqlIdentityOf,
} from '../src/server/index.ts'

/**
 * Every capability and dialect fact below replaced a flavour or version comparison in the
 * application code. The predicate on the right is that comparison, copied as it stood; the grid
 * proves the two agree for every flavour around every version boundary.
 */
type Old = (isMariaDb: boolean, v: number) => boolean

const CAPABILITIES: Array<[CapabilityKey, Old]> = [
  // privileges/privileges.ts: Compatibility::hasAccountLocking
  ['accounts.locking', (maria, v) => (maria ? v >= 100402 : v >= 50706)],
  // privileges/privileges.ts, shell/password.ts: isNew
  ['accounts.authPlugins', (maria, v) => (!maria && v >= 50507) || (maria && v >= 50200)],
  // shell/privileges.ts: currentRoles returned [] when (isMariaDb && v < 100500) || v < 80000
  ['accounts.activeRoles', (maria, v) => !((maria && v < 100500) || v < 80000)],
  // server-admin/status.ts: the Progress column
  ['activity.progress', (maria) => maria],
  // server-admin/engines.ts, table/read.ts: @@disabled_storage_engines
  ['storageEngines.disabled', (maria, v) => !maria && v >= 50708],
]

const FACTS: Record<MysqlDialectFact, Old> = {
  // server-admin/charsets.ts, shell/home.ts, table/read.ts
  fullCollationNames: (maria, v) => maria && v >= 101000,
  // database/knowledge-graph.ts
  windowFunctions: (maria, v) => (maria ? v >= 100200 : v >= 80000),
  // browse/grid.ts, insert-edit/form.ts, table/visualization.ts
  spatialAxisOrder: (maria, v) => v >= 80001 && !maria,
  // insert-edit/form.ts, table/visualization.ts
  spatialStPrefix: (_maria, v) => v >= 50600,
  // table/operations.ts: the variable was read when !(mariadb ? v >= 100300 : v >= 80000)
  innodbFileFormatRemoved: (maria, v) => (maria ? v >= 100300 : v >= 80000),
  // database/structure.ts
  defaultStorageEngineVariable: (_maria, v) => v >= 50503,
  // shell/home.ts, import/service.ts
  utf8mb4Preferred: (_maria, v) => v > 50503,
  // table/structure-page.ts
  procedureAnalyse: (maria, v) => v < 80000 || maria,
  // table/forms.ts
  longComments: (_maria, v) => v >= 50503,
  // table/forms.ts: the foreign keys were read when version < 50606
  renameForeignKeyColumns: (_maria, v) => !(v < 50606),
  // table/structure-page.ts
  spatialIndexAnyEngine: (_maria, v) => v >= 50705,
  innodbFulltext: (_maria, v) => v >= 50604,
  // table/read.ts: havePartitioning
  partitioningBuiltIn: (_maria, v) => v >= 80000,
  partitioningPlugin: (_maria, v) => !(v < 50600),
  // database/knowledge-graph.ts
  jsonAsCheckedText: (maria) => maria,
}

const BOUNDARIES = [
  0, 50037, 50604, 50606, 50705, 50106, 50200, 50503, 50504, 50507, 50600, 50622, 50706, 50708, 80000, 80001,
  80011, 90000, 100002, 100100, 100200, 100300, 100402, 100500, 101000, 110400, 120000,
]
const VERSIONS = [...new Set(BOUNDARIES.flatMap((b) => [b - 1, b, b + 1]).filter((v) => v >= 0))]
const FLAVOURS = [
  { isMariaDb: false, isPercona: false },
  { isMariaDb: false, isPercona: true },
  { isMariaDb: true, isPercona: false },
]

describe('capabilities and dialect facts equal the comparisons they replaced', () => {
  it.each(CAPABILITIES)('%s', (key, old) => {
    for (const flavour of FLAVOURS)
      for (const versionInt of VERSIONS) {
        const facts = { ...flavour, versionInt }
        expect(mysqlCapabilitiesOf(facts).has(key), `${JSON.stringify(facts)}`).toBe(
          old(flavour.isMariaDb, versionInt),
        )
        const vendor = mysqlIdentityOf(facts).flavor as 'mysql' | 'mariadb' | 'percona'
        expect(mysqlCapabilitiesOf({ vendor, version: versionInt }).has(key)).toBe(
          old(flavour.isMariaDb, versionInt),
        )
      }
  })

  it.each(MYSQL_DIALECT_FACTS)('%s', (fact) => {
    for (const flavour of FLAVOURS)
      for (const versionInt of VERSIONS) {
        const facts = { ...flavour, versionInt }
        expect(mysqlDialectFact(facts, fact), `${JSON.stringify(facts)}`).toBe(
          FACTS[fact](flavour.isMariaDb, versionInt),
        )
      }
  })

  it('tells MariaDB from the rest as the call sites did', () => {
    for (const flavour of FLAVOURS)
      expect(mysqlFamilyOf({ ...flavour, versionInt: 100000 })).toBe(flavour.isMariaDb ? 'mariadb' : 'mysql')
    expect(mysqlFamilyOf(null)).toBe('mysql')
    // table/read.ts: vendor = isMariaDb ? 'mariadb' : isPercona ? 'percona' : 'mysql'
    expect(mysqlIdentityOf({ isMariaDb: false, isPercona: true, versionInt: 80036 }).flavor).toBe('percona')
    expect(mysqlIdentityOf({ isMariaDb: true, isPercona: true, versionInt: 100500 }).flavor).toBe('mariadb')
    expect(mysqlIdentityOf({ isMariaDb: false, versionInt: 80036 }).flavor).toBe('mysql')
  })

  it('reads a missing connection as MySQL of version 0, the defaults the call sites had', () => {
    for (const none of [null, undefined]) {
      expect(mysqlIdentityOf(none)).toEqual({ flavor: 'mysql', versionInt: 0 })
      for (const [key, old] of CAPABILITIES) expect(mysqlCapabilitiesOf(none).has(key)).toBe(old(false, 0))
      for (const fact of MYSQL_DIALECT_FACTS) expect(mysqlDialectFact(none, fact)).toBe(FACTS[fact](false, 0))
    }
  })
})
