/**
 * Roles and tablespaces as a script, judged by the server's own `pg_dumpall --globals-only`: the
 * statements written for a set of roles are the ones pg_dumpall writes for them, and a server the
 * script is loaded into prints them back the same.
 *
 * The cluster is shared with every other test, so each run works on roles and a tablespace under a
 * prefix of its own and compares only the statements that name them.
 */
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { connect } from '../../../tests/pg/support/client.ts'
import { dockerExec, psql } from '../../../tests/pg/support/docker.ts'
import { pgTarget } from '../../../tests/pg/support/target.ts'
import { dumpGlobals, pgConnection } from '../src/index.ts'

const major = pgTarget().major
const id = () => `bmag${randomBytes(4).toString('hex')}`
const A = id()
const B = id()
const dir = (p: string) => `/tmp/${p}_ts`

async function globalsOf(prefix: string, role: 'super' | 'plain' = 'super', options = {}) {
  const client = await connect({ role })
  try {
    return await dumpGlobals(pgConnection(client), { only: (n) => n.startsWith(prefix), ...options })
  } finally {
    await client.end()
  }
}

/** The statements of a script, without comments, blank lines and the session settings. */
const statements = (script: string) =>
  script
    .split('\n')
    .filter((l) => l !== '' && !l.startsWith('--') && !l.startsWith('\\') && !/^SET \w+ = /.test(l))

/** What pg_dumpall writes about the roles and tablespaces under a prefix. */
async function oracle(prefix: string): Promise<string[]> {
  const r = await dockerExec(['pg_dumpall', '-U', 'postgres', '--globals-only'])
  if (r.code !== 0) throw new Error(`pg_dumpall exited with ${r.code}:\n${r.stderr}`)
  return statements(r.stdout).filter((l) => l.includes(prefix))
}

const sorted = (lines: string[]) => [...lines].sort()

const fixture = (p: string) => `
CREATE ROLE ${p}_a LOGIN PASSWORD 'pw' CONNECTION LIMIT 3 VALID UNTIL '2030-01-01 00:00:00+00' CREATEDB;
CREATE ROLE "${p} B" NOINHERIT REPLICATION;
CREATE ROLE ${p}_c;
CREATE ROLE ${p}_d;
CREATE ROLE "${p}'q""" LOGIN PASSWORD 'it''s';
COMMENT ON ROLE ${p}_c IS 'it''s c';
GRANT "${p} B" TO ${p}_a WITH ADMIN OPTION;
GRANT ${p}_c TO "${p} B";
GRANT pg_monitor TO ${p}_c;
${major >= 16 ? `GRANT "${p} B" TO ${p}_d WITH INHERIT FALSE, SET FALSE GRANTED BY ${p}_a;` : ''}
ALTER ROLE ${p}_a SET search_path TO public, "x y";
ALTER ROLE ${p}_a SET work_mem = '8MB';
ALTER ROLE "${p} B" SET application_name = 'it''s = b';
GRANT SET ON PARAMETER work_mem TO ${p}_c;
GRANT SET, ALTER SYSTEM ON PARAMETER log_min_duration_statement TO ${p}_a WITH GRANT OPTION;
CREATE TABLESPACE ${p}_ts OWNER ${p}_c LOCATION '${dir(p)}';
ALTER TABLESPACE ${p}_ts SET (random_page_cost = 1.5, seq_page_cost = 1);
GRANT CREATE ON TABLESPACE ${p}_ts TO ${p}_a;
COMMENT ON TABLESPACE ${p}_ts IS 'fast';
CREATE TABLESPACE "${p} plain" LOCATION '${dir(p)}2';
`

async function cleanUp(p: string) {
  const client = await connect()
  try {
    const run = (sql: string) => client.query(sql).catch(() => {})
    await run(`DROP TABLESPACE IF EXISTS ${p}_ts`)
    await run(`DROP TABLESPACE IF EXISTS "${p} plain"`)
    const params = await client.query({
      text: 'SELECT parname FROM pg_parameter_acl WHERE paracl::text LIKE $1',
      values: [`%${p}%`],
      rowMode: 'array',
    })
    const roles = await client.query({
      text: 'SELECT quote_ident(rolname) FROM pg_roles WHERE rolname LIKE $1',
      values: [`${p}%`],
      rowMode: 'array',
    })
    for (const [role] of roles.rows as string[][]) {
      for (const [param] of params.rows as string[][]) {
        await run(`REVOKE ALL ON PARAMETER ${param} FROM ${role} CASCADE`)
      }
    }
    // twice: a role that granted a membership goes only after the roles it granted to
    for (let pass = 0; pass < 2; pass++) {
      for (const [role] of roles.rows as string[][]) await run(`DROP ROLE IF EXISTS ${role}`)
    }
  } finally {
    await client.end()
  }
  await dockerExec(['rm', '-rf', dir(p), `${dir(p)}2`])
}

describe('roles and tablespaces against pg_dumpall --globals-only', () => {
  beforeAll(async () => {
    for (const p of [A, B]) {
      const made = await dockerExec([
        'sh',
        '-c',
        `mkdir -p ${dir(p)} ${dir(p)}2 && chown postgres ${dir(p)} ${dir(p)}2`,
      ])
      if (made.code !== 0) throw new Error(made.stderr)
    }
    await psql('postgres', fixture(A))
  })
  afterAll(async () => {
    await cleanUp(A)
    await cleanUp(B)
  })

  it('writes the statements pg_dumpall writes for the same roles and tablespaces', async () => {
    const ours = await globalsOf(A)
    expect(ours.warnings).toEqual([])
    expect(ours.roles).toBe(5)
    expect(ours.tablespaces).toBe(2)
    expect(sorted(statements(ours.script))).toEqual(sorted(await oracle(A)))
  })

  it('loads through psql into a server that then prints the same', async () => {
    const ours = await globalsOf(A)
    await psql('postgres', ours.script.replaceAll(A, B))
    const before = await oracle(A)
    const after = (await oracle(B)).map((l) => l.replaceAll(B, A))
    expect(sorted(after)).toEqual(sorted(before))
    // and this package reads the loaded server back as the script it was loaded from
    const again = await globalsOf(B)
    expect(statements(again.script.replaceAll(B, A))).toEqual(statements(ours.script))
  })

  it('leaves out what the options name', async () => {
    const bare = await globalsOf(A, 'super', { passwords: false, comments: false, privileges: false })
    expect(bare.script).not.toMatch(/PASSWORD|COMMENT ON|ON PARAMETER|ON TABLESPACE/)
    expect(bare.script).toContain(`CREATE TABLESPACE ${A}_ts`)
    const rolesOnly = await globalsOf(A, 'super', { tablespaces: false })
    expect(rolesOnly.script).not.toContain('TABLESPACE')
    expect(rolesOnly.tablespaces).toBe(0)
    const spacesOnly = await globalsOf(A, 'super', { roles: false })
    expect(spacesOnly.script).not.toMatch(/CREATE ROLE|GRANT "?\w+ B"? TO/)
    expect(spacesOnly.tablespaces).toBe(2)
  })

  it('writes the settings a role has in one database as pg_dump writes them with that database', async () => {
    const db = `${A}_db`
    await psql('postgres', `CREATE DATABASE ${db};`)
    try {
      await psql(
        'postgres',
        `ALTER ROLE ${A}_a IN DATABASE ${db} SET work_mem = '4MB';
         ALTER ROLE ${A}_a IN DATABASE ${db} SET search_path TO public, "x y";
         ALTER ROLE "${A} B" IN DATABASE ${db} SET application_name = 'it''s here';`,
      )
      // not unless asked for: pg_dumpall --globals-only does not write them either
      expect((await globalsOf(A)).script).not.toContain('IN DATABASE')
      const ours = await globalsOf(A, 'super', { databaseSettings: true })
      const mine = statements(ours.script).filter((l) => l.includes(' IN DATABASE '))
      expect(mine).toHaveLength(3)
      const r = await dockerExec(['pg_dump', '-U', 'postgres', '--create', '--schema-only', db])
      if (r.code !== 0) throw new Error(`pg_dump exited with ${r.code}:\n${r.stderr}`)
      const theirs = statements(r.stdout).filter((l) => l.includes(' IN DATABASE '))
      expect(sorted(mine)).toEqual(sorted(theirs))
      // everything else of the script is what it was without them
      expect(statements(ours.script).filter((l) => !l.includes(' IN DATABASE '))).toEqual(
        statements((await globalsOf(A)).script),
      )
    } finally {
      await psql('postgres', `DROP DATABASE IF EXISTS ${db} WITH (FORCE);`)
    }
  })

  it('gives a role that is no superuser the script without password hashes, and says so', async () => {
    const r = await globalsOf(A, 'plain')
    expect(r.warnings).toEqual(['Passwords are left out: only a superuser can read them.'])
    expect(r.script).not.toContain('PASSWORD')
    const want = (await oracle(A)).map((l) => l.replace(/ PASSWORD '[^']*(?:''[^']*)*'/, ''))
    expect(sorted(statements(r.script))).toEqual(sorted(want))
  })
})
