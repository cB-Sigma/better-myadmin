import { afterAll, describe, expect, it } from 'vitest'
import { connect, rawQuery } from './support/client.ts'
import { createDatabase, dropCreatedDatabases } from './support/database.ts'
import { pgDump, psql } from './support/docker.ts'
import { firstDifference, normaliseDump } from './support/dump.ts'
import { REGRESSION_DATABASE, ensureRegressionDatabase } from './support/regression-db.ts'
import { pgTarget } from './support/target.ts'

// PostgreSQL's own `regression` database (oracle O5). Building it downloads the server's source
// archive once and runs the regression suite for about half a minute, so it is opt-in:
//
//   BMA_PG_REGRESSION=1 BMA_PG_VERSION=17 pnpm test:pg tests/pg/regression-db
//
// The nightly workflow sets it for every major.
const target = pgTarget()
const enabled = process.env.BMA_PG_REGRESSION === '1'

afterAll(dropCreatedDatabases)

describe.runIf(enabled)(`regression database on PostgreSQL ${target.major}`, () => {
  it('is built from the server version’s own suite', { timeout: 600_000 }, async () => {
    const run = await ensureRegressionDatabase()
    expect(run.version).toMatch(new RegExp(`^${target.major}\\D`))
    console.log(
      `regression ${run.version}: ${run.built ? `built in ${run.seconds.toFixed(1)}s (${run.summary.trim()})` : 'already there'}`,
    )

    const c = await connect({ database: REGRESSION_DATABASE })
    try {
      const r = await rawQuery(
        c,
        `SELECT c.relkind::text, count(*)::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema' GROUP BY 1`,
      )
      const count = Object.fromEntries(r.rows.map(([k, n]) => [k, Number(n)]))
      // far below what any supported major leaves (17: r 566, i 226, p 85, v 51, S 48, I 26, m 8)
      expect(count.r).toBeGreaterThan(300)
      expect(count.i).toBeGreaterThan(100)
      expect(count.p).toBeGreaterThan(30)
      expect(count.v).toBeGreaterThan(20)
      expect(count.S).toBeGreaterThan(10)
      expect(count.m).toBeGreaterThan(0)
    } finally {
      await c.end()
    }
  })

  it(
    'survives the server’s own dump and restore with an equal schema (O1)',
    { timeout: 600_000 },
    async () => {
      await ensureRegressionDatabase()
      const args = ['--schema-only', '--no-owner', '--no-privileges']
      const dump = await pgDump(REGRESSION_DATABASE, args)
      const copy = await createDatabase('regression_copy')
      // not every object of the suite restores (functions in the missing regress.so, for one), and
      // what does not restore is not in the second dump either: compare the copy with its own copy
      await psql(copy, dump, { onErrorStop: false })
      const first = await pgDump(copy, args)
      const again = await createDatabase('regression_copy2')
      await psql(again, first, { onErrorStop: true })
      expect(firstDifference(normaliseDump(first), normaliseDump(await pgDump(again, args)))).toBeNull()
      expect(first.length).toBeGreaterThan(dump.length * 0.9)
    },
  )
})
