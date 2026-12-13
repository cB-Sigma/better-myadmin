import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Page, expect, test } from '@playwright/test'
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
     INSERT INTO shop.items (name) SELECT 'item ' || g FROM generate_series(1, 25) g;
     CREATE TABLE shop.files (id integer PRIMARY KEY, body bytea, day date, at timestamp, span interval);
     INSERT INTO shop.files VALUES (1, '\\x00ff41'::bytea, NULL, NULL, NULL);`,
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

const cell = (page: Page, row: number, column: string) =>
  page.getByTestId('engine-grid-table').locator(`tr[data-row="${row}"] td[data-column="${column}"]`)

test('the insert form picks dates, builds an interval and reads a file into a bytea value', async ({
  page,
}) => {
  const path = join(tmpdir(), `bma-e2e-${process.pid}.bin`)
  writeFileSync(path, Buffer.from([1, 2, 3, 250, 0, 65]))
  await login(page)
  await page.goto(`${shop}/t/files/insert`)
  const form = page.getByTestId('engine-insert')
  await form.locator('#engine_field_id').fill('2')
  await form.locator('tr[data-field="day"] [data-testid="value-picker"]').fill('2026-05-17')
  await expect(form.locator('#engine_field_day')).toHaveValue('2026-05-17')
  await form.locator('tr[data-field="at"] [data-testid="value-picker"]').fill('2026-05-17T08:30:15')
  await expect(form.locator('#engine_field_at')).toHaveValue('2026-05-17 08:30:15')
  const span = form.locator('tr[data-field="span"] [data-testid="value-interval"]')
  await span.locator('summary').click()
  await span.locator('[data-unit="days"]').fill('3')
  await span.locator('[data-unit="hours"]').fill('4')
  await span.getByTestId('value-interval-apply').click()
  await expect(form.locator('#engine_field_span')).toHaveValue('3 days 04:00:00')
  await form.locator('tr[data-field="body"] [data-testid="value-upload"]').setInputFiles(path)
  await expect(form.locator('#engine_field_body')).toHaveValue('010203fa0041')
  await page.getByTestId('engine-insert-go').click()
  await expect(page).toHaveURL(/t\/files\/browse/)
  expect(
    await scalar(
      page,
      "SELECT encode(body, 'hex') || ' ' || day || ' ' || at || ' ' || span FROM shop.files WHERE id = 2",
      DBT,
    ),
  ).toBe('010203fa0041 2026-05-17 2026-05-17 08:30:15 3 days 04:00:00')
})

test('the grid replaces a bytea value from a file and saves a value to a file', async ({ page }) => {
  const path = join(tmpdir(), `bma-e2e-grid-${process.pid}.bin`)
  writeFileSync(path, Buffer.alloc(6000, 7))
  await login(page)
  await page.goto(`${shop}/t/files?sort=id`)
  await expect(cell(page, 0, 'body')).toHaveCount(1)
  // the value is saved as a file from its editor
  await cell(page, 0, 'body').dblclick()
  const editor = page.getByTestId('engine-cell-editor')
  const saving = page.waitForEvent('download')
  await editor.getByTestId('value-download').click()
  const saved = await saving
  expect(saved.suggestedFilename()).toBe('body.bin')
  const { readFileSync } = await import('node:fs')
  expect([...readFileSync(await saved.path())]).toEqual([0, 255, 65])
  // a file longer than the grid types as hexadecimal digits is stored as it is
  await editor.getByTestId('value-upload').setInputFiles(path)
  await expect(cell(page, 0, 'body')).toHaveAttribute('data-pending', 'true')
  await page.getByTestId('engine-save').click()
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  expect(
    await scalar(
      page,
      "SELECT length(body) || ' ' || get_byte(body, 5999) FROM shop.files WHERE id = 1",
      DBT,
    ),
  ).toBe('6000 7')
  // a date of the grid from the picker
  await cell(page, 0, 'day').dblclick()
  await page.getByTestId('engine-cell-editor').getByTestId('value-picker').fill('2027-01-31')
  await page.getByTestId('engine-cell-editor').locator('input[aria-label="day"]').press('Enter')
  await page.getByTestId('engine-save').click()
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  expect(await scalar(page, 'SELECT day::text FROM shop.files WHERE id = 1', DBT)).toBe('2027-01-31')
})
