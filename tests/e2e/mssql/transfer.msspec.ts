import { readFileSync } from 'node:fs'
import { type Page, expect, test } from '@playwright/test'
import { DROP, E2E_PORT, FIXTURE, login, runSql } from './fixtures.ts'

/**
 * Export and import against a real SQL Server: a script of a schema read in the page, a database
 * saved to a file and read into another one, a script with GO lines and a batch that fails, and
 * rows as CSV out of and into a table.
 */
const SRC = `bmas_e2e_exp_${E2E_PORT}_${process.pid}`
const DST = `bmas_e2e_imp_${E2E_PORT}_${process.pid}`
const src = `/s/1/db/${SRC}`

test.describe.configure({ mode: 'serial' })

/** The rows of one query, as text cells (NULL as 'NULL'). */
async function rows(page: Page, text: string, database: string): Promise<string[][]> {
  const token = (await page.context().cookies()).find((c) => c.name === 'bma_token')?.value ?? ''
  const res = await page.request.post(`/api/servers/1/databases/${encodeURIComponent(database)}/execute`, {
    headers: { 'X-BMA-Token': token },
    data: { query: { language: 'sql:mssql', text } },
  })
  const body = (await res.json()) as {
    statements: { error: { message: string } | null; rows: unknown[][] }[]
  }
  const last = body.statements.at(-1)
  if (last === undefined || last.error !== null) throw new Error(`${last?.error?.message}: ${text}`)
  return last.rows.map((row) => row.map((c) => (c === null ? 'NULL' : String(c))))
}
const scalar = async (page: Page, text: string, database: string) =>
  (await rows(page, text, database))[0]?.[0] ?? ''

test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage({ baseURL: `http://127.0.0.1:${E2E_PORT}` })
  await login(page)
  await runSql(page, [DROP(SRC), DROP(DST), `CREATE DATABASE [${SRC}]`, `CREATE DATABASE [${DST}]`])
  await runSql(page, FIXTURE, SRC)
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await browser.newPage({ baseURL: `http://127.0.0.1:${E2E_PORT}` })
  await login(page)
  await runSql(page, [DROP(SRC), DROP(DST)])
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
  await expect(text).toContainText('CREATE TABLE [shop].[customers]')
  await expect(text).toContainText('CREATE VIEW shop.big_orders')
  await expect(text).toContainText('SET IDENTITY_INSERT [shop].[orders] ON;')
})

test('a database saved to a file is read into another database: the same tables and rows', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${src}/export`)
  await page.getByTestId('export-filename').fill('@DATABASE@-backup')
  const waiting = page.waitForEvent('download')
  await page.getByTestId('export-go').click()
  const download = await waiting
  expect(download.suggestedFilename()).toBe(`${SRC}-backup.sql`)
  await expect(page.getByTestId('export-done')).toContainText(`${SRC}-backup.sql`)
  const path = await download.path()
  const script = readFileSync(path, 'utf8')
  expect(script).toContain('CREATE TYPE [shop].[posint]')
  expect(script).toMatch(/\nGO\n/)

  await page.goto(`/s/1/db/${DST}`)
  await page.locator('#topmenu [data-tab="import"]').click()
  await page.getByTestId('import-file').setInputFiles(path)
  await page.getByTestId('import-go').click()
  await expect(page.getByTestId('import-done')).toHaveAttribute('data-ok', 'true', { timeout: 60_000 })
  await expect(page.getByTestId('import-issues')).toHaveCount(0)
  const counts =
    "SELECT CONCAT((SELECT COUNT(*) FROM shop.customers), ',', (SELECT COUNT(*) FROM shop.orders), ',', (SELECT COUNT(*) FROM shop.big_orders), ',', shop.add2(2, 3))"
  expect(await scalar(page, counts, DST)).toBe(await scalar(page, counts, SRC))
  expect(await scalar(page, counts, DST)).toMatch(/^60,130,\d+,5$/)
  const sample =
    "SELECT TOP 5 c.name, c.email, CONVERT(nvarchar(10), c.joined, 23), o.total, o.doubled, CONVERT(nvarchar(64), HASHBYTES('SHA2_256', o.note), 2) FROM shop.orders o JOIN shop.customers c ON c.id = o.customer_id ORDER BY o.id"
  expect(await rows(page, sample, DST)).toEqual(await rows(page, sample, SRC))
})

test('a script with GO lines and a batch that fails: reported with its line, the rest runs when asked to', async ({
  page,
}) => {
  await login(page)
  await page.goto(`/s/1/db/${DST}/import`)
  await page.getByTestId('import-source').locator('[data-pill="text"]').click()
  const script =
    'CREATE TABLE shop.kept (id int)\nGO\nINSERT INTO shop.nothing_here VALUES (1)\nGO\nINSERT INTO shop.kept VALUES (1)\nGO 2\n'
  await page.getByTestId('import-text').fill(script)
  await page.getByTestId('import-continue').check()
  await page.getByTestId('import-go').click()
  await expect(page.getByTestId('import-done')).toBeVisible()
  await expect(page.getByTestId('import-issues').locator('tr[data-issue-line="3"]')).toContainText(
    'shop.nothing_here',
  )
  expect(await scalar(page, 'SELECT COUNT(*) FROM shop.kept', DST)).toBe('2')

  // stopping at the first error leaves what came after it undone
  await page.getByTestId('import-text').fill(script.replaceAll('kept', 'kept2'))
  await page.getByTestId('import-stop').check()
  await page.getByTestId('import-go').click()
  await expect(page.getByTestId('import-issues').locator('tr[data-issue-line="3"]')).toContainText(
    'shop.nothing_here',
  )
  await expect(page.getByTestId('import-done').or(page.getByTestId('import-failed'))).toBeVisible()
  expect(await scalar(page, 'SELECT COUNT(*) FROM shop.kept2', DST)).toBe('0')
})

test('rows as CSV: out of a table, and into a table with its columns matched', async ({ page }) => {
  await login(page)
  await page.goto(`${src}/schema/shop/t/events`)
  await page.locator('#topmenu [data-tab="export"]').click()
  await page.getByTestId('export-modes').locator('[data-pill="bulk"]').click()
  await page.getByTestId('export-fields').locator('[data-field="n"]').uncheck()
  await page.getByTestId('export-as-text').check()
  await page.getByTestId('export-go').click()
  await expect(page.getByTestId('export-text')).toContainText('at,what')
  await expect(page.getByTestId('export-text')).toContainText('2026-01-02 11:00:00.0000000,stop')

  await page.locator('#topmenu [data-tab="import"]').click()
  await page.getByTestId('import-source').locator('[data-pill="text"]').click()
  await page.getByTestId('import-text').fill('what,n,at\n"resumed, late",9,2026-02-01 10:00:00\nended,10,\n')
  const preview = page.getByTestId('import-preview-table')
  await expect(preview.locator('[data-map="0"]')).toHaveValue('what')
  await expect(preview.locator('[data-map="2"]')).toHaveValue('at')
  await page.getByTestId('import-go').click()
  await expect(page.getByTestId('import-done')).toHaveAttribute('data-records', '2')
  expect(
    await rows(
      page,
      'SELECT what, n, CONVERT(nvarchar(30), at, 120) FROM shop.events WHERE n >= 9 ORDER BY n',
      SRC,
    ),
  ).toEqual([
    ['resumed, late', '9', '2026-02-01 10:00:00'],
    ['ended', '10', 'NULL'],
  ])
})
