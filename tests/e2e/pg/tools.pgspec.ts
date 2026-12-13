import { expect, test } from '@playwright/test'
import { adminPage, dbName, scalar } from './admin-fixtures.ts'
import { login, runSql } from './fixtures.ts'

/**
 * The tools of the PostgreSQL pages: copies of a table and of a database from the Operations page.
 */
const DBT = dbName('tools')
const COPIES = [dbName('tools_copy')]
const shop = `/s/1/db/${DBT}/schema/shop`

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const page = await adminPage(browser)
  await runSql(page, `CREATE DATABASE ${DBT}`)
  await runSql(
    page,
    `CREATE SCHEMA shop;
     CREATE SCHEMA archive;
     CREATE TABLE shop.items (id serial PRIMARY KEY, name text NOT NULL);
     INSERT INTO shop.items (name) SELECT 'item ' || g FROM generate_series(1, 25) g;`,
    DBT,
  )
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await adminPage(browser)
  for (const d of [DBT, ...COPIES]) await runSql(page, `DROP DATABASE IF EXISTS ${d} WITH (FORCE)`)
  await page.close()
})

test('a table is copied into another schema with its rows, from the Operations page', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/t/items`)
  await page.locator('#topmenu [data-tab="operation"]').click()
  const copy = page.getByTestId('operations-copy')
  await expect(copy.getByTestId('copy-name')).toHaveValue('items_copy')
  await copy.getByTestId('copy-schema').fill('archive')
  await copy.getByTestId('copy-name').fill('items_kept')
  // the statements are shown before anything runs
  await expect(copy).toContainText('CREATE TABLE "archive"."items_kept" (LIKE "shop"."items" INCLUDING ALL)')
  await expect(copy).toContainText('INSERT INTO "archive"."items_kept"')
  await copy.locator('[data-field="foreignKeys"]').uncheck()
  await copy.getByTestId('copy-run').click()
  await expect(page).toHaveURL(/\/schema\/archive\/t\/items_kept/)
  expect(await scalar(page, 'SELECT count(*) FROM archive.items_kept', DBT)).toBe('25')

  // the structure alone
  await page.goto(`${shop}/t/items`)
  await page.locator('#topmenu [data-tab="operation"]').click()
  const again = page.getByTestId('operations-copy')
  await again.getByTestId('copy-name').fill('items_empty')
  await again.getByTestId('copy-content').getByLabel('Structure only').check()
  await expect(again).not.toContainText('INSERT INTO')
  await again.getByTestId('copy-run').click()
  await expect(page).toHaveURL(/\/t\/items_empty/)
  expect(await scalar(page, 'SELECT count(*) FROM shop.items_empty', DBT)).toBe('0')

  // a name that is taken: the server's refusal, nothing changed
  await page.goto(`${shop}/t/items`)
  await page.locator('#topmenu [data-tab="operation"]').click()
  const taken = page.getByTestId('operations-copy')
  await taken.getByTestId('copy-name').fill('items_empty')
  await taken.getByTestId('copy-run').click()
  await expect(taken).toContainText('already exists')
})

test('a database is copied under a new name', async ({ page }) => {
  const [target = ''] = COPIES
  await login(page)
  await page.goto(`/s/1/db/${DBT}/operations`)
  const copy = page.getByTestId('operations-copy')
  await expect(copy.getByTestId('copy-name')).toHaveValue(`${DBT}_copy`)
  await copy.getByTestId('copy-name').fill(target)
  await expect(copy).toContainText(`CREATE DATABASE "${target}" TEMPLATE "${DBT}"`)
  await copy.getByTestId('copy-run').click()
  await expect(page).toHaveURL(new RegExp(`/db/${target}(/|$)`), { timeout: 60_000 })
  expect(await scalar(page, 'SELECT count(*) FROM shop.items', target)).toBe('25')
})

test('the monitor draws the charts from successive readings, and the advisor lists what holds', async ({
  page,
}) => {
  await login(page)
  await page.locator('#topmenu [data-tab="status"]').click()
  const status = page.getByTestId('engine-status')
  await status.locator('[data-pill="monitor"]').click()
  const monitor = page.getByTestId('status-monitor')
  await monitor.getByTestId('monitor-every').selectOption('2')
  for (const id of ['connections', 'transactions', 'cache-hit', 'locks', 'replication']) {
    await expect(monitor.locator(`[data-chart="${id}"] canvas`)).toHaveCount(1)
  }
  // a rate needs two readings
  await expect(monitor).toHaveAttribute('data-readings', /^([3-9]|\d\d)$/, { timeout: 15_000 })
  await expect(monitor.locator('[data-chart="transactions"] [data-testid="monitor-last"]')).not.toContainText(
    '–',
  )
  await expect(monitor.locator('[data-chart="connections"] [data-testid="monitor-last"]')).toContainText(
    /^\d+ · /,
  )

  await status.locator('[data-pill="advisor"]').click()
  const advisor = page.getByTestId('status-advisor')
  // the test server runs with fsync off: the advisor puts that first
  const fsync = await scalar(page, 'SHOW fsync')
  if (fsync === 'off') {
    await expect(advisor.locator('tbody tr').first()).toHaveAttribute('data-rule', 'fsync-off')
    await expect(advisor.locator('[data-rule="fsync-off"]')).toHaveAttribute('data-severity', 'critical')
  } else {
    await expect(advisor.locator('[data-rule="fsync-off"]')).toHaveCount(0)
  }
})
