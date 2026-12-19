import { createHmac } from 'node:crypto'
import mysql from 'mysql2/promise'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MYSQL, testApp, testConfig } from '../support/app.ts'
import {
  EXAMPLE_MODULE,
  type EntraIdp,
  type EntraPerson,
  moduleEnv,
  startEntraIdp,
} from '../support/entra-idp.ts'
import { isMariaDb } from '../support/vendor.ts'

/**
 * The whole OpenID Connect sign-on (docs-site/signon_oidc.rst, docs-site/signon_entra.rst) through
 * the application and the example module apps/server/examples/signon-oidc.mjs, against a local
 * stand-in for Microsoft Entra ID that issues tokens shaped as Entra's: the v2.0 issuer of a
 * tenant, no email claim and the UPN in preferred_username, groups as object ids, the groups
 * overage, a UPN longer than MySQL's 32 characters, and the application token of the client
 * credentials grant for the agent API. The logins are made on the test server (MySQL, or MariaDB
 * with BMA_TEST_PORT=3307).
 */
// biome-ignore lint/suspicious/noExplicitAny: response JSON read loosely in assertions
type Any = any

const SECRET = 'entra-int-signon-secret-0123456789abcdef'
/** The creator account with what the guide asks for: CREATE USER, and nothing else. */
const CREATOR = { user: 'bma_sso_creator', password: 'creator-Pass-2026' }
const DBA = '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0'
const OTHER_GROUP = '11111111-2222-3333-4444-555555555555'
const APP = {
  appId: '6e74172b-be56-4843-9ff4-e66a39bb12e3',
  spObjectId: 'a4d4bfe1-5cc2-4d0f-8e1c-4a52f3b7d0b9',
}
/** What the policy calls a machine client: svc- and the first 28 characters of its subject. */
const APP_LOGIN = `svc-${APP.spObjectId.slice(0, 28)}`

const ada: EntraPerson = {
  sub: 'AAAAAAAAAAAAAAAAAAAAAIkzqFVrSaSaFHy782bbtaQ',
  oid: '00000000-0000-0000-66f3-3332eca7ea81',
  upn: 'ada@contoso.example',
  name: 'Ada Lovelace',
  groups: [DBA],
}
/** Signs on in the browser and through the agent API. */
const grace: EntraPerson = {
  sub: 'CCCCCCCCCCCCCCCCCCCCCKma8HXtUcUcHJa904ddvcS',
  oid: '00000000-0000-0000-88b5-5554aec9ac03',
  upn: 'grace@contoso.example',
  groups: [DBA],
}
const long: EntraPerson = {
  sub: 'BBBBBBBBBBBBBBBBBBBBBJlz7GWsTbTbGIz893ccubR',
  oid: '00000000-0000-0000-77a4-4443fdb8fb92',
  upn: 'firstname.lastname@contoso.onmicrosoft.com',
  groups: [DBA],
}

const ENV: Record<string, string> = {}
const setEnv = (vars: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(vars)) {
    if (!(k in ENV)) ENV[k] = process.env[k] ?? '\u0000'
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
}

let idp: EntraIdp
let root: mysql.Connection
let t: ReturnType<typeof testApp>

beforeAll(async () => {
  idp = await startEntraIdp()
  root = await mysql.createConnection(MYSQL)
  await root.query('DROP USER IF EXISTS ?@?', [CREATOR.user, '%'])
  await root.query('CREATE USER ?@? IDENTIFIED BY ?', [CREATOR.user, '%', CREATOR.password])
  await root.query('GRANT CREATE USER ON *.* TO ?@?', [CREATOR.user, '%'])
})
beforeEach(async () => {
  setEnv(
    moduleEnv(idp, {
      SIGNON_SECRET: SECRET,
      CREATOR_USERNAME: CREATOR.user,
      CREATOR_PASSWORD: CREATOR.password,
      SIGNON_ALLOWED_GROUPS: DBA,
      SIGNON_ALLOWED_CLIENTS: APP.spObjectId,
    }),
  )
  await dropMade()
  t = testApp(
    testConfig(
      { AgentApi: true },
      {
        auth_type: 'signon',
        SignonSession: 'SignonEntra',
        SignonURL: '/signon/',
        LogoutURL: '/signon/?logout&server=1',
        SignonPage: EXAMPLE_MODULE,
      },
    ),
  )
})
afterEach(async () => t?.close())
afterAll(async () => {
  await dropMade()
  await root.query('DROP USER IF EXISTS ?@?', [CREATOR.user, '%'])
  await root.end()
  await idp.close()
  for (const [k, v] of Object.entries(ENV)) {
    if (v === '\u0000') delete process.env[k]
    else process.env[k] = v
  }
})

/** Every login these tests can make. */
async function made(): Promise<string[]> {
  const [rows] = await root.query<mysql.RowDataPacket[]>(
    "SELECT User FROM mysql.user WHERE User IN (?) OR User LIKE 'firstname.lastname@%' OR User LIKE '00000000-0000-0000-%' ORDER BY User",
    [[ada.upn, grace.upn, APP_LOGIN]],
  )
  return rows.map((r) => String(r.User))
}
async function dropMade() {
  for (const u of await made()) await root.query('DROP USER IF EXISTS ?@?', [u, '%'])
}
async function canLogin(user: string, password: string): Promise<true | number> {
  try {
    const c = await mysql.createConnection({ ...MYSQL, user, password })
    await c.end()
    return true
  } catch (e) {
    return Number((e as { errno?: number }).errno)
  }
}
/** The password the HMAC policy derives for a subject on server 1. */
const derived = (subject: string) => createHmac('sha256', SECRET).update(`1\0${subject}`).digest('base64url')

/** The browser's way: the page, the provider's login (as `person`), the callback. */
async function signOn(person: EntraPerson) {
  const page = await t.req('GET', '/signon/')
  expect(page.status, page.text).toBe(302)
  const location = page.res.headers.get('location') ?? ''
  expect(location.startsWith(`${idp.issuer.replace('/v2.0', '')}/oauth2/v2.0/authorize?`)).toBe(true)
  const q = new URL(location).searchParams
  expect(q.get('redirect_uri')).toBe('https://db.example/signon/callback')
  expect(q.get('scope')).toBe('openid email profile')
  const { code, state } = idp.authorize(location, person)
  return t.req('GET', `/signon/callback?code=${code}&state=${state}&session_state=x`)
}
async function currentUser(): Promise<string> {
  // the page the browser is sent back to logs in with the SignonSession
  expect((await t.req('GET', '/s/1/')).status).not.toBe(302)
  const r = await t.req('GET', '/api/servers/1')
  expect(r.status, JSON.stringify(r.json)).toBe(200)
  return (r.json as Any).capabilities.currentUser[0] as string
}
const agent = (token: string, path = '/databases') =>
  t.app.request(`/api/agent/v1/servers/1${path}`, { headers: { Authorization: `Bearer ${token}` } })

describe('sign-on with Entra-shaped tokens (MySQL)', () => {
  it('a member without an email claim: the UPN names the login, the subject derives its password', async () => {
    const done = await signOn(ada)
    expect(done.status, done.text).toBe(302)
    expect(done.res.headers.get('location')).toBe('/')
    expect(t.jar.get('SignonEntra') ?? '').not.toBe('')
    // the secret travelled in the form (OIDC_CLIENT_AUTH=post)
    expect(idp.tokenRequests.at(-1)?.get('client_secret')).toBe('entra~client~secret')
    expect(await currentUser()).toBe(ada.upn)
    expect(await canLogin(ada.upn, derived(ada.oid))).toBe(true)
    // no privilege: what the login may do is granted elsewhere
    const [grants] = await root.query<mysql.RowDataPacket[]>('SHOW GRANTS FOR ?@?', [ada.upn, '%'])
    expect(grants).toHaveLength(1)
    expect(String(Object.values(grants[0] as object)[0])).toMatch(/^GRANT USAGE ON \*\.\* TO/)

    // log out: the session cookie goes, the login and its password stay
    const out = await t.req('GET', '/signon/?logout&server=1')
    expect(out.status).toBe(200)
    expect(out.text).toContain('You are signed out of the database server.')
    expect(t.jar.get('SignonEntra')).toBe('')
    expect(await made()).toContain(ada.upn)
    expect(await canLogin(ada.upn, derived(ada.oid))).toBe(true)
    // signing on again sets the same password
    expect((await signOn(ada)).status).toBe(302)
    expect(await canLogin(ada.upn, derived(ada.oid))).toBe(true)
  })

  it('without the email claim configured, the login is named after the subject', async () => {
    setEnv({ OIDC_EMAIL_CLAIM: undefined })
    const res = await signOn(ada)
    if (isMariaDb) {
      // the object id's 36 characters fit MariaDB's 80
      expect(res.status, res.text).toBe(302)
      expect(await made()).toContain(ada.oid)
    } else {
      expect(res.status).toBe(403)
      expect(res.res.headers.get('x-signon-status')).toBe('unprovisionable')
      expect(res.text).toContain('The user name is longer than 32 characters')
    }
  })

  it('a UPN longer than MySQL stores: refused with a reason, or shortened when the policy says so', async () => {
    const refused = await signOn(long)
    if (isMariaDb) {
      expect(refused.status).toBe(302)
      expect(await made()).toContain(long.upn)
      return
    }
    expect(refused.status).toBe(403)
    expect(refused.res.headers.get('x-signon-status')).toBe('unprovisionable')
    expect(refused.text).toContain(
      'A database login cannot be made for you on this server: The user name is longer than 32 characters. Ask an administrator.',
    )
    expect(await made()).toEqual([])

    setEnv({ SIGNON_SHORTEN_NAMES: '1' })
    const shortened = await signOn(long)
    expect(shortened.status, shortened.text).toBe(302)
    const [name] = await made()
    expect(name).toMatch(/^firstname\.lastname@cont~[0-9a-f]{8}$/)
    expect(await currentUser()).toBe(name)
    expect(await canLogin(name as string, derived(long.oid))).toBe(true)
  })

  it('groups are object ids: a member of none of the allowed ones is refused', async () => {
    const res = await signOn({ ...ada, groups: [OTHER_GROUP] })
    expect(res.status).toBe(403)
    expect(res.res.headers.get('x-signon-status')).toBe('denied')
    expect(res.text).toContain('You are in none of the groups that may sign on here.')
    expect(await made()).toEqual([])
    // app roles instead of groups
    setEnv({ OIDC_GROUPS_CLAIM: 'roles', SIGNON_ALLOWED_GROUPS: 'Database.Admin' })
    expect((await signOn({ ...ada, groups: [OTHER_GROUP], roles: ['Database.Admin'] })).status).toBe(302)
  })

  it('the groups overage is refused with a message that says why; nothing is made', async () => {
    const res = await signOn({ ...ada, overage: true })
    expect(res.status).toBe(403)
    expect(res.text).toContain('sent a reference to your groups instead of the groups themselves')
    expect(await made()).toEqual([])
  })

  it('agent API: an application token signs on as svc-<client>, a person token as the person', async () => {
    const app = await agent(idp.appToken({ ...APP, roles: ['Database.Read'], idtyp: true }))
    expect(app.status, await app.clone().text()).toBe(200)
    expect(await made()).toContain(APP_LOGIN)
    expect(APP_LOGIN).toHaveLength(32)

    // a client that is not listed
    const stranger = await agent(
      idp.appToken({ appId: 'x', spObjectId: 'ffffffff-0000-0000-0000-000000000000', idtyp: true }),
    )
    expect(stranger.status).toBe(401)
    // without the optional claim idtyp an application token is taken for a person, and has no groups
    expect((await agent(idp.appToken(APP))).status).toBe(401)

    // the browser first: the agent's token has another pairwise sub, and the same oid
    expect((await signOn(grace)).status).toBe(302)
    const person = await agent(idp.personToken(grace))
    expect(person.status, await person.clone().text()).toBe(200)
    expect(await made()).toContain(grace.upn)
    // the login a browser sign-on would make, with the same password
    expect(await canLogin(grace.upn, derived(grace.oid))).toBe(true)
    // a name the server cannot store: the agent is told why
    if (!isMariaDb) {
      const tooLong = await agent(idp.personToken(long))
      expect(tooLong.status).toBe(403)
      expect(((await tooLong.json()) as Any).error.message).toBe(
        'A database login cannot be made for this identity on this server: The user name is longer than 32 characters.',
      )
    }
    // the overage refuses an agent the same way
    expect((await agent(idp.personToken({ ...grace, overage: true }))).status).toBe(401)
  })
})
