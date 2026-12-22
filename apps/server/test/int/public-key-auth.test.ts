import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import mysql from 'mysql2/promise'
import { type TestContext, afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { MYSQL, testApp, testConfig } from '../support/app.ts'

/**
 * A caching_sha2_password account (MySQL 8's default plugin) over a connection without TLS: where
 * the server's RSA public key comes from (`server_public_key`, `allow_public_key_retrieval`).
 *
 * The server asks for the encrypted password ("full authentication") only while it has no cached
 * entry for the account, so every case empties the cache first (FLUSH PRIVILEGES). MariaDB has no
 * such plugin by default: the file skips itself there.
 */
const USER = 'pkauth_it_u'
const PASSWORD = 'pkauth-it-Secret1'
const tmp = mkdtempSync(join(tmpdir(), 'pkauth-it-'))

let root: mysql.Connection
let serverKey = ''
let t: ReturnType<typeof testApp> | undefined

beforeAll(async () => {
  root = await mysql.createConnection(MYSQL)
  const [[v]] = (await root.query({ sql: 'SELECT VERSION()', rowsAsArray: true })) as unknown as [[[string]]]
  if (/mariadb/i.test(v[0])) return
  await root.query(`DROP USER IF EXISTS '${USER}'@'%'`)
  await root.query(`CREATE USER '${USER}'@'%' IDENTIFIED WITH caching_sha2_password BY '${PASSWORD}'`)
  const [rows] = (await root.query({
    sql: "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'",
    rowsAsArray: true,
  })) as unknown as [string[][]]
  serverKey = rows[0]?.[1] ?? ''
})

afterEach(async () => {
  await t?.close()
  t = undefined
})

afterAll(async () => {
  await root?.query(`DROP USER IF EXISTS '${USER}'@'%'`).catch(() => {})
  await root?.end()
  rmSync(tmp, { recursive: true, force: true })
})

/** Empties the server's cache of authenticated accounts: the next login is a full authentication. */
async function forgetLogins(ctx: TestContext): Promise<void> {
  if (serverKey === '') ctx.skip()
  await root.query('FLUSH PRIVILEGES')
}

const message = (r: { json: Record<string, unknown> }) =>
  String((r.json.error as { message?: string })?.message)

describe('the RSA public key of a caching_sha2_password login without TLS', () => {
  it('by default the key is asked from the server, as mysqlnd does: the login works', async (ctx) => {
    await forgetLogins(ctx)
    t = testApp()
    const r = await t.login(USER, PASSWORD)
    expect(r.status).toBe(200)
    const s = await t.req('GET', '/api/auth/state')
    expect(s.json).toMatchObject({ authenticated: true, user: USER })
  })

  it('allow_public_key_retrieval: false refuses to ask, and the login says what to configure', async (ctx) => {
    await forgetLogins(ctx)
    t = testApp(testConfig({}, { allow_public_key_retrieval: false }))
    const r = await t.login(USER, PASSWORD)
    expect(r.status).toBe(403)
    expect(message(r)).toMatch(
      /^2061: Authentication plugin 'caching_sha2_password' reported error: Authentication requires secure connection\./,
    )
    expect(message(r)).toContain('allow_public_key_retrieval')
    expect(message(r)).toContain('server_public_key')
    expect(message(r)).toContain('TLS')
    // nothing of the password went to the server: the account is still not cached, and the same
    // login is refused again
    expect((await t.login(USER, PASSWORD)).status).toBe(403)
  })

  it('server_public_key (the PEM itself) logs in without asking, also when asking is forbidden', async (ctx) => {
    await forgetLogins(ctx)
    t = testApp(testConfig({}, { server_public_key: serverKey, allow_public_key_retrieval: false }))
    expect((await t.login(USER, PASSWORD)).status).toBe(200)
    // the pooled connections of the session authenticate the same way
    const q = await t.req('GET', '/api/auth/state')
    expect(q.json).toMatchObject({ authenticated: true, user: USER })
  })

  it('server_public_key as a file path', async (ctx) => {
    await forgetLogins(ctx)
    const file = join(tmp, 'server-public-key.pem')
    writeFileSync(file, serverKey)
    t = testApp(testConfig({}, { server_public_key: file, allow_public_key_retrieval: false }))
    expect((await t.login(USER, PASSWORD)).status).toBe(200)
  })

  it("a key that is not the server's does not log in, and the server is not asked for another", async (ctx) => {
    await forgetLogins(ctx)
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .publicKey.export({ type: 'spki', format: 'pem' })
      .toString()
    t = testApp(testConfig({}, { server_public_key: other }))
    const r = await t.login(USER, PASSWORD)
    expect(r.status).toBe(403)
    expect(message(r)).toMatch(/^1045: Access denied for user/)
  })

  it('a key file that cannot be read fails the login instead of falling back to asking', async (ctx) => {
    await forgetLogins(ctx)
    t = testApp(testConfig({}, { server_public_key: join(tmp, 'missing.pem') }))
    const r = await t.login(USER, PASSWORD)
    expect(r.status).toBe(403)
    expect(message(r)).toMatch(/^2061: The server's RSA public key \(server_public_key\) cannot be read: /)
  })

  it('the control link follows the same settings and reports the refusal', async (ctx) => {
    await forgetLogins(ctx)
    t = testApp(
      testConfig({}, { controluser: USER, controlpass: PASSWORD, control_allow_public_key_retrieval: false }),
    )
    const refused = await t.deps.pools.control.acquire('pkauth-it', 1, MYSQL, [])
    try {
      expect(refused.viaControlUser).toBe(false)
      expect(refused.error).toMatch(/^Authentication plugin 'caching_sha2_password' reported error: /)
    } finally {
      refused.conn.release()
    }
    await t.close()
    t = testApp(
      testConfig({}, { controluser: USER, controlpass: PASSWORD, control_server_public_key: serverKey }),
    )
    const pinned = await t.deps.pools.control.acquire('pkauth-it', 1, MYSQL, [])
    try {
      expect(pinned).toMatchObject({ viaControlUser: true, error: null })
    } finally {
      pinned.conn.release()
    }
  })
})
