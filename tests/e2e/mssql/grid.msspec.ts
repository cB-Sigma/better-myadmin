import { type Page, expect, test } from '@playwright/test'
import { gridSettled, saveCellsAtOnce } from '../engine-grid.ts'
import { databaseOf, dropDatabase, login, runSql, watchFailures, withAdmin } from './console-fixtures.ts'

/**
 * The edit grid and the insert form on a SQL Server: a row is changed on the version it was read
 * in (its rowversion), so a change someone else made first is not written over unasked; an
 * IDENTITY column is numbered by the server unless the insert asks to set it.
 */
const DB = databaseOf('grid')
const stock = `/s/1/db/${DB}/schema/dbo/t/stock`
const shots = process.env.BMA_E2E_SHOTS
const grid = (page: Page) => page.getByTestId('engine-grid-table')
const cell = (page: Page, row: number, column: string) =>
  grid(page).locator(`tr[data-row="${row}"] td[data-column="${column}"]`)

/**
 * Types a value into a cell. Enter saves it (`SaveCellsAtOnce` is off, the default); with `staged`
 * the setting is on and the cell waits for Save.
 */
async function edit(page: Page, row: number, column: string, value: string, staged = false) {
  await cell(page, row, column).dblclick()
  await page.getByTestId('engine-cell-editor').locator('textarea, input').first().fill(value)
  await page.keyboard.press('Enter')
  if (staged) await expect(cell(page, row, column)).toHaveAttribute('data-pending', 'true')
  else await gridSettled(page)
}

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser, baseURL }) => {
  await withAdmin(browser, baseURL as string, async (page) => {
    await runSql(page, `CREATE DATABASE [${DB}]`)
    await runSql(
      page,
      `CREATE TABLE dbo.stock (id int IDENTITY(1,1) PRIMARY KEY, name nvarchar(50) NOT NULL, qty int NOT NULL DEFAULT 0, rv rowversion)
INSERT dbo.stock (name, qty) VALUES (N'apple', 3), (N'pear', 5), (N'plum', 7), (N'fig', 9)
CREATE TABLE dbo.plain (id int PRIMARY KEY, name nvarchar(50) NOT NULL)
INSERT dbo.plain VALUES (1, N'one'), (2, N'two')`,
      DB,
    )
  })
})

test.afterAll(async ({ browser, baseURL }) => {
  await withAdmin(browser, baseURL as string, async (page) => {
    await runSql(page, dropDatabase(DB))
  })
})

test('an edit is saved on the version that was read, again and again', async ({ page }) => {
  const bad = watchFailures(page)
  await login(page)
  await page.goto(`${stock}?sort=id`)
  await expect(cell(page, 0, 'name')).toHaveText('apple')
  // the version column is the server's: shown, never typed
  await expect(grid(page).locator('th[data-column="rv"]').getByTestId('engine-grid-readonly')).toBeVisible()
  const before = await cell(page, 0, 'rv').innerText()

  let sent: { changes: { op: string; version?: string }[] } | null = null
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/changes$/.test(new URL(r.url()).pathname)) sent = r.postDataJSON()
  })
  await edit(page, 0, 'qty', '30')
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  await expect(cell(page, 0, 'qty')).toHaveText('30')
  // the change went with the row's version
  expect((sent as { changes: { op: string; version?: string }[] } | null)?.changes[0]?.version).toMatch(
    /^0x[0-9A-F]{16}$/i,
  )
  // the row was read again with its new version: the next edit of it is not a conflict
  await expect(cell(page, 0, 'rv')).not.toHaveText(before)
  await edit(page, 0, 'qty', '31')
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  await expect(cell(page, 0, 'qty')).toHaveText('31')
  await expect(page.getByTestId('engine-row-conflict')).toHaveCount(0)
  expect(bad).toEqual([])
})

test('a row someone else changed is not written over: the row says so, and the rows are read again', async ({
  page,
}) => {
  await login(page)
  // two edits that are saved together: the setting that collects them until Save
  await saveCellsAtOnce(page, true)
  await page.goto(`${stock}?sort=id`)
  await edit(page, 1, 'name', 'my pear', true)
  await edit(page, 2, 'qty', '70', true)
  // someone else changes the same row meanwhile
  await runSql(page, "UPDATE dbo.stock SET name = N'their pear', qty = 50 WHERE id = 2", DB)
  await page.getByTestId('engine-save').click()
  const conflict = page.getByTestId('engine-row-conflict')
  await expect(conflict).toHaveCount(1)
  await expect(conflict).toContainText('This row was changed by someone else since you opened it')
  await expect(conflict).toContainText('your edit was not saved')
  // under the row it is about, and nothing of the set was stored
  await expect(grid(page).locator('tr[data-row="1"] + tr')).toHaveAttribute(
    'data-testid',
    'engine-row-conflict',
  )
  await expect(page.getByTestId('engine-row-error')).toHaveCount(0)
  await expect(page.getByTestId('engine-pending')).toBeVisible()
  if (shots) await page.screenshot({ path: `${shots}/mssql-grid-conflict.png`, fullPage: true })

  await page.getByTestId('engine-conflict-reload').click()
  await expect(conflict).toHaveCount(0)
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  await expect(cell(page, 1, 'name')).toHaveText('their pear')
  await expect(cell(page, 1, 'qty')).toHaveText('50')
  // the other pending edit went with the reload
  await expect(cell(page, 2, 'qty')).toHaveText('7')
  // on the rows as they are now the edit is stored
  await edit(page, 1, 'name', 'our pear', true)
  await page.getByTestId('engine-save').click()
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  await expect(cell(page, 1, 'name')).toHaveText('our pear')
  await saveCellsAtOnce(page, false)
})

test('a cell saved on Enter is not written over a row someone else changed either', async ({ page }) => {
  await login(page)
  await saveCellsAtOnce(page, false)
  await page.goto(`${stock}?sort=id`)
  await expect(cell(page, 0, 'name')).toHaveText('apple')
  await runSql(page, 'UPDATE dbo.stock SET qty = 300 WHERE id = 1', DB)
  await edit(page, 0, 'name', 'my apple')
  const conflict = page.getByTestId('engine-row-conflict')
  await expect(conflict).toHaveCount(1)
  await expect(conflict).toContainText('your edit was not saved')
  // the typed value stays in its cell, not stored
  await expect(cell(page, 0, 'name')).toHaveText('my apple')
  await expect(cell(page, 0, 'name')).toHaveAttribute('data-refused', 'true')
  await expect(page.getByTestId('engine-pending')).toContainText('1 unsaved row')
  // another row is saved meanwhile; the conflict and the typed value stay
  await edit(page, 3, 'qty', '90')
  await expect(cell(page, 3, 'qty')).toHaveText('90')
  await expect(conflict).toHaveCount(1)
  await expect(cell(page, 0, 'name')).toHaveText('my apple')
  await conflict.getByTestId('engine-conflict-reload').click()
  await expect(conflict).toHaveCount(0)
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  await expect(cell(page, 0, 'name')).toHaveText('apple')
  await expect(cell(page, 0, 'qty')).toHaveText('300')
  // what the server refuses otherwise: a text longer than the column takes
  const long = 'x'.repeat(60)
  await edit(page, 0, 'name', long)
  await expect(page.getByTestId('engine-row-error')).toHaveCount(1)
  await expect(cell(page, 0, 'name')).toHaveText(long)
  await expect(cell(page, 0, 'name')).toHaveAttribute('data-refused', 'true')
  // the long value reaches under the note of the save before: a click puts the note away
  for (const note of await page.locator('.ajax_notification').all()) await note.click().catch(() => undefined)
  await edit(page, 0, 'name', 'apple pie')
  await expect(page.getByTestId('engine-row-error')).toHaveCount(0)
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  await page.reload()
  await expect(cell(page, 0, 'name')).toHaveText('apple pie')
  await expect(cell(page, 3, 'qty')).toHaveText('90')
})

test('after a conflict the typed values can be saved anyway', async ({ page }) => {
  await login(page)
  await page.goto(`${stock}?sort=id`)
  await expect(cell(page, 2, 'name')).toHaveText('plum')
  await runSql(page, "UPDATE dbo.stock SET name = N'their plum' WHERE id = 3", DB)
  // Enter sends the cell with the version the row was read in
  await edit(page, 2, 'qty', '77')
  await expect(page.getByTestId('engine-row-conflict')).toHaveCount(1)
  await page.getByTestId('engine-conflict-overwrite').click()
  await expect(page.getByTestId('engine-row-conflict')).toHaveCount(0)
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  // the typed column is stored over theirs; the column they changed and nobody typed is theirs
  await expect(cell(page, 2, 'qty')).toHaveText('77')
  await expect(cell(page, 2, 'name')).toHaveText('their plum')
})

test('a row someone else changed is not deleted unasked', async ({ page }) => {
  await login(page)
  await page.goto(`${stock}?sort=id`)
  await expect(cell(page, 3, 'name')).toHaveText('fig')
  await runSql(page, 'UPDATE dbo.stock SET qty = qty + 1 WHERE id = 4', DB)
  await grid(page).locator('tr[data-row="3"] input[type="checkbox"]').check()
  await page.getByTestId('engine-delete-rows').click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'OK' }).click()
  const conflict = page.getByTestId('engine-row-conflict')
  await expect(conflict).toContainText('so it was not deleted')
  await expect(page.getByTestId('engine-count')).toContainText('4')
  await conflict.getByTestId('engine-conflict-overwrite').click()
  await expect(conflict).toHaveCount(0)
  await expect(grid(page).locator('tbody tr[data-row]')).toHaveCount(3)
})

test('a table without a version column is edited as ever', async ({ page }) => {
  await login(page)
  await page.goto(`/s/1/db/${DB}/schema/dbo/t/plain?sort=id`)
  let sent: { changes: { version?: string }[] } | null = null
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/changes$/.test(new URL(r.url()).pathname)) sent = r.postDataJSON()
  })
  await expect(cell(page, 0, 'name')).toHaveText('one')
  await runSql(page, "UPDATE dbo.plain SET name = N'eins' WHERE id = 1", DB)
  await edit(page, 0, 'name', 'uno')
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  // no version to compare: the last writer wins, as before
  await expect(cell(page, 0, 'name')).toHaveText('uno')
  expect(sent).not.toBeNull()
  expect((sent as { changes: { version?: string }[] } | null)?.changes[0]).not.toHaveProperty('version')
})

test('the insert form: the identity is numbered by the server, or set on request', async ({ page }) => {
  await login(page)
  await page.goto(`${stock}/insert`)
  const form = page.getByTestId('engine-insert')
  const id = form.locator('tr[data-field="id"]')
  await expect(id.getByTestId('engine-insert-numbered')).toHaveText('numbered by the server')
  await expect(id.locator('input[type="text"], textarea')).toHaveCount(0)
  // the version column is never typed
  await expect(form.locator('tr[data-field="rv"]')).toContainText(/computed|numbered|not typed/)

  // left alone: the server numbers the row
  await form.locator('tr[data-field="name"] input, tr[data-field="name"] textarea').first().fill('numbered')
  await form.locator('select').last().selectOption('again')
  await page.getByTestId('engine-insert-go').click()
  await expect(
    form.locator('tr[data-field="name"] input, tr[data-field="name"] textarea').first(),
  ).toHaveValue('')

  // asked for: a value can be typed, and the insert says so to the server
  await id.getByTestId('engine-insert-explicit').check()
  await id.locator('input:not([type="checkbox"]), textarea').first().fill('900')
  await form.locator('tr[data-field="name"] input, tr[data-field="name"] textarea').first().fill('explicit')
  if (shots) await page.screenshot({ path: `${shots}/mssql-insert-identity.png`, fullPage: true })
  await page.getByTestId('engine-insert-preview').click()
  await expect(page.getByTestId('preview-sql')).toContainText('IDENTITY_INSERT')
  await page.locator('#previewSQLCloseButton').click()
  await page.getByTestId('engine-insert-go').click()
  await expect(id.getByTestId('engine-insert-numbered')).toBeVisible()

  // unticked again, the value is not sent: the server numbers after the explicit one
  await id.getByTestId('engine-insert-explicit').check()
  await id.locator('input:not([type="checkbox"]), textarea').first().fill('5000')
  await id.getByTestId('engine-insert-explicit').uncheck()
  await form.locator('tr[data-field="name"] input, tr[data-field="name"] textarea').first().fill('after')
  await form.locator('select').last().selectOption('browse')
  await page.getByTestId('engine-insert-go').click()
  await expect(page).toHaveURL(/t\/stock\/browse/)

  await page.goto(`${stock}?sort=-id`)
  await expect(cell(page, 0, 'id')).toHaveText('901')
  await expect(cell(page, 0, 'name')).toHaveText('after')
  await expect(cell(page, 1, 'id')).toHaveText('900')
  await expect(cell(page, 1, 'name')).toHaveText('explicit')
  await expect(cell(page, 2, 'name')).toHaveText('numbered')
})
