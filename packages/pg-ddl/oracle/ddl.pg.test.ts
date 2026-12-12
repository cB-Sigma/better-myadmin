/**
 * The oracle for the scripts: PostgreSQL's own pg_dump. A database's script is loaded into an empty
 * database and both are dumped; the two dumps must be the same text. The script of the copy must be
 * the script of the original, byte for byte. One relation's script, run after the relation is
 * dropped, must bring back what `pg_dump -t` showed before.
 *
 * BMA_PG_REGRESSION=1 adds the database PostgreSQL's regression suite leaves behind.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import {
  KITCHEN_SINK,
  PAGILA,
  createDatabase,
  createFromTemplate,
  dropCreatedDatabases,
  dropDatabase,
} from '../../../tests/pg/support/database.ts'
import { pgDump, psql } from '../../../tests/pg/support/docker.ts'
import { firstDifference, normaliseDump, pgDumpSchema } from '../../../tests/pg/support/dump.ts'
import { REGRESSION_DATABASE, ensureRegressionDatabase } from '../../../tests/pg/support/regression-db.ts'
import { type ScriptOptions, type Snapshot, aclStatements, scriptWithReport } from '../src/index.ts'
import { objectScriptOf, restore, schemaObjectScriptOf, snapshotOf } from './support.ts'

afterAll(dropCreatedDatabases)

const cornerCases = readFileSync(
  fileURLToPath(new URL('./fixtures/corner-cases.sql', import.meta.url)),
  'utf8',
)

async function cornerDatabase(): Promise<string> {
  const name = await createDatabase('ddl_corner')
  await psql(name, cornerCases)
  return name
}

/**
 * What a script that sets no owners cannot reproduce and `pg_dump --no-owner` still shows: the entry
 * of the `public` schema, written (as a comment only) when its owner is not the initial one. The
 * comparison with owners covers the owner itself.
 */
const withoutPublicSchemaEntry = (dump: string) =>
  dump.replace(
    /--\n-- Name: public; Type: SCHEMA; Schema: -; Owner: -\n--\n\n-- \*not\* creating schema, since initdb creates it\n\n/,
    '',
  )

const PLAIN: ScriptOptions = { owner: false, privileges: false }
const FULL: ScriptOptions = {}

/**
 * Objects of the regression database that are left out of the comparison, each with the reason.
 * The length of this list is the measure of how much of PostgreSQL's DDL the scripts cover.
 */
const REGRESSION_SKIPS: Array<{ object: string; reason: string }> = []

/** `shared`: the source is a database other tests use too, so nothing is run against it. */
function doubleRestore(name: string, source: () => Promise<string>, shared = false) {
  describe(name, () => {
    let database: Promise<string> | undefined
    const original = () => {
      database ??= source()
      return database
    }

    for (const [mode, options] of [
      ['without owners and privileges', PLAIN],
      ['with owners and privileges', FULL],
    ] as const) {
      it(`restores to the same pg_dump ${mode}, and the copy gives the same script`, async () => {
        const a = await original()
        const b = await restore(a, options)
        expect(b.warnings).toEqual([])
        expect(b.model.skipped).toEqual([])
        const dumpOptions = options === FULL ? { owners: true, privileges: true } : {}
        const tidy = options === FULL ? (d: string) => d : withoutPublicSchemaEntry
        const [da, db] = await Promise.all([
          pgDumpSchema(a, dumpOptions),
          pgDumpSchema(b.database, dumpOptions),
        ])
        expect(firstDifference(tidy(da), tidy(db))).toBeNull()
        const again = scriptWithReport(await snapshotOf(b.database), options).sql
        expect(firstDifference(b.sql, again)).toBeNull()
        await dropDatabase(b.database)
      })
    }

    it.skipIf(shared)('with drops, replaces what is there by the same', async () => {
      const a = await source()
      const before = await pgDumpSchema(a, { owners: true, privileges: true })
      const { sql, warnings } = scriptWithReport(await snapshotOf(a), { drop: true, ifNotExists: true })
      expect(warnings).toEqual([])
      await psql(a, sql)
      expect(firstDifference(before, await pgDumpSchema(a, { owners: true, privileges: true }))).toBeNull()
      await dropDatabase(a)
    })
  })
}

doubleRestore('kitchen-sink', () => createFromTemplate(KITCHEN_SINK))
doubleRestore('Pagila', () => createFromTemplate(PAGILA))
doubleRestore('corner cases', cornerDatabase)

describe.runIf(process.env.BMA_PG_REGRESSION === '1')('the regression database', () => {
  it('has nothing on the skip-list', () => {
    expect(REGRESSION_SKIPS).toEqual([])
  })
  doubleRestore(
    'regression',
    async () => {
      await ensureRegressionDatabase()
      return REGRESSION_DATABASE
    },
    true,
  )
})

// ---- one relation at a time -------------------------------------------------------------------

const DROP = {
  table: 'TABLE',
  view: 'VIEW',
  materializedView: 'MATERIALIZED VIEW',
  sequence: 'SEQUENCE',
} as const
const ident = (name: string) => `"${name.replace(/"/g, '""')}"`

function relationsOf(model: Snapshot) {
  const out: Array<{ schema: string; name: string; drop: string }> = []
  for (const o of model.objects) {
    if (o.kind !== 'table' && o.kind !== 'view' && o.kind !== 'materializedView' && o.kind !== 'sequence')
      continue
    const keyword = o.kind === 'table' && o.relkind === 'f' ? 'FOREIGN TABLE' : DROP[o.kind]
    out.push({
      schema: o.schema ?? '',
      name: o.name,
      drop: `DROP ${keyword} ${ident(o.schema ?? '')}.${ident(o.name)} CASCADE;`,
    })
  }
  return out
}

/**
 * A relation created now gets the database's default privileges on top of what its script grants,
 * as any new relation does. They are taken back first, so that the comparison is about the script.
 */
function withoutDefaultPrivileges(model: Snapshot): string {
  const kinds: Record<string, string> = {
    r: 'TABLES',
    S: 'SEQUENCES',
    f: 'FUNCTIONS',
    T: 'TYPES',
    n: 'SCHEMAS',
  }
  const out: string[] = []
  for (const o of model.objects) {
    if (o.kind !== 'defaultPrivileges') continue
    const prefix = `ALTER DEFAULT PRIVILEGES FOR ROLE ${ident(o.role)} ${o.schema === null ? '' : `IN SCHEMA ${ident(o.schema)} `}`
    out.push(
      ...aclStatements({
        on: kinds[o.objectType] ?? '',
        acl: o.defaults,
        defaults: o.entries,
        owner: o.role,
        prefix,
      }),
    )
  }
  return out.join('\n')
}

// these walk every object of a database, dumping it and restoring it object by object: about
// 20 s here, but several times that on a shared CI runner beside the other pg test files
const LOOP_TIMEOUT = 600_000

function singleObjects(name: string, source: () => Promise<string>, except: string[] = []) {
  it(`${name}: every relation's own script brings the relation back as pg_dump -t showed it`, async () => {
    const model = await snapshotOf(await source())
    const fresh = async () => {
      const name = await source()
      await psql(name, withoutDefaultPrivileges(model))
      return name
    }
    let database = await fresh()
    const relations = relationsOf(model).filter((r) => !except.includes(`${r.schema}.${r.name}`))
    expect(relations.length).toBeGreaterThan(0)
    const dumpOf = async (r: { schema: string; name: string }) =>
      normaliseDump(await pgDump(database, ['--schema-only', '-t', `${ident(r.schema)}.${ident(r.name)}`]))
    const failures: string[] = []
    for (const r of relations) {
      let before: string
      try {
        before = await dumpOf(r)
      } catch {
        // dropped with an earlier relation it depended on: carry on in a fresh copy
        await dropDatabase(database)
        database = await fresh()
        before = await dumpOf(r)
      }
      const sql = await objectScriptOf(database, r)
      await psql(database, `${r.drop}\n${sql}`)
      const difference = firstDifference(before, await dumpOf(r))
      if (difference) failures.push(`${r.schema}.${r.name}: ${difference}`)
    }
    expect(failures).toEqual([])
  })
}

describe('single relations', { timeout: LOOP_TIMEOUT }, () => {
  singleObjects('kitchen-sink', () => createFromTemplate(KITCHEN_SINK))
  singleObjects('Pagila', () => createFromTemplate(PAGILA))
  // dropping one of these takes the function its own definition calls with it (the function takes
  // the relation's row type), so its script alone cannot bring it back
  singleObjects('corner cases', cornerDatabase, [
    'corner.loop_default',
    'corner.loop_check',
    'corner.loop_view',
  ])
})

/**
 * A routine or a type alone: dropped (where nothing depends on it) and brought back by its own
 * script, the database must dump as it did before.
 */
function routinesAndTypes(name: string, source: () => Promise<string>) {
  it(`${name}: the script of one routine or type brings it back as pg_dump showed the database`, async () => {
    const database = await source()
    const model = await snapshotOf(database)
    await psql(database, withoutDefaultPrivileges(model))
    const dump = async () => normaliseDump(await pgDump(database, ['--schema-only']))
    const before = await dump()
    const failures: string[] = []
    let scripted = 0
    let restored = 0
    for (const o of model.objects) {
      if ((o.kind !== 'function' && o.kind !== 'type') || o.schema === null) continue
      // a shell type is half a declaration, and a multirange comes with its range
      if (o.kind === 'type' && o.variety === 's') continue
      const qualified = `${ident(o.schema)}.${ident(o.name)}`
      const sql = await schemaObjectScriptOf(
        database,
        o.kind === 'type'
          ? { schema: o.schema, kind: 'type', name: o.name }
          : { schema: o.schema, kind: 'routine', name: o.name, identityArguments: o.identityArguments },
      )
      if (sql === null) {
        failures.push(`${qualified}: no script`)
        continue
      }
      scripted++
      const drop =
        o.kind === 'type'
          ? `DROP ${o.variety === 'd' ? 'DOMAIN' : 'TYPE'} ${qualified};`
          : `DROP ROUTINE ${qualified}(${o.identityArguments});`
      try {
        await psql(database, drop)
      } catch {
        // something depends on it: its script is covered by the database's own
        continue
      }
      try {
        await psql(database, sql)
      } catch (e) {
        failures.push(`${qualified}: ${(e as Error).message.split('\n')[0]}`)
        break
      }
      restored++
      const difference = firstDifference(before, await dump())
      if (difference) {
        failures.push(`${qualified}: ${difference}`)
        break
      }
    }
    expect(failures).toEqual([])
    expect(scripted).toBeGreaterThan(0)
    expect(restored).toBeGreaterThan(0)
  })
}

describe('single routines and types', { timeout: LOOP_TIMEOUT }, () => {
  routinesAndTypes('kitchen-sink', () => createFromTemplate(KITCHEN_SINK))
  routinesAndTypes('Pagila', () => createFromTemplate(PAGILA))
  routinesAndTypes('corner cases', cornerDatabase)
})
