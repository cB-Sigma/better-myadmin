import type { Credentials, Session } from '@bettermyadmin/engine-api/server'
import pgDriver from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresqlEngine } from '../../src/server/index.ts'
import { LoginProvisionError, type PgLoginProvisioner } from '../../src/server/provision.ts'
import { atLeast, major } from '../../src/server/version.ts'
import { HOST, PORT, SUPER, admin, request, sql } from './support.ts'

/**
 * Sign-on provisioning against a real server, as a superuser and as a role that only has
 * CREATEROLE (what a managed service gives; from PostgreSQL 16 it may only alter roles it created).
 * Every role this file makes starts with PREFIX and is dropped at the end.
 */
const PREFIX = `bma_so_${process.pid}_`
const CREATOR: Credentials = { user: `${PREFIX}creator`, password: 'creator-secret' }
const engine = createPostgresqlEngine()
const provision = engine.feature('provisioning') as PgLoginProvisioner

const scope = { level: 'server' } as const
const open = (creds: Credentials) => engine.connector.openDedicated(request(scope, { creds }))

async function canLogin(user: string, password: string): Promise<true | string> {
  const client = new pgDriver.Client({ host: HOST, port: PORT, user, password, database: 'postgres' })
  try {
    await client.connect()
    await client.query('SELECT 1')
    return true
  } catch (e) {
    return (e as { code?: string }).code ?? String(e)
  } finally {
    await client.end().catch(() => {})
  }
}

async function value(s: Session, text: string, params: string[] = []): Promise<string | null> {
  for await (const item of s.execute(sql(text, params))) {
    if (item.kind === 'rows') return (item.rows[0]?.[0] as string | null) ?? null
    if (item.kind === 'error') throw new Error(item.error.message)
  }
  return null
}

async function dropAll(): Promise<void> {
  await admin(
    'postgres',
    `DO $$ DECLARE r record; BEGIN
       FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE '${PREFIX.replace(/_/g, '\\_')}%'
                ORDER BY rolcreaterole LOOP
         EXECUTE format('DROP OWNED BY %I', r.rolname);
         EXECUTE format('DROP ROLE %I', r.rolname);
       END LOOP;
     END $$`,
  )
}

let pg16 = false
beforeAll(async () => {
  await dropAll()
  await admin('postgres', `CREATE ROLE "${CREATOR.user}" LOGIN CREATEROLE PASSWORD '${CREATOR.password}'`)
  const s = await open(SUPER)
  pg16 = atLeast(s.identity, major(16))
  s.destroy()
})
afterAll(async () => {
  await dropAll()
  await engine.connector.closeAll()
})

/**
 * The shared test servers of the repository (docker/seed/pg) have `bma_managed`: CREATEDB,
 * CREATEROLE and pg_monitor, what a managed service gives its "admin". Used as a third creator
 * where it exists.
 */
const MANAGED: Credentials = { user: 'bma_managed', password: 'bma_managed' }
const hasManaged = await (async () => {
  const client = new pgDriver.Client({ host: HOST, port: PORT, ...MANAGED, database: 'postgres' })
  try {
    await client.connect()
    return true
  } catch {
    return false
  } finally {
    await client.end().catch(() => {})
  }
})()

for (const [who, creds] of [
  ['a superuser', SUPER],
  ['a CREATEROLE role', CREATOR],
  ...(hasManaged ? ([['the managed-service admin', MANAGED]] as const) : []),
] as const) {
  describe(`provisioning as ${who}`, () => {
    const tag = who === 'a superuser' ? 'su' : who === 'a CREATEROLE role' ? 'cr' : 'mg'
    const name = `${PREFIX}${tag}_Ada.Lovelace@example.com`
    let s: Session
    beforeAll(async () => {
      s = await open(creds)
    })
    afterAll(() => s.destroy())

    it('creates a login with no attribute but LOGIN', async () => {
      expect(await provision.ensureLogin(s, { name, password: 'first-Secret1' })).toEqual({
        created: true,
        passwordChanged: true,
        outcome: 'created',
      })
      expect(await canLogin(name, 'first-Secret1')).toBe(true)
      const su = await open(SUPER)
      expect(
        await value(
          su,
          `SELECT concat_ws(',', rolcanlogin, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls,
                  rolinherit, rolconnlimit, rolvaliduntil IS NULL, left(a.rolpassword, 14))
             FROM pg_catalog.pg_authid a WHERE rolname = $1`,
          [name],
        ),
      ).toBe('t,f,f,f,f,f,t,-1,t,SCRAM-SHA-256$')
      // member of nothing
      expect(
        await value(
          su,
          `SELECT count(*)::text FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r ON r.oid = m.member
            WHERE r.rolname = $1`,
          [name],
        ),
      ).toBe('0')
      su.destroy()
    })

    it('changes the password of an existing login, or leaves it when it can see it is the same', async () => {
      const again = await provision.ensureLogin(s, { name, password: 'first-Secret1' })
      // only a superuser can read the stored verifier
      expect(again.outcome).toBe(who === 'a superuser' ? 'unchanged' : 'updated')
      expect(again.created).toBe(false)
      expect(await provision.ensureLogin(s, { name, password: "second'Secret\\2" })).toEqual({
        created: false,
        passwordChanged: true,
        outcome: 'updated',
      })
      expect(await canLogin(name, "second'Secret\\2")).toBe(true)
      expect(await canLogin(name, 'first-Secret1')).toBe('28P01')
    })

    it('lets the server hash a password that is not printable ASCII', async () => {
      await provision.ensureLogin(s, { name, password: 'pässwörd-ß' })
      expect(await canLogin(name, 'pässwörd-ß')).toBe(true)
    })

    it('quotes a hostile name', async () => {
      const odd = `${PREFIX}${tag}_"; DROP ROLE postgres; --`
      expect((await provision.ensureLogin(s, { name: odd, password: 'x-Secret-9' })).created).toBe(true)
      expect(await canLogin(odd, 'x-Secret-9')).toBe(true)
    })

    it('stores a shortened name for a long identity', async () => {
      const res = provision.loginName(`${PREFIX}${tag}_${'x'.repeat(80)}@example.com`) as { name: string }
      expect(Buffer.byteLength(res.name)).toBe(63)
      expect((await provision.ensureLogin(s, { name: res.name, password: 'long-Secret-1' })).created).toBe(
        true,
      )
      expect(await canLogin(res.name, 'long-Secret-1')).toBe(true)
      await expect(
        provision.ensureLogin(s, { name: `${PREFIX}${'y'.repeat(80)}`, password: 'p' }),
      ).rejects.toMatchObject({ reason: 'invalid-name' })
    })

    it('locks and unlocks a login, ending its sessions when it may', async () => {
      const client = new pgDriver.Client({
        host: HOST,
        port: PORT,
        user: name,
        password: 'pässwörd-ß',
        database: 'postgres',
      })
      client.on('error', () => {})
      await client.connect()
      const locked = await provision.lockLogin(s, name)
      expect(locked.changed).toBe(true)
      if (who === 'a superuser') expect(locked.terminated).toBe(1)
      // a CREATEROLE role has no right to signal the sessions of a role it is not a member of
      else expect(locked.terminated === null || locked.terminated === 1).toBe(true)
      expect(await canLogin(name, 'pässwörd-ß')).toBe('28000')
      if (locked.terminated === 1) await expect(client.query('SELECT 1')).rejects.toThrow()
      await client.end().catch(() => {})
      expect(await provision.lockLogin(s, name)).toMatchObject({ changed: false })
      // a locked login is not silently reopened by a sign-on
      await expect(provision.ensureLogin(s, { name, password: 'other-Secret' })).rejects.toMatchObject({
        reason: 'not-a-login',
      })
      expect(await provision.unlockLogin(s, name)).toEqual({ changed: true })
      expect(await provision.unlockLogin(s, name)).toEqual({ changed: false })
      expect(await canLogin(name, 'pässwörd-ß')).toBe(true)
    })

    it('treats a privileged role like any other; refuses group roles and unknown roles', async () => {
      const priv = `${PREFIX}${tag}_priv`
      const group = `${PREFIX}${tag}_group`
      await admin(
        'postgres',
        `CREATE ROLE "${priv}" LOGIN CREATEROLE PASSWORD 'keep-me';
         CREATE ROLE "${group}" NOLOGIN; GRANT "${group}" TO "${name}"`,
      )
      if (who === 'a superuser') {
        // as MySQL sign-on does: the password of an existing role of that name is set
        expect((await provision.ensureLogin(s, { name: priv, password: 'taken-over' })).outcome).toBe(
          'updated',
        )
        expect(await canLogin(priv, 'taken-over')).toBe(true)
        expect(await provision.lockLogin(s, priv)).toMatchObject({ changed: true })
        expect(await provision.unlockLogin(s, priv)).toEqual({ changed: true })
      } else {
        // whether the server lets a CREATEROLE role alter it depends on the major (16+: only its own roles)
        const err = await provision
          .ensureLogin(s, { name: priv, password: 'taken-over' })
          .catch((e: unknown) => e)
        if (err instanceof Error) expect(err).not.toBeInstanceOf(LoginProvisionError)
      }
      await expect(provision.ensureLogin(s, { name: group, password: 'x-Secret-1' })).rejects.toMatchObject({
        reason: 'not-a-login',
      })
      await expect(provision.unlockLogin(s, group)).rejects.toMatchObject({ reason: 'not-a-login' })
      await expect(provision.lockLogin(s, `${PREFIX}nobody`)).rejects.toMatchObject({ reason: 'not-found' })
      await expect(
        provision.ensureLogin(s, { name: 'pg_signal_backend', password: 'x' }),
      ).rejects.toMatchObject({
        reason: 'invalid-name',
      })
    })
  })
}

describe('a CREATEROLE creator and roles it did not create', () => {
  it('is refused by the server from PostgreSQL 16, and reported as a permission error', async () => {
    const foreign = `${PREFIX}foreign`
    await admin('postgres', `CREATE ROLE "${foreign}" LOGIN PASSWORD 'theirs-Secret'`)
    const s = await open(CREATOR)
    const res = await provision
      .ensureLogin(s, { name: foreign, password: 'ours-Secret' })
      .catch((e: unknown) => e)
    s.destroy()
    if (pg16) {
      expect(res).toMatchObject({ engineError: { kind: 'permission', sqlState: '42501' } })
      expect(await canLogin(foreign, 'theirs-Secret')).toBe(true)
    } else {
      expect(res).toMatchObject({ outcome: 'updated' })
      expect(await canLogin(foreign, 'ours-Secret')).toBe(true)
    }
  })
})

describe('the feature port', () => {
  it('is the provisioner, a port of its own beside the accounts port', async () => {
    expect(engine.feature('provisioning')).not.toBe(engine.feature('accounts'))
    const caps = async (creds: Credentials) => {
      const s = await open(creds)
      try {
        return await engine.capabilities(s)
      } finally {
        s.destroy()
      }
    }
    expect((await caps(SUPER)).has('signon.provision')).toBe(true)
    expect((await caps(CREATOR)).has('signon.provision')).toBe(true)
    // the accounts pages do not depend on the right to create roles
    expect((await caps(SUPER)).has('accounts')).toBe(true)
  })

  it('ignores a host part: a role has none', async () => {
    const s = await open(SUPER)
    const name = `${PREFIX}hosted`
    try {
      await provision.ensureLogin(s, { name, password: 'Secret-1x', host: 'app.example' })
      expect(await provision.lockLogin(s, name, 'app.example')).toMatchObject({ changed: true })
      expect(await provision.unlockLogin(s, name, '%')).toEqual({ changed: true })
    } finally {
      s.destroy()
    }
  })
})
