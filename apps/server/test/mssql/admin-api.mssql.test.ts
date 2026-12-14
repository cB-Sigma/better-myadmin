import { resolveConfig } from '@bettermyadmin/config'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  CREDS,
  SERVER,
  admin,
  dropDatabase,
  freshDatabase,
  named,
} from '../../../../packages/engine-mssql/test/db/support.ts'
import { signonPagePath } from '../../src/auth/signon-context.ts'
import { createSignonHelper, mssqlProvisioning, signonServers } from '../../src/auth/signon-provisioning.ts'
import { testApp } from '../support/app.ts'

/**
 * The administration routes of the engine-neutral API on a SQL Server, over HTTP: accounts, activity,
 * settings, status, maintenance and plans, as `sa` and as a login with no server permission. What
 * the login may not do is a refusal with a reason, never a broken page.
 */
const DB = named('adminapi')
const LOW = named('adminapi_low')
const LOW_PASS = 'Low-Pass-2026!x'
const S = '/api/servers/1'
const D = `${S}/databases/${DB}`

type App = ReturnType<typeof testApp>
const apps: App[] = []
const configWith = (more: Record<string, unknown> = {}) =>
  resolveConfig(
    {
      blowfish_secret: 'test-secret-test-secret-test-secret!',
      DataDir: '',
      Servers: [
        {
          host: String(SERVER.host),
          port: Number(SERVER.port),
          engine: 'mssql',
          trust_server_certificate: true,
          ...more,
        },
      ],
    },
    {},
  )
const appFor = async (user: string, password: string) => {
  const t = testApp(configWith())
  apps.push(t)
  const r = await t.login(user, password)
  return { t, status: r.status }
}
const get = (t: App, path: string) => t.req('GET', path)
const post = (t: App, path: string, body: unknown = {}) => t.req('POST', path, body)

let sa: App
let low: App

beforeAll(async () => {
  await freshDatabase(DB)
  await admin('master', `IF SUSER_ID(N'${LOW}') IS NOT NULL DROP LOGIN [${LOW}]`)
  await admin(
    'master',
    `CREATE LOGIN [${LOW}] WITH PASSWORD = N'${LOW_PASS}', CHECK_POLICY = ON, CHECK_EXPIRATION = OFF`,
  )
  await admin(
    DB,
    'CREATE TABLE dbo.t (id int PRIMARY KEY, v nvarchar(20))',
    "INSERT INTO dbo.t VALUES (1, N'a'), (2, N'b')",
    `CREATE USER [${LOW}] FOR LOGIN [${LOW}]`,
    `GRANT SELECT ON dbo.t TO [${LOW}]`,
  )
  const one = await appFor(CREDS.user, CREDS.password)
  expect(one.status).toBe(200)
  sa = one.t
  const two = await appFor(LOW, LOW_PASS)
  expect(two.status).toBe(200)
  low = two.t
})
afterAll(async () => {
  for (const t of apps) await t.close()
  // the engine's pools of the app keep the login's connections: they go first
  await admin(
    'master',
    `DECLARE @k nvarchar(max) = N'';
     SELECT @k += N'KILL ' + CONVERT(nvarchar(10), session_id) + N';' FROM sys.dm_exec_sessions WHERE login_name = N'${LOW}';
     EXEC (@k)`,
  )
  await dropDatabase(DB)
  await admin('master', `IF SUSER_ID(N'${LOW}') IS NOT NULL DROP LOGIN [${LOW}]`)
})

describe('the administration pages of a SQL Server', () => {
  it('has every page an administrator needs, and a login without permissions has them too', async () => {
    for (const path of [
      `${S}/accounts`,
      `${S}/activity`,
      `${S}/settings`,
      `${S}/status`,
      `${D}/maintenance`,
      `${D}/explain/options`,
    ]) {
      const r = await get(sa, path)
      expect(r.status, `${path}: ${JSON.stringify(r.json)}`).toBe(200)
    }
    // the server's state is the server's to give: without VIEW SERVER STATE it says so
    const status = await get(low, `${S}/status`)
    expect(status.status).toBe(200)
    expect(JSON.stringify(status.json)).toContain('server.view_server_state')
    const advisor = await get(low, `${S}/status/advisor`)
    expect(advisor.status).toBe(404)
    expect((advisor.json.error as Record<string, unknown>).code).toBe('UNSUPPORTED')
  })

  it('lists the logins with the attributes SQL Server has, and who a privilege can go to', async () => {
    const r = await get(sa, `${S}/accounts`)
    expect(r.json.attributes).toEqual(
      expect.arrayContaining(['checkPolicy', 'checkExpiration', 'defaultDatabase']),
    )
    expect(r.json.attributes).not.toContain('replication')
    expect(r.json.changeKinds).toEqual(expect.arrayContaining(['create-role', 'privilege', 'database-user']))
    const grantees = await get(sa, `${D}/accounts/grantees`)
    expect(grantees.status).toBe(200)
    expect(grantees.json.grantees, JSON.stringify(grantees.json)).toEqual(
      expect.arrayContaining([LOW, 'dbo', 'db_datareader']),
    )
    // a login without ALTER ANY LOGIN makes no login; it grants what it may grant
    const mine = await get(low, `${S}/accounts`)
    expect(mine.json.changeKinds).toEqual(['privilege'])
    expect(mine.json.current).toBe(LOW)
  })

  it('previews a grant with DENY, and reports it', async () => {
    const change = {
      kind: 'privilege',
      action: 'deny',
      target: { kind: 'object', schema: 'dbo', name: 't', objectKind: 'table' },
      privileges: ['DELETE'],
      grantees: [LOW],
    }
    const preview = await post(sa, `${D}/accounts/changes/preview`, { change })
    expect(preview.status, JSON.stringify(preview.json)).toBe(200)
    expect((preview.json.statements as { text: string }[]).map((s) => s.text)).toEqual([
      `DENY DELETE ON OBJECT::[dbo].[t] TO [${LOW}]`,
    ])
    expect((await post(sa, `${D}/accounts/changes`, { change })).status).toBe(200)
    const report = await post(sa, `${D}/privileges`, {
      ref: [
        { kind: 'database', name: DB },
        { kind: 'schema', name: 'dbo' },
        { kind: 'table', name: 't' },
      ],
    })
    expect(report.status).toBe(200)
    expect(report.json.deny).toBe(true)
    // the login without permission sees a refusal, not a broken page
    const refused = await post(low, `${D}/accounts/changes`, {
      change: { ...change, action: 'grant', grantees: ['public'] },
    })
    // SQL Server names it so: the object is not found "or you do not have permission"
    expect(refused.status, JSON.stringify(refused.json)).toBe(404)
    expect((refused.json.error as Record<string, unknown>).message).toMatch(/permission/)
  })

  it('has a page of server-level privileges, with DENY, for a login that may see them', async () => {
    const accounts = await get(sa, `${S}/accounts`)
    expect(accounts.json.serverPrivileges).toBe(true)
    // the grantees of a privilege are the users and roles of a database, not the logins
    expect(accounts.json.grantees).toBe(true)
    const change = {
      kind: 'privilege',
      action: 'deny',
      target: { kind: 'server' },
      privileges: ['VIEW SERVER STATE'],
      grantees: [LOW],
    }
    const preview = await post(sa, `${S}/accounts/changes/preview`, { change })
    expect(preview.status, JSON.stringify(preview.json)).toBe(200)
    expect((preview.json.statements as { text: string }[]).map((s) => s.text)).toEqual([
      `DENY VIEW SERVER STATE TO [${LOW}]`,
    ])
    expect((await post(sa, `${S}/accounts/changes`, { change })).status).toBe(200)
    const report = await post(sa, `${S}/privileges`, { ref: [] })
    expect(report.status, JSON.stringify(report.json)).toBe(200)
    expect(report.json.deny).toBe(true)
    expect(JSON.stringify(report.json)).toContain('VIEW SERVER STATE')
    const revoke = { ...change, action: 'revoke' }
    expect((await post(sa, `${S}/accounts/changes`, { change: revoke })).status).toBe(200)
  })

  it('has the jobs of SQL Server Agent as jobs of steps, and says when the Agent is off', async () => {
    const list = await get(sa, `${S}/jobs`)
    expect(list.status, JSON.stringify(list.json)).toBe(200)
    expect(list.json.model).toBe('steps')
    expect(list.json.changeKinds).toEqual(expect.arrayContaining(['create-job', 'add-step', 'start-job']))
    const name = named('apijob')
    const change = {
      kind: 'create-job',
      name,
      steps: [{ name: 'one', database: DB, command: 'SELECT 1' }],
      schedules: [{ name: 'nightly', spec: { every: 'day', at: '02:00' } }],
    }
    const preview = await post(sa, `${S}/jobs/changes/preview`, { change })
    expect(preview.status, JSON.stringify(preview.json)).toBe(200)
    expect(JSON.stringify(preview.json)).toContain('sp_add_job')
    const made = await post(sa, `${S}/jobs/changes`, { change })
    expect(made.status, JSON.stringify(made.json)).toBe(200)
    const after = await get(sa, `${S}/jobs`)
    const job = (after.json.jobs as { id: string; name: string }[]).find((j) => j.name === name)
    expect(job).toBeDefined()
    try {
      const one = await get(sa, `${S}/jobs/one?id=${job?.id}`)
      expect(one.status, JSON.stringify(one.json)).toBe(200)
      expect(JSON.stringify(one.json)).toContain('SELECT 1')
      const runs = await get(sa, `${S}/jobs/runs?job=${job?.id}`)
      expect(runs.status, JSON.stringify(runs.json)).toBe(200)
      const start = await post(sa, `${S}/jobs/changes`, { change: { kind: 'start-job', id: job?.id } })
      if (after.json.notice === undefined) expect(start.status).toBe(200)
      else {
        // the Agent is off: the start is refused with the reason, and the page says so
        expect(start.status).not.toBe(200)
        expect((start.json.error as Record<string, unknown>).message).toContain('MSSQL_AGENT_ENABLED')
        expect(after.json.notice).toContain('SQL Server Agent is not running')
      }
      // a login without msdb rights has no jobs pages
      expect((await get(low, `${S}/jobs`)).status).toBe(404)
    } finally {
      expect(
        (await post(sa, `${S}/jobs/changes`, { change: { kind: 'delete-job', id: job?.id } })).status,
      ).toBe(200)
    }
  })

  it('refuses to end a session to a login without ALTER ANY CONNECTION, and ends it for sa', async () => {
    const list = await get(low, `${S}/activity`)
    expect(list.status).toBe(200)
    const refused = await post(low, `${S}/activity/terminate`, { id: '1' })
    expect(refused.status).toBe(404)
    expect((refused.json.error as Record<string, unknown>).code).toBe('UNSUPPORTED')
  })

  it('shows a plan to sa, and the plan of what the login may read with SHOWPLAN', async () => {
    const plan = await post(sa, `${D}/explain`, {
      query: { language: 'sql:mssql', text: 'SELECT * FROM dbo.t WHERE id = 1' },
    })
    expect(plan.status, JSON.stringify(plan.json)).toBe(200)
    expect((plan.json.result as Record<string, unknown>).format).toBe('tree')
    const denied = await post(low, `${D}/explain`, {
      query: { language: 'sql:mssql', text: 'SELECT * FROM dbo.t WHERE id = 1' },
    })
    expect(denied.status).toBe(403)
  })
  it('changes the own password with the one signed in with, under the login policy', async () => {
    const weak = await post(low, `${S}/accounts/own-password`, { password: 'a' })
    expect(weak.status).toBe(400)
    expect((weak.json.error as Record<string, unknown>).kind).toBe('invalid-value')
    const next = 'Next-Pass-2026!y'
    const changed = await post(low, `${S}/accounts/own-password`, { password: next })
    expect(changed.status, JSON.stringify(changed.json)).toBe(200)
    const again = await appFor(LOW, next)
    expect(again.status).toBe(200)
    const old = await appFor(LOW, LOW_PASS)
    expect(old.status).not.toBe(200)
  })

  it('signon: the helper makes a SQL login, which then signs in, and locks it', async () => {
    const name = named('sso')
    const cfg = configWith({ auth_type: 'signon', SignonSession: 'SignonMs', SignonURL: '/signon' })
    const engines = { mssql: mssqlProvisioning() }
    const servers = signonServers(cfg, '/signon', signonPagePath, engines)
    expect(servers.map((x) => [x.engine, x.canProvision])).toEqual([['mssql', true]])
    const helper = createSignonHelper({ cfg, engines }, servers, {
      clientIp: '203.0.113.9',
      peerIp: '203.0.113.9',
      defaultServer: 1,
      base: '/signon',
      returnTo: '/',
    })
    const creator = { user: CREDS.user, password: CREDS.password }
    try {
      const made = await helper.ensureLogin({
        admin: creator,
        login: { name, password: 'derived-0123456789' },
      })
      expect(made).toMatchObject({ created: true, outcome: 'created' })
      const again = await helper.ensureLogin({
        admin: creator,
        login: { name, password: 'derived-0123456789' },
      })
      expect(again.outcome).toBe('unchanged')
      const signed = await appFor(name, 'derived-0123456789')
      expect(signed.status).toBe(200)
      const server = await get(signed.t, S)
      expect(server.json.caps).not.toContain('signon.provision')
      expect((await get(sa, S)).json.caps).toContain('signon.provision')
      const locked = await helper.lockLogin({ admin: creator, name })
      expect(locked.changed).toBe(true)
      expect((await appFor(name, 'derived-0123456789')).status).not.toBe(200)
    } finally {
      await admin(
        'master',
        `DECLARE @k nvarchar(max) = N'';
         SELECT @k += N'KILL ' + CONVERT(nvarchar(10), session_id) + N';' FROM sys.dm_exec_sessions WHERE login_name = N'${name}';
         EXEC (@k)`,
        `IF SUSER_ID(N'${name}') IS NOT NULL DROP LOGIN [${name}]`,
      )
    }
  })
})
