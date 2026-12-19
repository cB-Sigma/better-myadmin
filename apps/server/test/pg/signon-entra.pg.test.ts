import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { PG_ROLES } from '../../../../tests/pg/support/target.ts'
import {
  EXAMPLE_MODULE,
  type EntraIdp,
  type EntraPerson,
  agentRequest,
  moduleEnv,
  signOnAs,
  startEntraIdp,
  withEnv,
} from '../support/entra-idp.ts'
import { type PgApp, admin, pgApp, pgConfig } from './support.ts'

/**
 * The OpenID Connect sign-on with Entra-shaped tokens (test/int/signon-entra.test.ts) on a
 * PostgreSQL server, where the engine names the role: a name of more than 63 bytes is always
 * shortened to 54 bytes, `~` and eight hexadecimal digits, and the creator is a CREATEROLE role
 * that is no superuser.
 */
const TAG = `${process.pid}`
const DBA = '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0'
const APP = {
  appId: '6e74172b-be56-4843-9ff4-e66a39bb12e3',
  spObjectId: `a4d4bfe1-5cc2-4d0f-8e1c-${TAG.padStart(12, '0')}`,
}
const APP_ROLE = `svc-${APP.spObjectId.slice(0, 28)}`
const person: EntraPerson = {
  sub: `PG${TAG}AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`.slice(0, 43),
  oid: '00000000-0000-0000-66f3-3332eca7ea81',
  // 70 bytes and more: longer than a role name holds
  upn: `firstname.middlename.lastname-${TAG}@contoso-subsidiary.onmicrosoft.com`,
  name: 'Firstname Lastname',
  groups: [DBA],
}

let idp: EntraIdp
let restore: () => void
let t: PgApp | undefined

const roles = async () =>
  (
    await admin('SELECT rolname FROM pg_roles WHERE rolname LIKE $1 OR rolname = $2 ORDER BY 1', [
      'firstname.middlename.lastname-%',
      APP_ROLE,
    ])
  ).map((r) => r[0] as string)
async function dropRoles() {
  for (const name of await roles()) await admin(`DROP ROLE IF EXISTS "${name.replaceAll('"', '""')}"`)
}

beforeAll(async () => {
  idp = await startEntraIdp()
  restore = withEnv(
    moduleEnv(idp, {
      SIGNON_SECRET: 'entra-pg-signon-secret-0123456789abcdef',
      CREATOR_USERNAME: PG_ROLES.managed.user,
      CREATOR_PASSWORD: PG_ROLES.managed.password,
      SIGNON_ALLOWED_GROUPS: DBA,
      SIGNON_ALLOWED_CLIENTS: APP.spObjectId,
    }),
  )
  await dropRoles()
})
afterEach(async () => {
  await t?.close()
  t = undefined
})
afterAll(async () => {
  await dropRoles()
  restore()
  await idp.close()
})

const app = () =>
  pgApp(
    pgConfig(
      {
        auth_type: 'signon',
        SignonSession: 'SignonEntraPg',
        SignonURL: '/signon/',
        LogoutURL: '/signon/?logout&server=1',
        SignonPage: EXAMPLE_MODULE,
      },
      { AgentApi: true },
    ),
  )

describe('sign-on with Entra-shaped tokens (PostgreSQL)', () => {
  it('a UPN longer than a role name holds: the role is named by its start and a hash', async () => {
    t = app()
    const done = await signOnAs(t, idp, person)
    expect(done.status, done.text).toBe(302)
    const [name] = await roles()
    expect(Buffer.byteLength(name as string)).toBe(63)
    expect(name).toMatch(/^firstname\.middlename\.lastname-\d+@.*~[0-9a-f]{8}$/)
    expect(person.upn.startsWith((name as string).slice(0, 54))).toBe(true)
    expect((await t.get('/s/1/')).status).not.toBe(302)
    const server = await t.get('/api/servers/1')
    expect(server.status, JSON.stringify(server.json)).toBe(200)
    expect(server.json.neutral.user).toBe(name)
    // a role that can log in, and nothing more
    const [attrs] = await admin(
      'SELECT rolcanlogin::text, rolsuper::text, rolcreaterole::text, rolcreatedb::text FROM pg_roles WHERE rolname = $1',
      [name as string],
    )
    expect(attrs).toEqual(['true', 'false', 'false', 'false'])
    // log out: the role stays; signing on again finds it
    expect((await t.get('/signon/?logout&server=1')).status).toBe(200)
    expect(await roles()).toEqual([name])
    expect((await signOnAs(t, idp, person)).status).toBe(302)
    expect(await roles()).toEqual([name])
  })

  it('agent API: the application token of a listed client becomes svc-<client>', async () => {
    t = app()
    const res = await agentRequest(t, idp.appToken({ ...APP, roles: ['Database.Read'], idtyp: true }))
    expect(res.status, await res.clone().text()).toBe(200)
    expect(await roles()).toContain(APP_ROLE)
    // without idtyp it is a person without groups, which the gate refuses
    expect((await agentRequest(t, idp.appToken(APP))).status).toBe(401)
  })
})
