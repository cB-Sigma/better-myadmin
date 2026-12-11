/**
 * The oracle for dumps and loads: PostgreSQL's own pg_dump and psql.
 *
 * A database is the same as another when the server's pg_dump (schema, owners, privileges, rows and
 * sequence positions) prints the same text for both. For each fixture:
 *
 *   - our dump, loaded by psql into an empty database, gives the same database; the dump of that
 *     copy is the dump of the original, byte for byte; rows and checksums per table agree
 *   - the same with INSERT statements in place of COPY blocks
 *   - our dump, loaded by our loader, gives the same database
 *   - the server's pg_dump output (COPY and --inserts), loaded by our loader, gives the same database
 *   - a schema-only dump followed by a data-only dump gives the same database
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  KITCHEN_SINK,
  PAGILA,
  createDatabase,
  createFromTemplate,
  dropCreatedDatabases,
  dropDatabase,
} from '../../../tests/pg/support/database.ts'
import { pgDump, psql } from '../../../tests/pg/support/docker.ts'
import { firstDifference } from '../../../tests/pg/support/dump.ts'
import type { DumpOptions } from '../src/index.ts'
import { everyTypeDatabase } from './every-type.ts'
import { checksums, dumpOf, loadInto, restoredWithLoad, restoredWithPsql, serverDump } from './support.ts'

afterAll(dropCreatedDatabases)

const cornerCases = readFileSync(
  fileURLToPath(new URL('../../pg-ddl/oracle/fixtures/corner-cases.sql', import.meta.url)),
  'utf8',
)

async function cornerDatabase(): Promise<string> {
  const name = await createDatabase('dump_corner')
  await psql(name, cornerCases)
  return name
}

function roundTrips(name: string, source: () => Promise<string>): void {
  describe(name, () => {
    let a = ''
    let expected = ''
    let sums: Record<string, string> = {}

    beforeAll(async () => {
      a = await source()
      expected = await serverDump(a)
      sums = await checksums(a)
    })

    /** The database is what the source is, by the server's pg_dump and by the rows themselves. */
    const same = async (database: string) => {
      expect(firstDifference(expected, await serverDump(database))).toBeNull()
      expect(await checksums(database)).toEqual(sums)
    }

    const modes: Array<[string, DumpOptions]> = [
      ['COPY blocks', {}],
      ['INSERT statements', { data: 'insert' }],
      [
        'multi-row INSERT with column names',
        { data: 'insert', insert: { rowsPerInsert: 50, columnNames: true } },
      ],
    ]
    for (const [label, options] of modes) {
      it(`${label}: psql loads the dump into an equal database, whose dump is the same text`, async () => {
        const script = await dumpOf(a, options)
        const b = await restoredWithPsql(script)
        await same(b)
        expect(firstDifference(script, await dumpOf(b, options))).toBeNull()
        await dropDatabase(b)
      })

      it(`${label}: this package loads the dump into an equal database`, async () => {
        const script = await dumpOf(a, options)
        const c = await restoredWithLoad(script)
        await same(c)
        await dropDatabase(c)
      })
    }

    // pg_dump's own script is not always an exact copy (a child table's columns can change
    // order), so the judge of a load is psql loading the same script
    const variants: Array<[string, string[], { singleTransaction?: boolean }]> = [
      ['pg_dump output (COPY)', [], {}],
      ['pg_dump --inserts output', ['--inserts'], {}],
      [
        'pg_dump --column-inserts --rows-per-insert output, in one transaction',
        ['--column-inserts', '--rows-per-insert=100'],
        { singleTransaction: true },
      ],
    ]
    for (const [label, args, options] of variants) {
      it(`loads the server's ${label} as psql does`, async () => {
        const script = await pgDump(a, args)
        const byPsql = await restoredWithPsql(script)
        const byLoad = await restoredWithLoad(script, options)
        expect(firstDifference(await serverDump(byPsql), await serverDump(byLoad))).toBeNull()
        expect(await checksums(byLoad)).toEqual(await checksums(byPsql))
        await dropDatabase(byPsql)
        await dropDatabase(byLoad)
      })
    }

    it('a schema-only dump and then a data-only dump give an equal database', async () => {
      const schema = await dumpOf(a, { content: 'schema' })
      expect(schema).not.toMatch(/^COPY |^INSERT INTO /m)
      const b = await restoredWithPsql(schema)
      // the schema alone is the server's schema-only dump
      expect(
        firstDifference(await serverDump(a, ['--schema-only']), await serverDump(b, ['--schema-only'])),
      ).toBeNull()
      const data = await dumpOf(a, { content: 'data', disableTriggers: true })
      expect(data).not.toMatch(/^CREATE /m)
      await psql(b, data)
      await same(b)
      // and again through the loader, as INSERT statements, after emptying the tables
      const inserts = await dumpOf(a, {
        content: 'data',
        data: 'insert',
        disableTriggers: true,
        truncate: true,
      })
      await loadInto(b, inserts)
      await same(b)
      await dropDatabase(b)
    })
  })
}

roundTrips('kitchen-sink', () => createFromTemplate(KITCHEN_SINK))
roundTrips('Pagila', () => createFromTemplate(PAGILA))
roundTrips('corner cases', cornerDatabase)
roundTrips('every type, hostile names and text', everyTypeDatabase)
