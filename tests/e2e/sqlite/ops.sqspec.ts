import { readFileSync } from 'node:fs'
import { type Page, expect, test } from '@playwright/test'
import { databaseOf, open, removeDatabase, run, runSql, script, sqlPage } from './console-fixtures.ts'

/**
 * What a SQLite database offers beyond its rows: the query page asks before a statement that
 * drops or changes every row, the export page gives a copy of the whole file, and the database's
 * PRAGMAs are on its Configuration page.
 */
const DB = databaseOf('ops')
const dbPage = (rest: string) => `/s/1/db/${encodeURIComponent(DB)}/${rest}`
const count = async (page: Page) => String((await runSql(page, DB, 'SELECT count(*) FROM items'))[0]?.[0])

test.describe.configure({ mode: 'serial' })

test.beforeAll(() => {
  script(
    DB,
    "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items (name) VALUES ('a'), ('b');",
  )
})
test.afterAll(() => removeDatabase(DB))

test('the home page links the pages of the server and folds its capabilities away', async ({ page }) => {
  await open(page)
  const pages = page.getByTestId('engine-home-pages')
  await expect(pages.getByRole('link', { name: 'Databases' })).toBeVisible()
  await expect(page.getByTestId('engine-home-caps')).toBeHidden()
})

test('a DELETE with no WHERE is asked about: refused it runs nothing, confirmed it runs', async ({
  page,
}) => {
  await page.goto(sqlPage(DB))
  await run(page, 'DELETE FROM items')
  const ask = page.getByRole('alertdialog')
  await expect(ask).toContainText('Do you really want to execute "DELETE FROM items"?')
  await page.keyboard.press('Escape')
  await expect(ask).toHaveCount(0)
  await expect(page.getByTestId('engine-statement')).toHaveCount(0)
  expect(await count(page)).toBe('2')
  await page.getByTestId('engine-run').click()
  await ask.getByRole('button', { name: 'OK' }).click()
  await expect(page.getByTestId('engine-statement')).toHaveCount(1)
  expect(await count(page)).toBe('0')
  // one with a WHERE runs at once
  await run(page, 'DELETE FROM items WHERE id = 1')
  await expect(page.getByTestId('engine-statement')).toHaveCount(1)
  await expect(ask).toHaveCount(0)
})

test('the export page gives a copy of the database file', async ({ page }) => {
  await page.goto(dbPage('export'))
  await page.getByText('Database file', { exact: true }).click()
  await expect(page.getByTestId('export-file-note')).toContainText('.sqlite')
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('export-go').click()])
  expect(download.suggestedFilename()).toMatch(/\.sqlite$/)
  const path = await download.path()
  expect(readFileSync(path).subarray(0, 15).toString('latin1')).toBe('SQLite format 3')
})

test('the Configuration page of a database shows its PRAGMAs', async ({ page }) => {
  await page.goto(dbPage('configuration'))
  const table = page.getByTestId('settings-table')
  await expect(table).toContainText('journal_mode')
  await expect(table).toContainText('user_version')
})
