import { resolveConfig } from '@bettermyadmin/config'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  SERVER,
  admin,
  adminRows,
  dropDatabase,
  freshDatabase,
  named,
} from '../../../../packages/engine-mssql/test/db/support.ts'
import { testApp } from '../support/app.ts'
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

/**
 * The OpenID Connect sign-on with Entra-shaped tokens (test/int/signon-entra.test.ts) on SQL
 * Server, through the application as it is configured in production (the SignonPage of
 * auth/signon-context.ts): BetterMyAdmin signs people in with the provider and makes SQL logins
 * for them, with a user without roles in the server's configured database. This is not SQL
 * Server's own Entra authentication, which BetterMyAdmin does not support.
 */
const DB = named('sso_entra')
/** The creator account with what the guide asks for: ALTER ANY LOGIN, and db_accessadmin in DB. */
const CREATOR = { user: named('sso_creator'), password: 'Creator-Pass-2026!x' }
const DBA = '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0'
const APP = {
  appId: '6e74172b-be56-4843-9ff4-e66a39bb12e3',
  spObjectId: 'a4d4bfe1-5cc2-4d0f-8e1c-4a52f3b7d0b9',
}
const APP_LOGIN = `svc-${APP.spObjectId.slice(0, 28)}`
const person: EntraPerson = {
  sub: 'MSAAAAAAAAAAAAAAAAAAAAIkzqFVrSaSaFHy782bbtaQ',
  oid: '00000000-0000-0000-66f3-3332eca7ea81',
  upn: `firstname.lastname.${process.pid}@contoso.onmicrosoft.com`,
  groups: [DBA],
}

let idp: EntraIdp
let restore: () => void
let t: ReturnType<typeof testApp> | undefined

const logins = async () =>
  (
    await adminRows(
      'master',
      `SELECT name FROM sys.server_principals WHERE name IN (N'${person.upn}', N'${APP_LOGIN}') ORDER BY name`,
    )
  ).map((r) => String(r[0]))
async function dropLogins() {
  for (const name of [person.upn, APP_LOGIN]) {
    await admin(
      'master',
      `DECLARE @k nvarchar(max) = N'';
       SELECT @k += N'KILL ' + CONVERT(nvarchar(10), session_id) + N';' FROM sys.dm_exec_sessions WHERE login_name = N'${name}';
       EXEC (@k)`,
      `IF SUSER_ID(N'${name}') IS NOT NULL DROP LOGIN [${name}]`,
    )
  }
}

beforeAll(async () => {
  idp = await startEntraIdp()
  restore = withEnv(
    moduleEnv(idp, {
      SIGNON_SECRET: 'entra-mssql-signon-secret-0123456789abcdef',
      CREATOR_USERNAME: CREATOR.user,
      CREATOR_PASSWORD: CREATOR.password,
      SIGNON_ALLOWED_GROUPS: DBA,
      SIGNON_ALLOWED_CLIENTS: APP.spObjectId,
    }),
  )
  await dropLogins()
  await freshDatabase(DB)
  await admin(
    'master',
    `IF SUSER_ID(N'${CREATOR.user}') IS NOT NULL DROP LOGIN [${CREATOR.user}]`,
    `CREATE LOGIN [${CREATOR.user}] WITH PASSWORD = N'${CREATOR.password}', CHECK_POLICY = OFF`,
    `GRANT ALTER ANY LOGIN TO [${CREATOR.user}]`,
  )
  await admin(
    DB,
    `CREATE USER [${CREATOR.user}] FOR LOGIN [${CREATOR.user}]`,
    `ALTER ROLE db_accessadmin ADD MEMBER [${CREATOR.user}]`,
  )
})
afterEach(async () => {
  await t?.deps.engines.closeAll()
  await t?.close()
  t = undefined
})
afterAll(async () => {
  await dropLogins()
  await dropDatabase(DB)
  await admin('master', `IF SUSER_ID(N'${CREATOR.user}') IS NOT NULL DROP LOGIN [${CREATOR.user}]`)
  restore()
  await idp.close()
})

const app = () =>
  testApp(
    resolveConfig({
      blowfish_secret: 'test-secret-test-secret-test-secret!',
      DataDir: '',
      AgentApi: true,
      Servers: [
        {
          host: String(SERVER.host),
          port: Number(SERVER.port),
          engine: 'mssql',
          trust_server_certificate: true,
          default_database: DB,
          auth_type: 'signon',
          SignonSession: 'SignonEntraMs',
          SignonURL: '/signon/',
          LogoutURL: '/signon/?logout&server=1',
          SignonPage: EXAMPLE_MODULE,
        },
      ],
    }),
  )

describe('sign-on with Entra-shaped tokens (SQL Server)', () => {
  it('a person gets a SQL login named by the UPN, and a user without roles in the database', async () => {
    t = app()
    const done = await signOnAs(t, idp, person)
    expect(done.status, done.text).toBe(302)
    expect(await logins()).toEqual([person.upn])
    const [login] = await adminRows(
      'master',
      `SELECT type_desc, is_disabled FROM sys.server_principals WHERE name = N'${person.upn}'`,
    )
    expect(login?.map(String)).toEqual(['SQL_LOGIN', '0'])
    const users = await adminRows(
      DB,
      `SELECT u.name, (SELECT COUNT(*) FROM sys.database_role_members m WHERE m.member_principal_id = u.principal_id)
         FROM sys.database_principals u WHERE u.sid = SUSER_SID(N'${person.upn}')`,
    )
    expect(users.map((r) => r.map(String))).toEqual([[person.upn, '0']])
    expect((await t.req('GET', '/s/1/')).status).not.toBe(302)
    const server = await t.req('GET', '/api/servers/1')
    expect(server.status, JSON.stringify(server.json)).toBe(200)
  })

  it('agent API: the application token of a listed client becomes the SQL login svc-<client>', async () => {
    t = app()
    const res = await agentRequest(t, idp.appToken({ ...APP, roles: ['Database.Read'], idtyp: true }))
    expect(res.status, await res.clone().text()).toBe(200)
    expect(await logins()).toContain(APP_LOGIN)
    expect((await agentRequest(t, idp.personToken({ ...person, overage: true }))).status).toBe(401)
  })
})
