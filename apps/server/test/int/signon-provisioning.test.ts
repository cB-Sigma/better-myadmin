import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import mysql from 'mysql2/promise'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { MYSQL, testApp, testConfig } from '../support/app.ts'
import { isMariaDb } from '../support/vendor.ts'

/**
 * Login provisioning through `ctx.signon` of a SignonPage, on the real server: the statements of
 * packages/engine-mysql/src/server/provision.ts, run on a session of the creator account.
 */
const NAME = 'f01p_sso_made'
/** One character more than mysql.user.User holds on MySQL (32); MariaDB holds 80. */
const LONG = `f01p_${'x'.repeat(28)}`
const ADMIN = { user: MYSQL.user, password: MYSQL.password }

let root: mysql.Connection
let t: ReturnType<typeof testApp>
let dir: string

const drop = async () => {
  for (const u of [NAME, LONG]) {
    if (!isMariaDb && u.length > 32) continue
    await root.query(`DROP USER IF EXISTS '${u}'@'%'`)
  }
}

beforeAll(async () => {
  root = await mysql.createConnection(MYSQL)
  await drop()
  // inside the workspace: the test runner loads modules from there only
  mkdirSync(join(process.cwd(), '.data'), { recursive: true })
  dir = mkdtempSync(join(process.cwd(), '.data', 'f01p-page-'))
  writeFileSync(
    join(dir, 'signon-page.mjs'),
    `export default async function (request, ctx) {
      if (request.method !== 'POST') return new Response('page')
      const { op, admin, name, password } = await request.json()
      const json = (v) => new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json' } })
      try {
        if (op === 'ensure') return json(await ctx.signon.ensureLogin({ admin, login: { name, password } }))
        if (op === 'lock') return json(await ctx.signon.lockLogin({ admin, name }))
        if (op === 'unlock') return json(await ctx.signon.unlockLogin({ admin, name }))
        if (op === 'name') return json({ name: ctx.signon.loginName(name) })
        return json({ error: 'unknown op' })
      } catch (e) {
        return json({ error: e.message, kind: e.name, reason: e.reason ?? null })
      }
    }\n`,
  )
})
afterAll(async () => {
  await drop()
  await root.end()
  rmSync(dir, { recursive: true, force: true })
})
afterEach(async () => t?.close())

const app = () =>
  testApp(
    testConfig(
      {},
      {
        auth_type: 'signon',
        SignonSession: 'SignonSession',
        SignonURL: '/signon/',
        SignonPage: join(dir, 'signon-page.mjs'),
      },
    ),
  )
const call = async (body: Record<string, unknown>) =>
  (await t.req('POST', '/signon/', { admin: ADMIN, ...body })).json as Record<string, unknown>

async function canLogin(user: string, password: string): Promise<true | number> {
  try {
    const c = await mysql.createConnection({ ...MYSQL, user, password })
    await c.end()
    return true
  } catch (e) {
    return Number((e as { errno?: number }).errno)
  }
}

describe('sign-on login provisioning (ctx.signon)', () => {
  it('creates the login, then sets its password again; the account gets no privilege', async () => {
    t = app()
    expect(await call({ op: 'ensure', name: NAME, password: "first'\\pw" })).toEqual({
      created: true,
      passwordChanged: true,
      outcome: 'created',
    })
    expect(await canLogin(NAME, "first'\\pw")).toBe(true)

    expect(await call({ op: 'ensure', name: NAME, password: 'second-pw' })).toEqual({
      created: false,
      passwordChanged: true,
      outcome: 'updated',
    })
    expect(await canLogin(NAME, 'second-pw')).toBe(true)
    expect(await canLogin(NAME, "first'\\pw")).toBe(1045)

    const [grants] = await root.query<mysql.RowDataPacket[]>(`SHOW GRANTS FOR '${NAME}'@'%'`)
    expect(
      grants.map((g) => String(Object.values(g)[0]).replace(/ IDENTIFIED BY PASSWORD '[^']*'/, '')),
    ).toEqual([`GRANT USAGE ON *.* TO \`${NAME}\`@\`%\``])
  })

  it('locks and unlocks the login', async () => {
    t = app()
    await call({ op: 'ensure', name: NAME, password: 'lock-pw' })
    expect(await call({ op: 'lock', name: NAME })).toEqual({ changed: true, terminated: null })
    expect(await canLogin(NAME, 'lock-pw')).toBe(isMariaDb ? 4151 : 3118)
    expect(await call({ op: 'unlock', name: NAME })).toEqual({ changed: true })
    expect(await canLogin(NAME, 'lock-pw')).toBe(true)
  })

  it('a wrong creator account is the error of the server, and nothing is made', async () => {
    t = app()
    const r = await call({
      op: 'ensure',
      admin: { user: MYSQL.user, password: 'not-it' },
      name: NAME,
      password: 'x',
    })
    expect(String(r.error)).toMatch(/Access denied/)
  })

  it('a 33-character name: stored by MariaDB, refused before any statement on MySQL', async () => {
    t = app()
    expect(LONG).toHaveLength(33)
    const made = await call({ op: 'ensure', name: LONG, password: 'long-pw' })
    if (isMariaDb) {
      expect(made).toEqual({ created: true, passwordChanged: true, outcome: 'created' })
      expect(await canLogin(LONG, 'long-pw')).toBe(true)
      // the creator's session told the helper the flavour: the name passes loginName too
      expect(await call({ op: 'name', name: LONG })).toEqual({ name: LONG })
      expect(await call({ op: 'lock', name: LONG })).toEqual({ changed: true, terminated: null })
    } else {
      expect(made).toEqual({
        error: 'The user name is longer than 32 characters',
        kind: 'MysqlLoginProvisionError',
        reason: 'invalid-name',
      })
      expect(await call({ op: 'name', name: LONG })).toMatchObject({
        error: 'The user name is longer than 32 characters',
      })
      const [rows] = await root.query<mysql.RowDataPacket[]>(
        'SELECT COUNT(*) AS n FROM mysql.user WHERE User LIKE ?',
        ['f01p\\_xxx%'],
      )
      expect(rows[0]?.n).toBe(0)
    }
  })
})
