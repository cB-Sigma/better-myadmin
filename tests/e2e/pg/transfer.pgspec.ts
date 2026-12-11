import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { adminPage, dbName, rows, scalar, setField } from './admin-fixtures.ts'
import { FIXTURE, PG, login, runSql } from './fixtures.ts'

/**
 * Export and import against a real PostgreSQL server: a script of a schema read in the page, a
 * database saved to a file and read into another one, a script with a statement that fails, and
 * rows as CSV out of and into a table.
 */
const SRC = dbName('exp')
const DST = dbName('imp')
const src = `/s/1/db/${SRC}`

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const page = await adminPage(browser)
  for (const d of [SRC, DST]) await runSql(page, `CREATE DATABASE ${d}`)
  await runSql(page, FIXTURE(PG.plainUser), SRC)
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await adminPage(browser)
  for (const d of [SRC, DST]) await runSql(page, `DROP DATABASE IF EXISTS ${d} WITH (FORCE)`)
  await page.close()
})

test('a schema is exported as a script shown in the page', async ({ page }) => {
  await login(page)
  await page.goto(`${src}/schema/shop`)
  await page.locator('#topmenu [data-tab="export"]').click()
  await expect(page.getByTestId('engine-export')).toContainText('shop')
  await page.getByTestId('export-as-text').check()
  await page.getByTestId('export-go').click()
  const text = page.getByTestId('export-text')
  await expect(text).toContainText('CREATE TABLE')
  await expect(text).toContainText('customers')
  await expect(text).toContainText('big_orders')

  // only what is selected: one table and nothing else
  await page.getByTestId('export-custom').check()
  await expect(page.getByTestId('export-go')).toBeDisabled()
  await page.getByTestId('export-tree').locator('[data-pick="events"] input[type="checkbox"]').first().check()
  await page.getByTestId('export-go').click()
  await expect(text).toContainText('events')
  await expect(text).not.toContainText('customers')
})

test('a database saved to a file is read into another database: the same tables and rows', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${src}/export`)
  await setField(page, 'data', 'insert')
  await page.getByTestId('export-filename').fill('@DATABASE@-backup')
  const waiting = page.waitForEvent('download')
  await page.getByTestId('export-go').click()
  const download = await waiting
  expect(download.suggestedFilename()).toBe(`${SRC}-backup.sql`)
  await expect(page.getByTestId('export-done')).toContainText(`${SRC}-backup.sql`)
  const path = await download.path()
  const script = readFileSync(path, 'utf8')
  expect(script).toContain('INSERT INTO')
  expect(script).toContain('CREATE TYPE')

  await page.goto(`/s/1/db/${DST}`)
  await page.locator('#topmenu [data-tab="import"]').click()
  await page.getByTestId('import-file').setInputFiles(path)
  await page.getByTestId('import-go').click()
  await expect(page.getByTestId('import-done')).toHaveAttribute('data-ok', 'true', { timeout: 60_000 })
  await expect(page.getByTestId('import-issues')).toHaveCount(0)
  const counts =
    "SELECT (SELECT count(*) FROM shop.customers) || ',' || (SELECT count(*) FROM shop.orders) || ',' || (SELECT count(*) FROM shop.big_orders) || ',' || (SELECT shop.add(2, 3))"
  expect(await scalar(page, counts, DST)).toBe(await scalar(page, counts, SRC))
  expect(await scalar(page, counts, DST)).toMatch(/^60,130,\d+,5$/)
  // values of every kind arrive as they left
  const sample =
    'SELECT name, mood::text, tags::text, meta::text, encode(blob, $$hex$$), md5(note) FROM shop.orders o JOIN shop.customers c ON c.id = o.customer_id ORDER BY o.id LIMIT 5'
  expect(await rows(page, sample, DST)).toEqual(await rows(page, sample, SRC))
})

test('a script with a statement that fails: reported with its line and code, the rest runs when asked to', async ({
  page,
}) => {
  await login(page)
  await page.goto(`/s/1/db/${DST}/import`)
  await page.getByTestId('import-source').locator('[data-pill="text"]').click()
  const script =
    'CREATE TABLE shop.kept (id integer);\nINSERT INTO shop.nothing_here VALUES (1);\nINSERT INTO shop.kept VALUES (1), (2);\n'
  await page.getByTestId('import-text').fill(script)
  await page.getByTestId('import-continue').check()
  await page.getByTestId('import-go').click()
  await expect(page.getByTestId('import-done')).toBeVisible()
  const issue = page.getByTestId('import-issues').locator('tr[data-issue-line="2"]')
  await expect(issue).toContainText('42P01')
  await expect(issue).toContainText('shop.nothing_here')
  expect(await scalar(page, 'SELECT count(*)::text FROM shop.kept', DST)).toBe('2')

  // stopping at the first error leaves what came after it undone
  await page.getByTestId('import-text').fill(script.replaceAll('kept', 'kept2'))
  await page.getByTestId('import-stop').check()
  await page.getByTestId('import-go').click()
  await expect(page.getByTestId('import-issues').locator('tr[data-issue-line="2"]')).toContainText('42P01')
  await expect(page.getByTestId('import-done').or(page.getByTestId('import-failed'))).toBeVisible()
  expect(await scalar(page, 'SELECT count(*)::text FROM shop.kept2', DST)).toBe('0')

  // the statement that failed opens in the query page
  await page.getByTestId('import-issues').locator('[data-action="open-in-sql"]').first().click()
  await expect(page.getByTestId('engine-console').locator('.cm-content')).toContainText('shop.nothing_here')
})

test('rows as CSV: out of a table and of a query, and into a table with its columns matched', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${src}/schema/shop/t/events`)
  await page.locator('#topmenu [data-tab="export"]').click()
  await page.getByTestId('export-modes').locator('[data-pill="bulk"]').click()
  await page.getByTestId('export-fields').locator('[data-field="n"]').uncheck()
  await page.getByTestId('export-as-text').check()
  await page.getByTestId('export-go').click()
  await expect(page.getByTestId('export-text')).toContainText('at,what')
  await expect(page.getByTestId('export-text')).toContainText('2026-01-02 11:00:00,stop')

  // the result of a query, saved as a file
  await page.goto(`${src}/schema/shop/export`)
  await page.getByTestId('export-modes').locator('[data-pill="bulk"]').click()
  await page.getByTestId('export-query-text').fill('SELECT what, n * 2 AS twice FROM shop.events ORDER BY n')
  const waiting = page.waitForEvent('download')
  await page.getByTestId('export-go').click()
  const download = await waiting
  expect(download.suggestedFilename()).toMatch(/\.csv$/)
  expect(
    readFileSync(await download.path(), 'utf8')
      .trim()
      .split(/\r?\n/),
  ).toEqual(['what,twice', 'start,2', 'stop,4', 'pause,6'])

  // into the table: the columns of the file are matched by their names, whatever their order
  await page.goto(`${src}/schema/shop/t/events`)
  await page.locator('#topmenu [data-tab="import"]').click()
  await page.getByTestId('import-source').locator('[data-pill="text"]').click()
  await page.getByTestId('import-text').fill('what,n,at\n"resumed, late",9,2026-02-01 10:00:00\nended,10,\n')
  const preview = page.getByTestId('import-preview-table')
  await expect(preview.locator('[data-map="0"]')).toHaveValue('what')
  await expect(preview.locator('[data-map="2"]')).toHaveValue('at')
  await expect(preview).toContainText('resumed, late')
  // one column of the table cannot take two columns of the file
  await preview.locator('[data-map="1"]').selectOption('what')
  await expect(page.getByTestId('import-mapping-problem')).toBeVisible()
  await expect(page.getByTestId('import-go')).toBeDisabled()
  await preview.locator('[data-map="1"]').selectOption('n')
  await page.getByTestId('import-go').click()
  await expect(page.getByTestId('import-done')).toHaveAttribute('data-records', '2')
  expect(
    await rows(page, 'SELECT what, n::text, at::text FROM shop.events e WHERE n >= 9 ORDER BY e.n', SRC),
  ).toEqual([
    ['resumed, late', '9', '2026-02-01 10:00:00'],
    ['ended', '10', 'NULL'],
  ])

  // a file the table cannot take is refused whole, with the server's words
  await page.getByTestId('import-text').fill('what,n,at\nbad,not-a-number,\n')
  await page.getByTestId('import-go').click()
  await expect(page.getByTestId('engine-import').getByTestId('engine-error')).toContainText('22P02')
  expect(await scalar(page, "SELECT count(*)::text FROM shop.events WHERE what = 'bad'", SRC)).toBe('0')
})
