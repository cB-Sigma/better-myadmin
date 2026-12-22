import { expect, test } from '@playwright/test'
import mysql from 'mysql2/promise'
import { MSSQL_INDEX, SQLITE } from './servers.ts'

/**
 * The release, end to end: the production server serves the built SPA (hashed assets cached
 * forever), the setup script is closed because a configuration file exists, a MySQL account logs
 * in with cookie auth and browses a table.
 */
const ROOT = {
  host: process.env.BMA_TEST_HOST ?? '127.0.0.1',
  port: Number(process.env.BMA_TEST_PORT ?? 3306),
  user: 'root',
  password: process.env.BMA_TEST_PASSWORD ?? 'root',
  allowPublicKeyRetrieval: true,
  multipleStatements: true,
}
const USER = 'f07_smoke'
const DB = 'f07_smoke'

test.beforeAll(async () => {
  const c = await mysql.createConnection(ROOT)
  await c.query(`DROP DATABASE IF EXISTS ${DB}; CREATE DATABASE ${DB}; USE ${DB};
    CREATE TABLE fruit (id INT PRIMARY KEY AUTO_INCREMENT, name VARCHAR(40)) ENGINE=InnoDB;
    INSERT INTO fruit (name) VALUES ('apple'), ('banana'), ('cherry');
    DROP USER IF EXISTS '${USER}'@'%'; CREATE USER '${USER}'@'%' IDENTIFIED BY '${USER}';
    GRANT ALL ON \`f07\\_smoke\`.* TO '${USER}'@'%';`)
  await c.end()
})

test.afterAll(async () => {
  const c = await mysql.createConnection(ROOT)
  await c.query(`DROP DATABASE IF EXISTS ${DB}; DROP USER IF EXISTS '${USER}'@'%'`)
  await c.end()
})

test('serves the built app, setup closed', async ({ request }) => {
  const index = await request.get('/')
  expect(index.status()).toBe(200)
  const html = await index.text()
  const asset = /\/assets\/[^"]+\.js/.exec(html)?.[0]
  expect(asset).toBeDefined()
  const js = await request.get(asset as string)
  expect(js.status()).toBe(200)
  expect(js.headers()['cache-control']).toBe('public, max-age=31536000, immutable')
  // the files whose names do not change between releases are always revalidated: a browser must
  // not reuse an older index.html, whose asset names a newer release no longer serves
  expect(index.headers()['cache-control']).toBe('no-cache')
  expect((await request.get('/theme-init.js')).headers()['cache-control']).toBe('no-cache')
  // a client route falls back to the SPA
  expect((await request.get('/s/1/db/x/t/y/browse')).status()).toBe(200)
  const setup = await request.get('/api/setup')
  expect(await setup.json()).toMatchObject({
    error: { message: 'Configuration already exists, setup is disabled!' },
  })
})

test('logs in and browses a table', async ({ page }) => {
  await page.goto('/')
  await page.locator('#input_username').fill(USER)
  await page.locator('#input_password').fill(USER)
  await page.locator('#input_go').click()
  await expect(page.locator('#pma_navigation')).toBeVisible()
  // the navigation tree: the database, then the table
  await page.locator('#pma_navigation').getByRole('link', { name: DB, exact: true }).click()
  await page.locator('#pma_navigation').getByRole('link', { name: 'fruit', exact: true }).click()
  // the table's default action is Browse
  await expect(page).toHaveURL(new RegExp(`/db/${DB}/t/fruit/browse`))
  await expect(page.getByRole('status').filter({ hasText: /Showing rows 0 -\s+2 \(3 total/ })).toBeVisible()
  await expect(page.locator('table.table_results tbody tr')).toHaveCount(3)
  await expect(page.locator('table.table_results tbody')).toContainText('banana')
})

/** The second server of the smoke configuration (playwright.config.ts): SQLite files. */
test('opens the SQLite files beside it and browses a table', async ({ page }) => {
  test.skip(!SQLITE.enabled, 'BMA_SMOKE_SQLITE=0')
  // config authentication: no login form, the server opens
  await page.goto(`/s/${SQLITE.index}`)
  await expect(page.getByTestId('engine-home')).toContainText('SQLite')
  await page.goto(`/s/${SQLITE.index}/db/smoke.db/schema/main/t/fruit`)
  await expect(page.getByTestId('engine-count')).toContainText('3')
  await expect(page.getByTestId('engine-grid-table')).toContainText('banana')
  // a connection process opened the file read-only, as every rule is unless it says otherwise
  await page.goto(`/s/${SQLITE.index}/db/smoke.db/info`)
  await expect(page.getByTestId('engine-namespace-info')).toContainText('Read only')
  await expect(page.locator('[data-fact="readOnly"]')).toContainText('Yes')
})

/** The next server of the smoke configuration (playwright.config.ts): a SQL Server. */
const MSSQL = {
  enabled: process.env.BMA_SMOKE_MSSQL !== '0',
  user: process.env.BMA_SMOKE_MSSQL_USER ?? 'sa',
  password: process.env.BMA_SMOKE_MSSQL_PASSWORD ?? 'Bma-Dev-Pass-2026!',
}
const MSSQL_DB = `bmas_smoke_${process.pid}`

test('logs in to the SQL Server beside it and browses a table', async ({ page }) => {
  test.skip(!MSSQL.enabled, 'BMA_SMOKE_MSSQL=0')
  await page.goto('/')
  const choice = page.locator('#select_server')
  await expect(choice.locator('option')).toHaveCount(MSSQL_INDEX)
  await choice.selectOption({ label: 'Smoke SQL Server (SQL Server)' })
  await page.locator('#input_username').fill(MSSQL.user)
  await page.locator('#input_password').fill(MSSQL.password)
  await page.locator('#input_go').click()
  await expect(page.getByTestId('engine-home')).toContainText('SQL Server')
  await expect(page).toHaveURL(new RegExp(`/s/${MSSQL_INDEX}`))

  const token = (await page.context().cookies()).find((c) => c.name === 'bma_token')?.value ?? ''
  const run = async (text: string, database?: string) => {
    const path = database === undefined ? '' : `/databases/${database}`
    const res = await page.request.post(`/api/servers/${MSSQL_INDEX}${path}/execute`, {
      headers: { 'X-BMA-Token': token },
      data: { query: { language: 'sql:mssql', text } },
    })
    const body = (await res.json()) as { statements?: { error: { message: string } | null }[] }
    expect(res.ok()).toBe(true)
    expect(body.statements?.find((s) => s.error !== null)?.error ?? null).toBeNull()
  }
  const drop = `IF DB_ID(N'${MSSQL_DB}') IS NOT NULL BEGIN ALTER DATABASE [${MSSQL_DB}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${MSSQL_DB}] END`
  await run(drop)
  await run(`CREATE DATABASE [${MSSQL_DB}]`)
  try {
    await run(
      "CREATE TABLE dbo.fruit (id int IDENTITY PRIMARY KEY, name nvarchar(40)); INSERT INTO dbo.fruit (name) VALUES (N'apple'), (N'banana'), (N'cherry')",
      MSSQL_DB,
    )
    await page.goto(`/s/${MSSQL_INDEX}/db/${MSSQL_DB}/schema/dbo/t/fruit`)
    await expect(page.getByTestId('engine-count')).toContainText('3')
    await expect(page.getByTestId('engine-grid-table')).toContainText('banana')
    await page.goto(`/s/${MSSQL_INDEX}/db/${MSSQL_DB}/schema/dbo/t/fruit/definition`)
    await expect(page.getByTestId('engine-definition').locator('pre')).toContainText(
      'CREATE TABLE [dbo].[fruit]',
    )
  } finally {
    await page.goto(`/s/${MSSQL_INDEX}`)
    await run(drop)
  }
})
