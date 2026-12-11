import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { connect, rawQuery, rawScript, serverVersionNum } from './support/client.ts'
import { createDatabase, dropCreatedDatabases, dropDatabase } from './support/database.ts'
import { pgDumpVersion, psql, psqlValue } from './support/docker.ts'
import { PG_ROLES, type PgRole, pgTarget } from './support/target.ts'

// The support code itself, on the selected major: connection tiers, raw-text results, throwaway
// databases, and the server's own client programs.
const target = pgTarget()
let client: pg.Client

beforeAll(async () => {
  client = await connect()
})
afterAll(async () => {
  await client.end()
  await dropCreatedDatabases()
})

describe(`PostgreSQL ${target.major} test target`, () => {
  it('is the major the run asked for, server and client programs alike', async () => {
    expect(Math.floor((await serverVersionNum(client)) / 10000)).toBe(target.major)
    expect(await pgDumpVersion()).toMatch(new RegExp(`^pg_dump \\(PostgreSQL\\) ${target.major}[.\\w]`))
  })

  it('has the three role tiers of docker/seed/pg/10-roles.sql', async () => {
    for (const role of Object.keys(PG_ROLES) as PgRole[]) {
      const c = await connect({ role })
      try {
        const r = await rawQuery(
          c,
          `SELECT current_user::text, rolsuper::text, rolcreatedb::text, pg_has_role(current_user, 'pg_monitor', 'MEMBER')::text
             FROM pg_roles WHERE rolname = current_user`,
        )
        expect(r.rows[0]).toEqual(
          {
            super: ['postgres', 'true', 'true', 'true'],
            test: ['bma_test', 'false', 'true', 'false'],
            managed: ['bma_managed', 'false', 'true', 'true'],
            plain: ['bma_plain', 'false', 'false', 'false'],
          }[role],
        )
      } finally {
        await c.end()
      }
    }
  })

  it('refuses a non-superuser what a managed service refuses', async () => {
    const c = await connect({ role: 'managed' })
    try {
      await expect(c.query('SELECT rolpassword FROM pg_authid')).rejects.toMatchObject({ code: '42501' })
      // pg_monitor reads every session and setting
      expect(
        (await rawQuery(c, 'SELECT count(*) FROM pg_stat_activity WHERE query IS NOT NULL')).rows[0]![0],
      ).toMatch(/^\d+$/)
    } finally {
      await c.end()
    }
  })

  it('preloads pg_stat_statements', async () => {
    expect((await rawQuery(client, 'SHOW shared_preload_libraries')).rows[0]![0]).toContain(
      'pg_stat_statements',
    )
    expect((await rawQuery(client, 'SELECT count(*) >= 0 FROM pg_stat_statements')).rows[0]![0]).toBe('t')
  })

  it('returns every value as the server text, with the column origins', async () => {
    const r = await rawQuery(
      client,
      `SELECT 9007199254740993::int8 AS n, 0.1::numeric + 0.2 AS n, '2024-02-29 12:00:00+00'::timestamptz AS ts,
              '{"a": 1}'::jsonb AS j, true AS b, NULL::int AS z, ARRAY[1, NULL, 3] AS a, '\\xdeadbeef'::bytea AS raw,
              c.relname FROM pg_class c WHERE c.oid = 'pg_class'::regclass`,
    )
    // two columns named "n" stay apart (rowMode: 'array')
    expect(r.fields.map((f) => f.name)).toEqual(['n', 'n', 'ts', 'j', 'b', 'z', 'a', 'raw', 'relname'])
    const [n1, n2, ts, j, b, z, a, bytes, relname] = r.rows[0]!
    expect([n1, n2, j, b, z, a, bytes, relname]).toEqual([
      '9007199254740993',
      '0.3',
      '{"a": 1}',
      't',
      null,
      '{1,NULL,3}',
      '\\xdeadbeef',
      'pg_class',
    ])
    expect(ts).toMatch(/^2024-02-29 \d\d:00:00[+-]\d\d/)
    // an expression has no origin; a table column names its table and attribute number
    expect(r.fields[0]).toMatchObject({ tableID: 0, columnID: 0, dataTypeID: 20 })
    expect(r.fields[8]!.tableID).toBe(1259)
    expect(r.fields[8]!.columnID).toBeGreaterThan(0)
  })

  it('returns one result per statement of a script', async () => {
    const results = await rawScript(
      client,
      "SELECT 1 AS a; SELECT 'x' AS b, 'y' AS c; SET search_path = pg_catalog; RESET search_path",
    )
    expect(results.map((r) => r.command)).toEqual(['SELECT', 'SELECT', 'SET', 'RESET'])
    expect(results[1]!.rows).toEqual([['x', 'y']])
  })

  it('creates and drops throwaway databases, also with sessions still connected', async () => {
    const name = await createDatabase('smoke', { owner: 'bma_test' })
    const c = await connect({ database: name, role: 'test' })
    await c.query('CREATE TABLE t (id int PRIMARY KEY)')
    expect((await rawQuery(c, 'SELECT current_database()')).rows[0]![0]).toBe(name)
    await dropDatabase(name)
    await c.end().catch(() => {})
    expect(
      (await rawQuery(client, 'SELECT count(*) FROM pg_database WHERE datname = $1', [name])).rows[0]![0],
    ).toBe('0')
  })

  it("runs the server's psql, and fails on the first error when asked to", async () => {
    const name = await createDatabase('smoke_psql')
    await psql(name, 'CREATE TABLE a (x int);\n\\copy a FROM stdin\n1\n2\n\\.\nSELECT 1 AS one \\gset\n')
    expect(await psqlValue(name, 'SELECT sum(x) FROM a')).toBe('3')
    await expect(psql(name, 'SELECT 1/0; CREATE TABLE never (x int);')).rejects.toThrow(/division by zero/)
    const lenient = await psql(name, 'SELECT 1/0;\nCREATE TABLE after_error (x int);', { onErrorStop: false })
    expect(lenient.stderr).toContain('division by zero')
    expect(await psqlValue(name, "SELECT to_regclass('after_error') IS NOT NULL")).toBe('t')
  })
})
