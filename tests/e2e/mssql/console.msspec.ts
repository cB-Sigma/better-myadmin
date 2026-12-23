import { expect, test } from '@playwright/test'
import {
  databaseOf,
  dropDatabase,
  login,
  runSql,
  typeQuery,
  watchFailures,
  withAdmin,
} from './console-fixtures.ts'

/**
 * The query page on a SQL Server: a script cut into batches at GO, every result of a batch in a
 * grid of its own, the messages in the order the server sent them, failures on their lines in the
 * editor, a session that keeps what a batch SET, and the T-SQL editor.
 */
const DB = databaseOf('console')
const sql = `/s/1/db/${DB}/sql`
const shots = process.env.BMA_E2E_SHOTS

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser, baseURL }) => {
  await withAdmin(browser, baseURL as string, async (page) => {
    await runSql(page, `CREATE DATABASE [${DB}]`)
    await runSql(
      page,
      `CREATE TABLE dbo.items (id int IDENTITY(1,1) PRIMARY KEY, name nvarchar(50) NOT NULL, qty int NOT NULL DEFAULT 0)
INSERT dbo.items (name, qty) VALUES (N'apple', 3), (N'pear', 5), (N'plum', 7)
GO
CREATE SCHEMA shop
GO
CREATE TABLE shop.orders (id int PRIMARY KEY, item_id int NOT NULL, placed datetime2(7) NOT NULL)
GO
CREATE PROCEDURE dbo.two_results AS
BEGIN
  SELECT id, name FROM dbo.items WHERE id < 3 ORDER BY id
  PRINT 'between the results'
  SELECT COUNT(*) AS n FROM dbo.items
END
GO
CREATE PROCEDURE dbo.fails AS
BEGIN
  SET NOCOUNT ON
  RAISERROR('raised inside', 16, 1)
END`,
      DB,
    )
  })
})

test.afterAll(async ({ browser, baseURL }) => {
  await withAdmin(browser, baseURL as string, async (page) => {
    await runSql(page, dropDatabase(DB))
  })
})

const SCRIPT = `PRINT 'counting items'
SELECT id, name, qty FROM dbo.items ORDER BY id
SELECT COUNT(*) AS n, SUM(qty) AS total FROM dbo.items
UPDATE dbo.items SET qty = qty + 0
GO
PRINT 'second batch'
SELECT 1/0 AS boom
SELECT * FROM dbo.no_such_table
PRINT 'not reached'
GO 2
SELECT name FROM sys.schemas WHERE name = 'shop'`

test('a script of batches: GO and GO n, every result in its grid, the messages in order', async ({
  page,
}) => {
  const bad = watchFailures(page)
  await login(page)
  await page.goto(sql)
  await typeQuery(page, SCRIPT)
  await page.getByTestId('engine-run').click()
  const units = page.getByTestId('engine-statement')
  // the first batch, the second one twice, the third
  await expect(units).toHaveCount(4)

  // batch 1: two results, each in its own grid, under its number
  const first = units.nth(0)
  await expect(first.getByTestId('engine-result-panes').getByRole('tab')).toHaveText([
    'Results (2)',
    'Messages (4)',
  ])
  await expect(first.getByTestId('engine-result-heading')).toHaveText([
    'Result 1 of 23 rows',
    'Result 2 of 2',
  ])
  const grids = first.getByTestId('engine-result-grid-table')
  await expect(grids).toHaveCount(2)
  await expect(grids.nth(0).locator('tbody tr')).toHaveCount(3)
  await expect(grids.nth(0).locator('tr[data-row="1"]')).toContainText('pear')
  await expect(grids.nth(1).locator('th[data-column]')).toHaveText([/^n/, /^total/])
  await expect(grids.nth(1).locator('tr[data-row="0"] td[data-column="total"]')).toHaveText('15')
  // a batch is not edited where it is shown
  await grids.nth(0).locator('tr[data-row="1"] td[data-column]').first().dblclick()
  await expect(page.getByTestId('engine-cell-editor')).toHaveCount(0)
  await expect(first.getByTestId('engine-save')).toHaveCount(0)
  if (shots) await page.screenshot({ path: `${shots}/mssql-console-results.png`, fullPage: true })

  // its messages, in the order the server sent them
  await first.getByRole('tab', { name: /Messages/ }).click()
  await expect(first.getByTestId('engine-message')).toHaveText([
    'counting items',
    'Result 1: 3 rows',
    'Result 2: 1 row',
    '3 rows affected.',
  ])
  // a result named in the messages is shown from there
  await first.getByTestId('engine-message').nth(2).getByRole('button').click()
  await expect(first.getByTestId('engine-result-grid-table')).toHaveCount(2)

  // batch 2 ran twice (GO 2) and failed twice; the batch after it still ran
  for (const n of [1, 2]) {
    const unit = units.nth(n)
    await expect(unit).toHaveAttribute('data-error', 'true')
    await expect(unit.getByTestId('engine-statement-run')).toContainText(`run ${n} of 2`)
    // a failed batch opens on its messages
    const messages = unit.getByTestId('engine-message')
    await expect(messages).toHaveCount(4)
    await expect(messages.nth(0)).toHaveText('second batch')
    await expect(messages.nth(1)).toHaveText('Result 1: 0 rows')
    await expect(messages.nth(2)).toHaveAttribute('data-kind', 'error')
    await expect(messages.nth(2)).toContainText('Msg 8134, Level 16, State 1, Line 2')
    await expect(messages.nth(2)).toContainText('line 7 of the script')
    await expect(messages.nth(2)).toContainText('Divide by zero error encountered.')
    await expect(messages.nth(3)).toContainText('Msg 208, Level 16, State 1, Line 3')
    await expect(messages.nth(3)).toContainText("Invalid object name 'dbo.no_such_table'.")
    await expect(messages.nth(3)).toHaveAttribute('data-line', '8')
  }
  await expect(units.nth(3).getByTestId('engine-result-grid-table').locator('tr[data-row="0"]')).toHaveText(
    /shop/,
  )
  await expect(page.getByTestId('engine-skipped')).toHaveCount(0)

  // both failures are marked on their lines of the script, once each
  const marks = page.locator('.cm-content .cm-lintRange-error')
  await expect(marks).toHaveText(['SELECT 1/0 AS boom', 'SELECT * FROM dbo.no_such_table'])
  // a failure in the messages goes to its line in the editor
  await units.nth(1).getByTestId('engine-message-goto').nth(1).click()
  await expect(page.locator('.cm-content')).toBeFocused()
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('SELECT * FROM dbo.no_such_table')
  if (shots) {
    await page.setViewportSize({ width: 1400, height: 1500 })
    await page.screenshot({ path: `${shots}/mssql-console-messages.png` })
  }

  expect(bad).toEqual([])
})

test('a script stops at the first failed batch when asked to', async ({ page }) => {
  await login(page)
  await page.goto(sql)
  await typeQuery(page, 'SELECT 1 AS a\nGO\nSELECT * FROM dbo.nope\nGO\nSELECT 2 AS b')
  // the completion list that typing may have opened lies over the box
  await page.waitForTimeout(300)
  await page.keyboard.press('Escape')
  await expect(page.locator('.cm-tooltip-autocomplete')).toHaveCount(0)
  // batches go on after a failure unless the box is unticked, as in the server's own tools
  await expect(page.getByTestId('engine-continue')).toBeChecked()
  await page.getByTestId('engine-continue').uncheck()
  await page.getByTestId('engine-run').click()
  await expect(page.getByTestId('engine-statement')).toHaveCount(2)
  await expect(page.getByTestId('engine-skipped')).toContainText('1 statement')
  await expect(page.locator('.cm-content .cm-lintRange-error')).toHaveText('SELECT * FROM dbo.nope')
})

test('a query alone is paged, and its failure is on its line although a row limit was added', async ({
  page,
}) => {
  await login(page)
  await page.goto(sql)
  await typeQuery(page, 'SELECT id,\n  nope,\n  name\nFROM dbo.items')
  await page.getByTestId('engine-run').click()
  const unit = page.getByTestId('engine-statement')
  await expect(unit.getByTestId('engine-message')).toContainText('Msg 207, Level 16, State 1, Line 2')
  await expect(unit.getByTestId('engine-message')).toContainText("Invalid column name 'nope'.")
  await expect(page.locator('.cm-content .cm-lintRange-error')).toHaveText('nope,')

  await typeQuery(page, 'SELECT id, name FROM dbo.items')
  await page.getByTestId('engine-run').click()
  await expect(unit.getByTestId('engine-result-count')).toContainText('3 rows')
  // one result: no numbering, and it can be sorted and paged like any query's
  await expect(unit.getByTestId('engine-result-heading')).toHaveCount(0)
  await expect(unit.getByTestId('engine-result-limit')).toBeVisible()
  await unit.locator('th[data-column="name"] button').click()
  await unit.locator('th[data-column="name"] button').click()
  await expect(unit.locator('tr[data-row="0"] td[data-column="name"]')).toHaveText('plum')
})

test('what a batch says without a result: PRINT alone, nothing at all, a low RAISERROR', async ({ page }) => {
  await login(page)
  await page.goto(sql)
  await typeQuery(
    page,
    "PRINT 'one'\nPRINT ''\nPRINT 'three'\nGO\nDECLARE @x int\nGO\nRAISERROR('mild %d', 5, 2, 42)\nRAISERROR('plain', 10, 1)\nSET NOCOUNT ON\nUPDATE dbo.items SET qty = qty",
  )
  await page.getByTestId('engine-run').click()
  const units = page.getByTestId('engine-statement')
  await expect(units).toHaveCount(3)
  // no result: the messages alone, without a choice of views
  await expect(units.nth(0).getByTestId('engine-result-panes')).toHaveCount(0)
  await expect(units.nth(0).getByTestId('engine-message')).toHaveCount(3)
  await expect(units.nth(0).getByTestId('engine-message').nth(0)).toHaveText('one')
  await expect(units.nth(0).getByTestId('engine-message').nth(2)).toHaveText('three')
  await expect(units.nth(1).getByTestId('engine-message')).toHaveText('Commands completed successfully.')
  // a severity below 10 has a heading, 10 is as PRINT; NOCOUNT silences the count
  await expect(units.nth(2).getByTestId('engine-message')).toHaveText([
    'Msg 50000, Level 5, State 2, Line 1mild 42',
    'plain',
  ])
  await expect(units.nth(2)).not.toHaveAttribute('data-error', 'true')
})

test('a procedure: its results and what it printed between them, a failure inside it', async ({ page }) => {
  await login(page)
  await page.goto(sql)
  await typeQuery(page, 'EXEC dbo.two_results\nGO\n\nEXEC dbo.fails')
  await page.getByTestId('engine-run').click()
  const units = page.getByTestId('engine-statement')
  await expect(units).toHaveCount(2)
  await expect(units.nth(0).getByTestId('engine-result-grid-table')).toHaveCount(2)
  await units
    .nth(0)
    .getByRole('tab', { name: /Messages/ })
    .click()
  await expect(units.nth(0).getByTestId('engine-message')).toHaveText([
    'Result 1: 2 rows',
    'between the results',
    'Result 2: 1 row',
  ])
  // the line is of the procedure's body, not of the script: said, and nowhere to go
  const failure = units.nth(1).getByTestId('engine-message')
  await expect(failure).toContainText('Msg 50000, Level 16, State 1, Procedure dbo.fails, Line 4')
  await expect(failure).toContainText('raised inside')
  await expect(units.nth(1).getByTestId('engine-message-goto')).toHaveCount(0)
  // the batch that called it is the place
  await expect(page.locator('.cm-content .cm-lintRange-error')).toHaveText('EXEC dbo.fails')
})

test('the session keeps what a batch set: a temporary table, SET options, an open transaction', async ({
  page,
}) => {
  await login(page)
  await page.goto(sql)
  await typeQuery(
    page,
    'SET NOCOUNT ON\nSET LANGUAGE Deutsch\nCREATE TABLE #kept (a int)\nINSERT #kept VALUES (41), (42)',
  )
  await page.getByTestId('engine-run').click()
  const unit = page.getByTestId('engine-statement')
  await expect(unit).toHaveCount(1)
  // the next run is the same session: the table is there, the language is still the one set, and
  // NOCOUNT still silences the count
  await typeQuery(page, 'UPDATE #kept SET a = a + 1\nSELECT a, @@LANGUAGE AS lang FROM #kept ORDER BY a')
  await page.getByTestId('engine-run').click()
  // an UPDATE with no WHERE is asked about first
  await page.getByRole('alertdialog').getByRole('button', { name: 'OK' }).click()
  await expect(unit.locator('tr[data-row="1"] td[data-column="a"]')).toHaveText('43')
  await expect(unit.locator('tr[data-row="0"] td[data-column="lang"]')).toHaveText('Deutsch')
  await unit.getByRole('tab', { name: /Messages/ }).click()
  await expect(unit.getByTestId('engine-message')).toHaveText(['Result 1: 2 rows'])

  await typeQuery(
    page,
    "SET LANGUAGE us_english\nSET NOCOUNT OFF\nBEGIN TRANSACTION\nUPDATE dbo.items SET name = N'changed' WHERE id = 1",
  )
  await page.getByTestId('engine-run').click()
  const tx = page.getByTestId('engine-transaction')
  await expect(tx).toHaveAttribute('data-state', 'open')
  await expect(unit.getByTestId('engine-message').last()).toHaveText('1 row affected.')
  await typeQuery(page, 'SELECT name FROM dbo.items WHERE id = 1')
  await page.getByTestId('engine-run').click()
  await expect(unit.locator('tr[data-row="0"] td[data-column="name"]')).toHaveText('changed')
  await page.getByTestId('engine-rollback').click()
  await expect(tx).toHaveAttribute('data-state', 'idle')
  await page.getByTestId('engine-run').click()
  await expect(unit.locator('tr[data-row="0"] td[data-column="name"]')).toHaveText('apple')
})

test("values are the server's own text: exact numerics, dates with seven digits, big integers", async ({
  page,
}) => {
  await login(page)
  await page.goto(sql)
  await typeQuery(
    page,
    "SELECT CAST('1234567890123456789012345678.0123456789' AS decimal(38,10)) AS d,\n  CAST('2026-01-02 03:04:05.1234567' AS datetime2(7)) AS t,\n  CAST(9007199254740993 AS bigint) AS b,\n  CAST(922337203685477.5807 AS money) AS m,\n  CAST(0x00FF AS varbinary(2)) AS x, CAST(NULL AS int) AS nothing",
  )
  await page.getByTestId('engine-run').click()
  const row = page.getByTestId('engine-result-grid-table').locator('tr[data-row="0"]')
  await expect(row.locator('td[data-column="d"]')).toHaveText('1234567890123456789012345678.0123456789')
  await expect(row.locator('td[data-column="t"]')).toHaveText('2026-01-02 03:04:05.1234567')
  await expect(row.locator('td[data-column="b"]')).toHaveText('9007199254740993')
  await expect(row.locator('td[data-column="m"]')).toHaveText('922337203685477.5807')
  await expect(row.locator('td[data-column="nothing"]')).toHaveText('NULL')
})

test('the editor: T-SQL words and types, GO lines marked, objects completed with their schema', async ({
  page,
}) => {
  await login(page)
  await page.goto(sql)
  await typeQuery(
    page,
    "DECLARE @n nvarchar(20) = N'GO'\nSELECT TOP (1) name FROM dbo.items\n/*\nGO\n*/\ngo 2 -- twice\nPRINT @n\nGO",
  )
  const content = page.locator('.cm-content')
  // the two separators, not the GO inside the string or the comment
  await expect(content.locator('.cm-batch-separator')).toHaveText(['go 2 -- twice', 'GO'])
  const colour = (text: string) =>
    content
      .locator('.cm-line span', { hasText: new RegExp(`^${text}$`) })
      .first()
      .evaluate((el) => getComputedStyle(el).color)
  const keyword = await colour('SELECT')
  expect(await colour('DECLARE')).toBe(keyword)
  expect(await colour('TOP')).toBe(keyword)
  expect(await colour('PRINT')).toBe(keyword)
  const type = await colour('nvarchar')
  expect(type).not.toBe(keyword)
  expect(await colour('@n')).not.toBe(keyword)

  // after a schema and a dot: the objects of that schema
  await typeQuery(page, 'SELECT * FROM shop.')
  await page.keyboard.press('Control+Space')
  const options = page.locator('.cm-tooltip-autocomplete li')
  await expect(options).toHaveText(['orders'])
  await page.keyboard.press('Enter')
  // the columns of a table after its name
  await typeQuery(page, 'SELECT items.')
  await page.keyboard.press('Control+Space')
  await expect(options).toHaveText(['id', 'name', 'qty'])
  await page.keyboard.press('Escape')
  // keywords and names as they are typed
  await typeQuery(page, 'SELECT * FROM dbo.it')
  await page.keyboard.press('Control+Space')
  await expect(options.first()).toHaveText('items')
  await page.keyboard.press('Escape')
  await typeQuery(page, 'UPDA')
  await page.keyboard.press('Control+Space')
  await expect(options.first()).toHaveText('UPDATE')
})
