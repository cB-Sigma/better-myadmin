import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { E2E_PORT, NESTED, ONE, PEOPLE, SQLITE_ROOT, databases, execute, signOn } from './fixtures.ts'

/**
 * Who may open what: the configuration refuses a SQLite server whose login names nobody, each
 * person sees the entries their rules name (server 2, signon), writing needs a grant, a request
 * without a person opens nothing, and no path outside the rules can be reached.
 */
const repo = join(dirname(fileURLToPath(import.meta.url)), '../../..')

/** Starts the server on a configuration and returns what it printed when it refused it. */
function refusal(config: Record<string, unknown>): { status: number | null; output: string } {
  const dir = mkdtempSync(join(tmpdir(), 'bma-e2e-sqlite-bad-'))
  const file = join(dir, 'config.json')
  writeFileSync(
    file,
    JSON.stringify({ blowfish_secret: 'e2e-secret-e2e-secret-e2e-secret-0123', DataDir: dir, ...config }),
  )
  const r = spawnSync(
    join(repo, 'apps/server/node_modules/.bin/tsx'),
    [join(repo, 'apps/server/src/main.ts'), '--config', file, '--port', '0', '--host', '127.0.0.1'],
    { encoding: 'utf8', timeout: 60_000 },
  )
  return { status: r.status, output: `${r.stdout}${r.stderr}` }
}

test.describe('the configuration', () => {
  const files = [{ path: '/srv/a.db' }]
  for (const [what, server, says] of [
    ['cookie without login_server', { auth_type: 'cookie' }, /login_server/],
    ['http without login_server', { auth_type: 'http' }, /login_server/],
    ['config without single_user', { auth_type: 'config' }, /single_user/],
    [
      'an allow block with an unknown list',
      { auth_type: 'signon', sqlite_files: [{ path: '/a.db', allow: { read: 'x' } }] },
      /allow/,
    ],
    [
      'a misspelt read_only',
      { auth_type: 'signon', sqlite_files: [{ path: '/a.db', readonly: false }] },
      /sqlite_files/,
    ],
  ] as const) {
    test(`refuses a SQLite server with ${what}`, () => {
      const r = refusal({ Servers: [{ engine: 'sqlite', sqlite_files: files, ...server }] })
      expect(r.status).not.toBe(0)
      expect(r.output).toMatch(/Servers\.1/)
      expect(r.output).toMatch(says)
    })
  }
})

test.describe('the rules of each person', () => {
  test('an entry that does not name the person is hidden, not just refused', async ({ page }) => {
    await signOn(page, { user: 'ann', email: 'ann@example.com' })
    expect(await databases(page, PEOPLE)).toEqual(['shop', 'wal'])
    const hidden = await page.request.get(
      `/api/servers/${PEOPLE}/tree?parent=${encodeURIComponent(JSON.stringify([{ kind: 'database', name: 'vault' }]))}`,
    )
    expect(hidden.ok()).toBe(false)
    await page.goto(`/s/${PEOPLE}/db/vault/schema/main/t/archived`)
    await expect(page.getByTestId('engine-grid-table')).toHaveCount(0)
    // the person it names sees it, by address without regard to case
    await signOn(page, { user: 'b', email: 'Boss@Example.com' })
    expect(await databases(page, PEOPLE)).toEqual(['shop', 'vault', 'wal'])
  })

  test('a person without a write grant reads a writable file and cannot change it', async ({ page }) => {
    await signOn(page, { user: 'ann', email: 'ann@example.com' })
    await page.goto(`/s/${PEOPLE}/db/shop/schema/main/t/customers`)
    await expect(page.getByTestId('engine-grid-table')).toBeVisible()
    await expect(page.locator('#topmenu [data-tab="insert"]')).toHaveCount(0)
    const r = await execute(page, PEOPLE, 'shop', "UPDATE customers SET name = 'x' WHERE id = 1")
    expect(r.error).toMatch(/read-?only/i)
    // a rule that grants nobody: read-only for everyone, however writable on disk
    const wal = await execute(page, PEOPLE, 'wal', "INSERT INTO t VALUES ('ann')")
    expect(wal.error).toMatch(/read-?only/i)
  })

  test('the group the rule names may write', async ({ page }) => {
    await signOn(page, { user: 'wes', email: 'wes@example.com', groups: ['writers'] })
    await page.goto(`/s/${PEOPLE}/db/shop/schema/main/t/customers`)
    await expect(page.locator('#topmenu [data-tab="insert"]')).toHaveCount(1)
    const r = await execute(page, PEOPLE, 'shop', 'CREATE TABLE e2e_people (x); DROP TABLE e2e_people')
    expect(r.error).toBeNull()
    // the same person in another group is another person as far as the rules go
    await signOn(page, { user: 'wes', email: 'wes@example.com', groups: ['readers'] })
    const again = await execute(page, PEOPLE, 'shop', 'CREATE TABLE e2e_people (x)')
    expect(again.error).toMatch(/read-?only/i)
  })

  test('a request that names no person opens nothing', async ({ page }) => {
    await page.context().clearCookies()
    const res = await page.request.get(`/api/servers/${PEOPLE}/tree`)
    expect(res.status()).toBeGreaterThanOrEqual(400)
    expect(await res.text()).not.toContain('shop')
    // a sign-on cookie this server did not write is no person either
    const url = `http://127.0.0.1:${E2E_PORT}/`
    await page.context().addCookies([{ name: 'SignonPeople', value: 'forged', url }])
    const forged = await page.request.get(`/api/servers/${PEOPLE}/tree`)
    expect(forged.status()).toBeGreaterThanOrEqual(400)
  })
})

test.describe('no way to an unconfigured path', () => {
  test('names outside the rules, links and ATTACH of a path are refused', async ({ page }) => {
    await page.goto(`/s/${ONE}`)
    for (const name of [
      'link.db',
      'readme.txt',
      '../outside/secret.db',
      join(SQLITE_ROOT, 'outside', 'secret.db'),
    ]) {
      const r = await execute(page, ONE, name, 'SELECT 1')
      expect(r.status, name).toBeGreaterThanOrEqual(400)
    }
    const attach = await execute(
      page,
      ONE,
      'shop.db',
      `ATTACH '${join(SQLITE_ROOT, 'outside', 'secret.db')}' AS s`,
    )
    expect(attach.error).not.toBeNull()
    const vacuum = await execute(
      page,
      ONE,
      'shop.db',
      `VACUUM INTO '${join(SQLITE_ROOT, 'outside', 'copy.db')}'`,
    )
    expect(vacuum.error).not.toBeNull()
    const body = JSON.stringify(
      (await execute(page, ONE, 'shop.db', 'SELECT * FROM pragma_database_list')).body,
    )
    expect(body).not.toContain('TOPSECRET')
  })
})

test.describe('an open directory with narrower entries inside it', () => {
  test('the narrower entry decides, whichever name reaches the file', async ({ page }) => {
    await signOn(page, { user: 'ann', email: 'ann@example.com' })
    await page.goto(`/s/${NESTED}`)
    await expect(page.getByTestId('engine-home')).toBeVisible()
    // shop.db has an entry of its own, nested/ a directory entry of its own: neither names ann
    expect(await databases(page, NESTED)).toEqual(['wal.db'])
    for (const name of ['shop.db', 'shop', 'nested/notes.sqlite']) {
      const r = await execute(page, NESTED, name, 'SELECT 1')
      expect(r.status, name).toBe(404)
    }
    await page.goto(`/s/${NESTED}/db/shop.db/schema/main/t/customers`)
    await expect(page.getByTestId('engine-grid-table')).toHaveCount(0)
    const attach = await execute(page, NESTED, 'wal.db', "ATTACH 'shop.db' AS s")
    expect(attach.error).toMatch(/ATTACH/)

    // the people the narrower entries name see those files, each once, under that entry's name
    await signOn(page, { user: 'b', email: 'boss@example.com', groups: ['notes'] })
    await page.goto(`/s/${NESTED}`)
    await expect(page.getByTestId('engine-home')).toBeVisible()
    expect(await databases(page, NESTED)).toEqual(['nested/notes.sqlite', 'shop', 'wal.db'])
    await page.goto(`/s/${NESTED}/db/shop/schema/main/t/customers`)
    await expect(page.getByTestId('engine-grid-table')).toBeVisible()
  })
})
