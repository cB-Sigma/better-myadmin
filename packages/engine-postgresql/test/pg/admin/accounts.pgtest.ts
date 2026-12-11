import type { Session } from '@bettermyadmin/engine-api/server'
import pgDriver from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AccountChange, PgAccountsPort } from '../../../src/server/admin/accounts.ts'
import { REDACTED } from '../../../src/server/admin/role-sql.ts'
import { PgEngineError } from '../../../src/server/errors.ts'
import { createPostgresqlEngine } from '../../../src/server/index.ts'
import { pg } from '../../../src/server/session.ts'
import { atLeast, major } from '../../../src/server/version.ts'
import {
  HOST,
  PLAIN,
  PORT,
  SUPER,
  admin,
  collector,
  dbScope,
  dropDatabase,
  freshDatabase,
  named,
  request,
} from '../support.ts'

/**
 * Roles, memberships and privileges against a real server, as a superuser and as a role with no
 * attributes. Every role of this file starts with P and is dropped at the end.
 */
const DB = named('adm_accounts')
const P = `bma_adm_${process.pid}_`
const engine = createPostgresqlEngine()
const accounts = engine.feature('accounts') as PgAccountsPort
const log = collector()

let s: Session
let plain: Session
let v = 0

async function canLogin(user: string, password: string): Promise<true | string> {
  const client = new pgDriver.Client({ host: HOST, port: PORT, user, password, database: DB })
  try {
    await client.connect()
    return true
  } catch (e) {
    return (e as { code?: string }).code ?? String(e)
  } finally {
    await client.end().catch(() => {})
  }
}

const kindOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p
    return 'no error'
  } catch (e) {
    return e instanceof PgEngineError ? e.engineError.kind : `not an engine error: ${String(e)}`
  }
}

async function dropRoles(): Promise<void> {
  await admin(
    DB,
    `DO $$ DECLARE r record; BEGIN
       FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE '${P.replace(/_/g, '\\_')}%' LOOP
         EXECUTE format('DROP OWNED BY %I CASCADE', r.rolname);
       END LOOP;
       FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE '${P.replace(/_/g, '\\_')}%' LOOP
         EXECUTE format('DROP ROLE %I', r.rolname);
       END LOOP;
     END $$`,
  )
}

beforeAll(async () => {
  await freshDatabase(DB)
  await dropRoles()
  await admin(
    DB,
    `CREATE SCHEMA app;
     CREATE TABLE app.item (id int PRIMARY KEY, label text, secret text);
     CREATE SEQUENCE app.item_seq;
     CREATE FUNCTION app.add(a integer, b integer) RETURNS integer LANGUAGE sql AS 'SELECT a + b';
     CREATE FUNCTION app.add(a text, b text) RETURNS text LANGUAGE sql AS 'SELECT a || b';
     CREATE TYPE app.mood AS ENUM ('ok', 'sad');
     GRANT USAGE ON SCHEMA app TO "${PLAIN.user}"`,
  )
  s = await engine.connector.openDedicated(request(dbScope(DB), { log }))
  plain = await engine.connector.openDedicated(request(dbScope(DB), { creds: PLAIN }))
  v = s.identity.versionInt
})
afterAll(async () => {
  s?.destroy()
  plain?.destroy()
  await engine.connector.closeAll()
  await dropRoles()
  await dropDatabase(DB)
})

describe('roles', () => {
  it('lists every role with its attributes, for any role', async () => {
    for (const session of [s, plain]) {
      const roles = await accounts.roles(session)
      const su = roles.find((r) => r.name === SUPER.user)
      expect(su).toMatchObject({ superuser: true, login: true, predefined: false, connectionLimit: -1 })
      expect(roles.find((r) => r.name === 'pg_monitor')).toMatchObject({ predefined: true, login: false })
      // pg_monitor is a member of the statistics roles: memberships are read in both directions
      expect(roles.find((r) => r.name === 'pg_monitor')?.memberOf.map((m) => m.role)).toContain(
        'pg_read_all_stats',
      )
      expect(roles.find((r) => r.name === 'pg_read_all_stats')?.members.map((m) => m.member)).toContain(
        'pg_monitor',
      )
      expect(roles.find((r) => r.name === PLAIN.user)).toMatchObject({ superuser: false, login: true })
    }
    const list = await accounts.list(plain)
    expect(list.find((a) => a.name === 'pg_monitor')).toMatchObject({ canLogin: false })
    expect(await accounts.role(s, `${P}nobody`)).toBeNull()
  })

  it('stores for a password that is not ASCII the verifier the server would make itself (SASLprep)', async () => {
    const name = `${P}prep`
    // RFC 4013: the soft hyphen maps to nothing, so this password is "IX"; U+2168 normalises to it too
    const password = 'I\u00adX'
    log.entries.length = 0
    await accounts.apply(s, { kind: 'create-role', role: { name, login: true, password } })
    expect(JSON.stringify(log.entries)).not.toContain(password)
    expect(JSON.stringify(log.entries)).not.toContain('SCRAM-SHA-256$')
    // a client that does not prepare (node-postgres as it is) gets in with the prepared text only,
    // which is what the server compares with: psql, which prepares, takes all three spellings
    expect(await canLogin(name, 'IX')).toBe(true)
    expect(await canLogin(name, 'ix')).toBe('28P01')
    // this package's own connections prepare, as libpq does
    for (const typed of [password, 'IX', '\u2168']) {
      const session = await engine.connector.open(
        request(dbScope(DB), { creds: { user: name, password: typed } }),
      )
      expect((await session.account?.())?.user).toBe(name)
      session.release()
    }
    await expect(
      engine.connector.open(request(dbScope(DB), { creds: { user: name, password: 'iX' } })),
    ).rejects.toBeDefined()
    // a password SASLprep refuses (a control character) is hashed as it is, by the server and here
    const odd = 'p\u0007w'
    await accounts.apply(s, { kind: 'alter-role', name, change: { password: odd } })
    expect(await canLogin(name, odd)).toBe(true)
    await accounts.apply(s, { kind: 'drop-roles', names: [name] })
  })

  it('creates a role from a previewed change, and never sends or shows the clear password', async () => {
    const change: AccountChange = {
      kind: 'create-role',
      role: {
        name: `${P}App "One"`,
        login: true,
        connectionLimit: 3,
        validUntil: '2099-12-31 00:00:00+00',
        password: 'S3cret-clear-text',
        comment: "the app's login",
        memberOf: ['pg_read_all_data'],
      },
    }
    const preview = await accounts.preview(s, change)
    expect(preview[0]).toContain(
      `CREATE ROLE "${P}App ""One""" WITH LOGIN CONNECTION LIMIT 3 PASSWORD '${REDACTED}'`,
    )
    expect(preview[1]).toBe(`COMMENT ON ROLE "${P}App ""One""" IS 'the app''s login'`)
    log.entries.length = 0
    expect(await accounts.apply(s, change)).toEqual(preview)
    expect(await canLogin(`${P}App "One"`, 'S3cret-clear-text')).toBe(true)
    // a verifier went over the wire, not the password
    expect(JSON.stringify(log.entries)).not.toContain('S3cret-clear-text')
    // … and the log holds neither: the statement is recorded masked and marked
    expect(JSON.stringify(log.entries)).not.toContain('SCRAM-SHA-256$')
    expect(
      log.entries.some((e) => e.redacted === true && e.query.text.includes(`PASSWORD '${REDACTED}'`)),
    ).toBe(true)
    expect(
      await pg(s).value(
        'SELECT rolpassword FROM pg_catalog.pg_authid WHERE rolname = $1',
        [`${P}App "One"`],
        'test',
      ),
    ).toMatch(/^SCRAM-SHA-256\$4096:/)
    const role = await accounts.role(s, `${P}App "One"`)
    expect(role).toMatchObject({
      login: true,
      superuser: false,
      connectionLimit: 3,
      comment: "the app's login",
    })
    expect(role?.validUntil).toMatch(/^2099-12-31/)
    expect(role?.memberOf.map((m) => m.role)).toEqual(['pg_read_all_data'])
  })

  it('alters attributes, password and name in one transaction', async () => {
    const name = `${P}alter`
    await accounts.apply(s, { kind: 'create-role', role: { name, login: true, password: 'first-pw' } })
    const applied = await accounts.apply(s, {
      kind: 'alter-role',
      name,
      change: {
        createDb: true,
        connectionLimit: -1,
        validUntil: null,
        password: 'second-pw',
        comment: 'x',
        rename: `${name}2`,
      },
    })
    expect(applied).toHaveLength(3)
    expect(applied.join('\n')).not.toContain('second-pw')
    expect(await canLogin(`${name}2`, 'second-pw')).toBe(true)
    expect(await accounts.role(s, name)).toBeNull()
    expect(await accounts.role(s, `${name}2`)).toMatchObject({
      createDb: true,
      comment: 'x',
      validUntil: 'infinity',
    })
    // a statement that fails undoes the ones before it
    expect(
      await kindOf(
        accounts.apply(s, {
          kind: 'alter-role',
          name: `${name}2`,
          change: { createDb: false, rename: SUPER.user },
        }),
      ),
    ).toBe('conflict')
    expect(await accounts.role(s, `${name}2`)).toMatchObject({ createDb: true })
    await accounts.apply(s, { kind: 'alter-role', name: `${name}2`, change: { password: null } })
    expect(await canLogin(`${name}2`, 'second-pw')).not.toBe(true)
  })

  it('lets a role change its own password', async () => {
    const name = `${P}own`
    await accounts.apply(s, { kind: 'create-role', role: { name, login: true, password: 'old-pw' } })
    const own = await engine.connector.openDedicated(
      request(dbScope(DB), { creds: { user: name, password: 'old-pw' } }),
    )
    try {
      await accounts.changeOwnPassword(own, 'new-pw')
    } finally {
      own.destroy()
    }
    expect(await canLogin(name, 'new-pw')).toBe(true)
    expect(await canLogin(name, 'old-pw')).toBe('28P01')
  })

  it('grants and revokes memberships with the options of the version', async () => {
    const group = `${P}group`
    const member = `${P}member`
    await accounts.apply(s, { kind: 'create-role', role: { name: group } })
    await accounts.apply(s, { kind: 'create-role', role: { name: member, login: true } })
    await accounts.apply(s, { kind: 'membership', action: 'grant', role: group, member, admin: true })
    const pg16 = atLeast(v, major(16))
    expect((await accounts.role(s, member))?.memberOf).toEqual([
      {
        role: group,
        member,
        grantor: SUPER.user,
        admin: true,
        inherit: pg16 ? true : null,
        set: pg16 ? true : null,
      },
    ])
    expect((await accounts.role(s, group))?.members.map((m) => m.member)).toEqual([member])
    await accounts.apply(s, {
      kind: 'membership',
      action: 'revoke',
      role: group,
      member,
      optionOnly: 'admin',
    })
    expect((await accounts.role(s, member))?.memberOf[0]).toMatchObject({ admin: false })
    if (pg16) {
      await accounts.apply(s, {
        kind: 'membership',
        action: 'grant',
        role: group,
        member,
        inherit: false,
        set: false,
      })
      expect((await accounts.role(s, member))?.memberOf[0]).toMatchObject({ inherit: false, set: false })
    } else {
      expect(
        await kindOf(
          accounts.preview(s, { kind: 'membership', action: 'grant', role: group, member, set: false }),
        ),
      ).toBe('other')
    }
    await accounts.apply(s, { kind: 'membership', action: 'revoke', role: group, member })
    expect((await accounts.role(s, member))?.memberOf).toEqual([])
  })

  it('stores settings for a role, and for a role in a database', async () => {
    const name = `${P}settings`
    await accounts.apply(s, { kind: 'create-role', role: { name } })
    await accounts.apply(s, {
      kind: 'setting',
      role: name,
      name: 'search_path',
      value: 'app, "Other One", public',
    })
    await accounts.apply(s, { kind: 'setting', role: name, database: DB, name: 'work_mem', value: '8MB' })
    expect((await accounts.role(s, name))?.settings).toEqual([
      { database: null, name: 'search_path', value: 'app, "Other One", public' },
      { database: DB, name: 'work_mem', value: '8MB' },
    ])
    await accounts.apply(s, { kind: 'setting', role: name, name: 'search_path', value: null })
    expect((await accounts.role(s, name))?.settings).toEqual([
      { database: DB, name: 'work_mem', value: '8MB' },
    ])
    expect(await kindOf(accounts.preview(s, { kind: 'setting', role: name, name: 'a b', value: '1' }))).toBe(
      'other',
    )
  })

  it('is refused by the server for a role without CREATEROLE, as a permission error', async () => {
    expect(await kindOf(accounts.apply(plain, { kind: 'create-role', role: { name: `${P}denied` } }))).toBe(
      'permission',
    )
    expect(
      await kindOf(accounts.apply(plain, { kind: 'alter-role', name: SUPER.user, change: { login: false } })),
    ).toBe('permission')
    expect(await accounts.role(s, `${P}denied`)).toBeNull()
  })
})

describe('privileges', () => {
  const reader = `${P}reader`
  beforeAll(async () => {
    await accounts.apply(s, { kind: 'create-role', role: { name: reader } })
  })

  it('reads the built-in defaults of an object without an ACL, then the ACL it gets', async () => {
    const target = { kind: 'table', schema: 'app', name: 'item' } as const
    const before = await accounts.privileges(s, target)
    expect(before.owner).toBe(SUPER.user)
    expect(before.explicit).toBe(false)
    expect(before.entries).toHaveLength(1)
    expect(before.entries[0]?.grantee).toBe(SUPER.user)
    expect(before.available).toContain('TRUNCATE')
    expect(before.available.includes('MAINTAIN')).toBe(atLeast(v, major(17)))
    const change: AccountChange = {
      kind: 'privilege',
      action: 'grant',
      target,
      privileges: ['SELECT', 'UPDATE'],
      grantees: [reader, null],
      grantOption: false,
    }
    expect(await accounts.preview(s, change)).toEqual([
      `GRANT SELECT, UPDATE ON TABLE "app"."item" TO "${reader}", PUBLIC`,
    ])
    await accounts.apply(s, change)
    const after = await accounts.privileges(plain, target)
    expect(after.explicit).toBe(true)
    expect(after.entries.find((e) => e.grantee === reader)).toEqual({
      grantee: reader,
      grantor: SUPER.user,
      privileges: [
        { privilege: 'SELECT', grantable: false },
        { privilege: 'UPDATE', grantable: false },
      ],
    })
    expect(after.entries.find((e) => e.grantee === null)?.privileges.map((p) => p.privilege)).toEqual([
      'SELECT',
      'UPDATE',
    ])
    await accounts.apply(s, {
      kind: 'privilege',
      action: 'revoke',
      target,
      privileges: 'ALL',
      grantees: [null],
    })
    expect((await accounts.privileges(s, target)).entries.some((e) => e.grantee === null)).toBe(false)
  })

  it('grants on columns, sequences, routines, types, schemas and the database', async () => {
    const grant = (target: Extract<AccountChange, { kind: 'privilege' }>['target'], privileges: string[]) =>
      accounts.apply(s, {
        kind: 'privilege',
        action: 'grant',
        target,
        privileges,
        grantees: [reader],
        grantOption: true,
      })
    const granted = async (target: Parameters<typeof accounts.privileges>[1]) =>
      (await accounts.privileges(s, target)).entries
        .find((e) => e.grantee === reader)
        ?.privileges.map((p) => `${p.privilege}${p.grantable ? '*' : ''}`)

    const column = { kind: 'column', schema: 'app', table: 'item', column: 'secret' } as const
    expect((await accounts.privileges(s, column)).entries).toEqual([])
    await grant(column, ['SELECT'])
    expect(await granted(column)).toEqual(['SELECT*'])

    const sequence = { kind: 'sequence', schema: 'app', name: 'item_seq' } as const
    await grant(sequence, ['USAGE'])
    expect(await granted(sequence)).toEqual(['USAGE*'])

    // two routines share the name: the argument list picks one
    const fn = { kind: 'function', schema: 'app', name: 'add', args: 'a integer, b integer' } as const
    await accounts.apply(s, {
      kind: 'privilege',
      action: 'revoke',
      target: fn,
      privileges: 'ALL',
      grantees: [null],
    })
    await grant(fn, ['EXECUTE'])
    expect(await granted(fn)).toEqual(['EXECUTE*'])
    expect((await accounts.privileges(s, { ...fn, args: 'a text, b text' })).explicit).toBe(false)
    expect(await kindOf(grant({ ...fn, args: 'a integer); DROP TABLE app.item; --' }, ['EXECUTE']))).toBe(
      'not-found',
    )
    expect(await kindOf(accounts.privileges(s, { ...fn, args: 'bigint' }))).toBe('not-found')

    const type = { kind: 'type', schema: 'app', name: 'mood' } as const
    await grant(type, ['USAGE'])
    expect(await granted(type)).toEqual(['USAGE*'])

    await grant({ kind: 'schema', schema: 'app' }, ['USAGE', 'CREATE'])
    expect(await granted({ kind: 'schema', schema: 'app' })).toEqual(['USAGE*', 'CREATE*'])

    await grant({ kind: 'database', name: DB }, ['CONNECT', 'TEMP'])
    expect((await granted({ kind: 'database', name: DB }))?.sort()).toEqual(['CONNECT*', 'TEMPORARY*'])

    expect(await kindOf(accounts.privileges(s, { kind: 'table', schema: 'app', name: 'nope' }))).toBe(
      'not-found',
    )
    expect(
      await kindOf(
        accounts.preview(s, {
          kind: 'privilege',
          action: 'grant',
          target: type,
          privileges: ['SELECT'],
          grantees: [reader],
        }),
      ),
    ).toBe('other')
  })

  it('grants on a configuration parameter from PostgreSQL 15', async () => {
    const target = { kind: 'parameter', name: 'log_min_duration_statement' } as const
    if (!atLeast(v, major(15))) {
      expect(await accounts.privileges(s, target)).toMatchObject({ entries: [], available: [] })
      return
    }
    expect((await accounts.privileges(s, target)).entries.some((e) => e.grantee === reader)).toBe(false)
    await accounts.apply(s, {
      kind: 'privilege',
      action: 'grant',
      target,
      privileges: ['SET'],
      grantees: [reader],
    })
    expect(
      (await accounts.privileges(s, target)).entries.find((e) => e.grantee === reader)?.privileges,
    ).toEqual([{ privilege: 'SET', grantable: false }])
    await accounts.apply(s, {
      kind: 'privilege',
      action: 'revoke',
      target,
      privileges: 'ALL',
      grantees: [reader],
    })
  })

  it('grants and revokes on many objects at once, in one transaction', async () => {
    const many = `${P}many`
    await accounts.apply(s, { kind: 'create-role', role: { name: many } })
    await admin(
      DB,
      `CREATE SCHEMA bulk;
       CREATE TABLE bulk.a (id int); CREATE TABLE bulk."B" (id int); CREATE VIEW bulk.v AS SELECT 1 AS x;
       CREATE SEQUENCE bulk.s1; CREATE SEQUENCE bulk.s2;
       CREATE FUNCTION bulk.f(n integer) RETURNS integer LANGUAGE sql AS 'SELECT n'`,
    )
    const listed = await accounts.grantable(s, 'bulk')
    expect(listed.truncated).toBe(false)
    expect(listed.objects.map((o) => `${o.target.kind}:${o.name}:${o.type}`)).toEqual([
      'schema:bulk:schema',
      'table:B:table',
      'table:a:table',
      'table:v:view',
      'sequence:s1:sequence',
      'sequence:s2:sequence',
      'function:f(n integer):function',
    ])
    expect(listed.kinds.find((k) => k.kind === 'function')).toMatchObject({
      privileges: ['EXECUTE'],
      wholeKind: 'routines',
    })
    const granted = async (target: Parameters<typeof accounts.privileges>[1]) =>
      ((await accounts.privileges(s, target)).entries.find((e) => e.grantee === many)?.privileges ?? []).map(
        (p) => `${p.privilege}${p.grantable ? '*' : ''}`,
      )
    const change: AccountChange = {
      kind: 'privilege-many',
      action: 'grant',
      objects: [
        { kind: 'table', schema: 'bulk', name: 'a' },
        { kind: 'table', schema: 'bulk', name: 'B' },
        { kind: 'table', schema: 'bulk', name: 'v' },
        { kind: 'function', schema: 'bulk', name: 'f', args: 'n integer' },
      ],
      allIn: { schema: 'bulk', kinds: ['sequences'] },
      privileges: ['SELECT'],
      grantees: [many],
      grantOption: true,
    }
    expect(await kindOf(accounts.preview(s, change))).toBe('other')
    change.objects = change.objects.filter((o) => o.kind !== 'function')
    const steps = await accounts.previewChange(s, { ...change })
    expect(steps.map((q) => q.text)).toEqual([
      `GRANT SELECT ON ALL SEQUENCES IN SCHEMA "bulk" TO "${many}" WITH GRANT OPTION`,
      `GRANT SELECT ON TABLE "bulk"."a", "bulk"."B", "bulk"."v" TO "${many}" WITH GRANT OPTION`,
    ])
    expect(steps[0]?.step?.classes).toEqual(['metadata'])
    expect(steps[0]?.step?.warnings?.length).toBeGreaterThan(0)
    await accounts.applyChange(s, { ...change })
    expect(await granted({ kind: 'table', schema: 'bulk', name: 'B' })).toEqual(['SELECT*'])
    expect(await granted({ kind: 'table', schema: 'bulk', name: 'v' })).toEqual(['SELECT*'])
    expect(await granted({ kind: 'sequence', schema: 'bulk', name: 's2' })).toEqual(['SELECT*'])

    // EXECUTE on the routine by its argument list; an argument list the server does not know is refused
    const fn = { kind: 'function', schema: 'bulk', name: 'f', args: 'n integer' } as const
    await accounts.applyChange(s, {
      kind: 'privilege-many',
      action: 'grant',
      objects: [fn],
      privileges: ['EXECUTE'],
      grantees: [many],
    })
    expect(await granted(fn)).toEqual(['EXECUTE'])
    expect(
      await kindOf(
        accounts.applyChange(s, {
          kind: 'privilege-many',
          action: 'grant',
          objects: [{ ...fn, args: 'n integer); DROP TABLE bulk.a; --' }],
          privileges: ['EXECUTE'],
          grantees: [many],
        }),
      ),
    ).toBe('not-found')

    // one failing statement leaves every object as it was
    expect(
      await kindOf(
        accounts.applyChange(s, {
          kind: 'privilege-many',
          action: 'revoke',
          objects: [
            { kind: 'table', schema: 'bulk', name: 'a' },
            { kind: 'table', schema: 'bulk', name: 'gone' },
          ],
          allIn: { schema: 'bulk', kinds: ['sequences'] },
          privileges: 'ALL',
          grantees: [many],
        }),
      ),
    ).not.toBe('no error')
    expect(await granted({ kind: 'sequence', schema: 'bulk', name: 's1' })).toEqual(['SELECT*'])

    await accounts.applyChange(s, {
      kind: 'privilege-many',
      action: 'revoke',
      objects: [{ kind: 'schema', schema: 'bulk' }],
      allIn: { schema: 'bulk', kinds: ['tables', 'sequences', 'routines'] },
      privileges: 'ALL',
      grantees: [many],
      cascade: true,
    })
    expect(await granted({ kind: 'table', schema: 'bulk', name: 'a' })).toEqual([])
    expect(await granted({ kind: 'sequence', schema: 'bulk', name: 's1' })).toEqual([])
    expect(await granted(fn)).toEqual([])
  })

  it('lists every explicit grant to a role', async () => {
    const t = await accounts.grantsTo(s, reader)
    expect(t.columns.map((c) => c.name)).toEqual([
      'kind',
      'schema',
      'name',
      'column',
      'privilege',
      'grantable',
      'grantor',
    ])
    const lines = t.rows.map((r) => r.slice(0, 5).join('|'))
    expect(lines).toEqual(
      expect.arrayContaining([
        `database||${DB}||CONNECT`,
        'schema|app|||USAGE',
        'table|app|item||SELECT',
        'column|app|item|secret|SELECT',
        'sequence|app|item_seq||USAGE',
        'function|app|add(a integer, b integer)||EXECUTE',
        'type|app|mood||USAGE',
      ]),
    )
    expect((await accounts.grantsTo(s, `${P}nobody`)).rows).toEqual([])
    // PUBLIC: what everybody has explicitly
    expect((await accounts.grantsTo(plain, null)).rows.length).toBeGreaterThan(0)
  })

  it('sets and reads default privileges', async () => {
    const change: AccountChange = {
      kind: 'default-privilege',
      action: 'grant',
      forRole: SUPER.user,
      inSchema: 'app',
      objects: 'tables',
      privileges: ['SELECT'],
      grantees: [reader],
    }
    await accounts.apply(s, change)
    const mine = (await accounts.defaultPrivileges(plain)).filter((d) => d.schema === 'app')
    expect(mine).toEqual([
      {
        role: SUPER.user,
        schema: 'app',
        objects: 'tables',
        entries: [
          { grantee: reader, grantor: SUPER.user, privileges: [{ privilege: 'SELECT', grantable: false }] },
        ],
      },
    ])
    await accounts.apply(s, { ...change, action: 'revoke' })
    expect((await accounts.defaultPrivileges(s)).filter((d) => d.schema === 'app')).toEqual([])
  })

  it('reassigns and drops what a role owns, then the role', async () => {
    const owner = `${P}owner`
    await accounts.apply(s, { kind: 'create-role', role: { name: owner } })
    await admin(DB, `CREATE TABLE app.owned (id int); ALTER TABLE app.owned OWNER TO "${owner}"`)
    // a role that owns something is not dropped
    expect(await kindOf(accounts.apply(s, { kind: 'drop-roles', names: [owner] }))).not.toBe('no error')
    await accounts.apply(s, { kind: 'reassign-owned', from: [owner], to: SUPER.user })
    expect((await accounts.privileges(s, { kind: 'table', schema: 'app', name: 'owned' })).owner).toBe(
      SUPER.user,
    )
    await accounts.apply(s, { kind: 'drop-owned', roles: [owner, reader], cascade: true })
    expect((await accounts.grantsTo(s, reader)).rows).toEqual([])
    expect(
      await accounts.apply(s, { kind: 'drop-roles', names: [owner, reader, `${P}never`], ifExists: true }),
    ).toEqual([`DROP ROLE IF EXISTS "${owner}", "${reader}", "${P}never"`])
    expect(await accounts.role(s, reader)).toBeNull()
  })
})
