import { type Page, expect, test } from '@playwright/test'
import { gridSettled, saveCellsAtOnce } from '../engine-grid.ts'
import { DB, E2E_PORT, FIXTURE, PG, login, runSql } from './fixtures.ts'

/**
 * The PostgreSQL pages against a real server: login, the tree, structure, definition, browsing
 * with order, filter and paging, editing through change sets (with and without a key), the insert
 * form, the query page, and a role that is no superuser.
 */
const shop = `/s/1/db/${DB}/schema/shop`
const grid = (page: Page) => page.getByTestId('engine-grid-table')
const cell = (page: Page, row: number, column: string) =>
  grid(page).locator(`tr[data-row="${row}"] td[data-column="${column}"]`)

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage({ baseURL: `http://127.0.0.1:${E2E_PORT}` })
  await login(page)
  await runSql(page, `CREATE DATABASE ${DB}`)
  await runSql(page, FIXTURE(PG.plainUser), DB)
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await browser.newPage({ baseURL: `http://127.0.0.1:${E2E_PORT}` })
  await login(page)
  await runSql(page, `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
  await page.close()
})

/** Requests the server refused, by status: a page of the neutral shell asks for nothing it lacks. */
function watchFailures(page: Page): string[] {
  const bad: string[] = []
  page.on('response', (r) => {
    if (r.status() >= 400) bad.push(`${r.status()} ${r.url()}`)
  })
  page.on('pageerror', (e) => bad.push(String(e)))
  return bad
}

test('a wrong password shows the server error with its SQLSTATE; login and logout work', async ({ page }) => {
  await page.goto('/')
  await page.fill('#input_username', PG.user)
  await page.fill('#input_password', 'certainly-wrong')
  await page.click('#input_go')
  await expect(page.getByText(/28P01/)).toBeVisible()

  await login(page)
  await expect(page.getByTestId('engine-home')).toContainText('PostgreSQL')
  await expect(page.getByTestId('engine-home')).toContainText(PG.user)
  await page.locator('#pma_navigation .logout').click()
  await expect(page.locator('#input_username')).toBeVisible()
})

test('the shell of a PostgreSQL server asks for nothing MySQL-only and shows no dead tabs', async ({
  page,
}) => {
  const bad = watchFailures(page)
  await login(page)
  // Databases and SQL, then the administration tabs of a superuser's connection, Export the last
  await expect(page.locator('#topmenu [data-tab]')).toHaveCount(8)
  await page.locator('#topmenu [data-tab]').first().click()
  await expect(page.getByTestId('engine-object-list')).toContainText(DB)
  await page.goto(shop)
  await expect(page.getByTestId('engine-object-list')).toContainText('customers')
  await expect(page.getByTestId('engine-object-list')).toContainText('big_orders')
  await page.goto(`${shop}/t/orders`)
  await expect(grid(page)).toBeVisible()
  for (const tab of ['structure', 'sql', 'insert', 'definition', 'browse']) {
    await page.locator(`#topmenu [data-tab="${tab}"]`).click()
    await expect(page.getByTestId('engine-not-available')).toHaveCount(0)
  }
  // an address of a MySQL-only page says so instead of breaking
  await page.goto(`${shop}/t/orders/chart`)
  await expect(page.getByTestId('engine-not-available')).toBeVisible()
  expect(bad).toEqual([])
})

test('the tree: databases, schemas, grouped kinds, the current object, and search', async ({ page }) => {
  await login(page)
  const tree = page.locator('#bma_engine_tree')
  const db = tree.locator(`[data-kind="database"][data-name="${DB}"]`)
  await db.locator('button').first().click()
  const schema = tree.locator('[data-kind="schema"][data-name="shop"]')
  await schema.locator('button').first().click()
  await expect(tree.locator('[data-group="table"]')).toContainText('3')
  await expect(tree.locator('[data-group="view"]')).toBeVisible()
  await tree.locator('[data-group="table"] button').first().click()
  await tree.locator('[data-kind="table"][data-name="orders"] a').click()
  await expect(page).toHaveURL(/\/schema\/shop\/t\/orders/)
  await expect(grid(page)).toBeVisible()

  // a page load on an object opens the tree down to it
  await page.goto(`${shop}/t/big_orders`)
  const current = page.locator('#bma_engine_tree [data-kind="view"][data-name="big_orders"]')
  await expect(current).toBeVisible()
  await expect(current).toHaveAttribute('aria-selected', 'true')

  await page.fill('#bma_engine_tree_filter', 'custom')
  const results = page.locator('#bma_engine_tree_results')
  await expect(results.locator('[data-name="customers"]')).toBeVisible()
  await results.locator('[data-name="customers"] a').click()
  await expect(page).toHaveURL(/t\/customers/)
})

test('structure: columns, indexes, references, checks; a view has its own', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/t/customers/structure`)
  const s = page.getByTestId('engine-structure')
  await expect(s).toContainText('People who buy things')
  await expect(s).toContainText('character varying(120)')
  await expect(s).toContainText('customers_pkey')
  await expect(s).toContainText('orders_customer_id_fkey')
  await expect(s).toContainText('customers_name_check')
  await expect(page.getByTestId('engine-native')).toContainText('Owner')
  await page.goto(`${shop}/t/big_orders/structure`)
  await expect(page.getByTestId('engine-structure')).toHaveAttribute('data-kind', 'view')
})

test('definition: the statements, with options, for a table and a schema', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/t/orders/definition`)
  const d = page.getByTestId('engine-definition')
  await expect(d.locator('pre')).toContainText('CREATE TABLE')
  await expect(d.locator('pre')).toContainText('orders_customer')
  await expect(d.locator('pre')).not.toContainText('DROP TABLE')
  await d.locator('[data-option="drop"]').check()
  await expect(d.locator('pre')).toContainText('DROP TABLE')
  const download = page.waitForEvent('download')
  await page.getByTestId('engine-definition-download').click()
  expect((await download).suggestedFilename()).toMatch(/orders\.sql$/)
  await page.goto(`${shop}/definition`)
  await expect(page.getByTestId('engine-definition').locator('pre')).toContainText('CREATE SCHEMA')
})

test('browse: count, order, paging and a filter, all in the address', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/t/orders`)
  await expect(page.getByTestId('engine-count')).toContainText('130')
  await expect(page.getByTestId('engine-browse-range')).toContainText('0 - 24')
  await grid(page).locator('th[data-column="total"] button').click()
  await expect(cell(page, 0, 'total')).toHaveText('7.35')
  await grid(page).locator('th[data-column="total"] button').click()
  await expect(page).toHaveURL(/sort=-total/)
  await expect(cell(page, 0, 'total')).toHaveText('955.50')
  await page.getByTestId('engine-next').click()
  await expect(page).toHaveURL(/pos=25/)
  await expect(page.getByTestId('engine-browse-range')).toContainText('25 - 49')
  await page.getByTestId('engine-limit').selectOption('100')
  await expect(grid(page).locator('tr[data-row]')).toHaveCount(100)

  await page.getByTestId('engine-filter-toggle').click()
  const row = page.locator('[data-filter-row="0"]')
  await row.getByLabel('Column').selectOption('total')
  await row.getByLabel('Operator').selectOption('between')
  await row.getByLabel('Value').nth(0).fill('100')
  await row.getByLabel('Value').nth(1).fill('111')
  await page.getByTestId('engine-filter-go').click()
  await expect(page).toHaveURL(/filter=/)
  await expect(page.getByTestId('engine-count')).toContainText('2 rows')
  await expect(grid(page).locator('tr[data-row]')).toHaveCount(2)
  // the address alone shows the same rows
  await page.reload()
  await expect(grid(page).locator('tr[data-row]')).toHaveCount(2)
  await page.getByTestId('engine-filter-reset').click()
  await expect(page.getByTestId('engine-count')).toContainText('130')
})

test('browse: long, JSON and binary values open whole in the viewer', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/t/orders?sort=id`)
  await expect(cell(page, 0, 'note')).toContainText('…')
  await cell(page, 0, 'note').hover()
  await cell(page, 0, 'note').getByRole('button').click()
  const viewer = page.getByTestId('engine-viewer')
  await expect(viewer).toContainText('long note 1 '.repeat(40).trim())
  await page.keyboard.press('Escape')
  await cell(page, 0, 'meta').hover()
  await cell(page, 0, 'meta').getByRole('button').click()
  await expect(viewer.locator('pre')).toContainText('"nested": {')
  await page.keyboard.press('Escape')
  await cell(page, 0, 'blob').hover()
  await cell(page, 0, 'blob').getByRole('button').click()
  await expect(page.getByTestId('engine-viewer-size')).toContainText('16')
  await expect(viewer.locator('pre')).toContainText('00000000  c4 ca 42 38')
})

test('browse, edits collected until Save (SaveCellsAtOnce on): a preview, a refusal on its row, insert and delete rows', async ({
  page,
}) => {
  await login(page)
  await saveCellsAtOnce(page, true)
  await page.goto(`${shop}/t/customers?sort=id`)
  await cell(page, 0, 'name').dblclick()
  const editor = page.getByTestId('engine-cell-editor')
  await editor.locator('textarea, input[aria-label="name"]').first().fill('Renamed One')
  await page.keyboard.press('Enter')
  await expect(cell(page, 0, 'name')).toHaveAttribute('data-pending', 'true')
  await cell(page, 0, 'mood').dblclick()
  await editor.locator('select').selectOption('happy')
  await page.keyboard.press('Enter')
  await page.getByTestId('engine-preview').click()
  await expect(page.getByTestId('preview-sql')).toContainText('UPDATE')
  await page.locator('#previewSQLCloseButton').click()
  await page.getByTestId('engine-save').click()
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  await page.reload()
  await expect(cell(page, 0, 'name')).toHaveText('Renamed One')
  await expect(cell(page, 0, 'mood')).toHaveText('happy')

  // a nullable column takes NULL
  await cell(page, 1, 'email').dblclick()
  await page.getByTestId('engine-cell-null').check()
  await page.keyboard.press('Enter')
  await page.getByTestId('engine-save').click()
  // stored and read again: a pending NULL reads the same, so the pending mark is what says so
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  await expect(cell(page, 1, 'email')).toHaveText('NULL')

  // what the server refuses stays on the row, with the server's code
  await cell(page, 2, 'name').dblclick()
  await editor.locator('textarea, input[aria-label="name"]').first().fill('')
  await page.keyboard.press('Enter')
  await page.getByTestId('engine-save').click()
  await expect(page.getByTestId('engine-row-error')).toContainText('customers_name_check')
  await expect(page.getByTestId('engine-row-error')).toContainText('23514')
  await page.getByRole('button', { name: 'Discard' }).click()
  await expect(page.getByTestId('engine-row-error')).toHaveCount(0)

  // a new row typed into the grid
  await page.getByTestId('engine-add-row').click()
  const fresh = grid(page).locator('tr[data-new-row="0"]')
  await fresh.locator('td[data-column="name"]').dblclick()
  await editor.locator('textarea, input[aria-label="name"]').first().fill('Inline New')
  await page.keyboard.press('Enter')
  await page.getByTestId('engine-save').click()
  await expect(page.getByTestId('engine-count')).toContainText('61')

  // and deleted again
  await page.goto(`${shop}/t/customers?sort=-id`)
  await expect(cell(page, 0, 'name')).toHaveText('Inline New')
  await grid(page).locator('tr[data-row="0"] input[type="checkbox"]').check()
  await page.getByTestId('engine-delete-rows').click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'OK' }).click()
  await expect(page.getByTestId('engine-count')).toContainText('60')
  await saveCellsAtOnce(page, false)
})

test('browse: by default a cell is saved on Enter, as on a MySQL server', async ({ page }) => {
  await login(page)
  await saveCellsAtOnce(page, false)
  const sent: { changes: { op: string }[] }[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/changes$/.test(new URL(r.url()).pathname)) sent.push(r.postDataJSON())
  })
  await page.goto(`${shop}/t/customers?sort=id`)
  const editor = page.getByTestId('engine-cell-editor')
  const name = editor.locator('textarea, input[aria-label="name"]').first()
  await cell(page, 3, 'name').dblclick()
  await name.fill('Saved On Enter')
  await page.keyboard.press('Enter')
  // a cell of another row while the first is on its way: one save after the other
  await cell(page, 4, 'mood').dblclick()
  await editor.locator('select').selectOption('happy')
  await page.keyboard.press('Enter')
  await gridSettled(page)
  // nothing waits: no counter, no Save, no cell marked
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  await expect(grid(page).locator('td[data-pending]')).toHaveCount(0)
  await expect(cell(page, 3, 'name')).toHaveText('Saved On Enter')
  expect(sent.map((s) => s.changes.map((c) => c.op))).toEqual([['update'], ['update']])
  await page.reload()
  await expect(cell(page, 3, 'name')).toHaveText('Saved On Enter')
  await expect(cell(page, 4, 'mood')).toHaveText('happy')

  // what the server refuses stays in its cell, with the server's code under the row
  await cell(page, 5, 'name').dblclick()
  await name.fill('')
  await page.keyboard.press('Enter')
  const error = page.getByTestId('engine-row-error')
  await expect(error).toContainText('customers_name_check')
  await expect(error).toContainText('23514')
  await expect(grid(page).locator('tr[data-row="5"] + tr')).toHaveAttribute('data-testid', 'engine-row-error')
  await expect(cell(page, 5, 'name')).toHaveAttribute('data-refused', 'true')
  await expect(page.getByTestId('engine-pending')).toContainText('1 unsaved row')
  // another row is saved meanwhile: the refused edit and its error stay
  await cell(page, 3, 'name').dblclick()
  await name.fill('Saved Again')
  await page.keyboard.press('Enter')
  await gridSettled(page)
  await expect(cell(page, 3, 'name')).toHaveText('Saved Again')
  await expect(error).toHaveCount(1)
  await expect(cell(page, 5, 'name')).toHaveAttribute('data-refused', 'true')
  // a value the server takes saves the row and the error goes
  await cell(page, 5, 'name').dblclick()
  await name.fill('Fixed Name')
  await page.keyboard.press('Enter')
  await gridSettled(page)
  await expect(error).toHaveCount(0)
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  await page.reload()
  await expect(cell(page, 5, 'name')).toHaveText('Fixed Name')

  // a new row waits for Save, and a saved cell meanwhile leaves it there
  await page.getByTestId('engine-add-row').click()
  const fresh = grid(page).locator('tr[data-new-row="0"]')
  await fresh.locator('td[data-column="name"]').dblclick()
  await name.fill('Waiting Row')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('engine-pending')).toContainText('1 unsaved row')
  await cell(page, 3, 'name').dblclick()
  await name.fill('Customer 4')
  await page.keyboard.press('Enter')
  await gridSettled(page)
  await expect(fresh.locator('td[data-column="name"]')).toHaveText('Waiting Row')
  await expect(page.getByTestId('engine-count')).toContainText('60')
  await page.getByRole('button', { name: 'Discard' }).click()
  await expect(fresh).toHaveCount(0)
})

test("the setting is the user's: Settings, Main panel, Browse mode", async ({ page }) => {
  await login(page)
  await page.goto('/s/1/preferences/main-panel')
  await page.locator('#Browse-tab').click()
  const box = page.getByRole('checkbox', { name: 'Grid editing: save all edited cells at once' })
  await expect(box).not.toBeChecked()
  await box.check()
  await page.locator('#Browse input[name=submit_save]').click()
  await expect(page.getByText('Configuration has been saved.')).toBeVisible()
  // the grid collects the edit now
  await page.goto(`${shop}/t/customers?sort=id`)
  await cell(page, 6, 'name').dblclick()
  await page
    .getByTestId('engine-cell-editor')
    .locator('textarea, input[aria-label="name"]')
    .first()
    .fill('Held')
  await page.keyboard.press('Enter')
  await expect(cell(page, 6, 'name')).toHaveAttribute('data-pending', 'true')
  await expect(page.getByTestId('engine-pending')).toContainText('1 unsaved row')
  await page.reload()
  await expect(cell(page, 6, 'name')).not.toHaveText('Held')
  // and off again
  await page.goto('/s/1/preferences/main-panel')
  await page.locator('#Browse-tab').click()
  await box.uncheck()
  await page.locator('#Browse input[name=submit_save]').click()
  await expect(page.getByText('Configuration has been saved.')).toBeVisible()
  await page.goto(`${shop}/t/customers?sort=id`)
  await cell(page, 6, 'name').dblclick()
  await page
    .getByTestId('engine-cell-editor')
    .locator('textarea, input[aria-label="name"]')
    .first()
    .fill('Customer 7')
  await page.keyboard.press('Enter')
  await gridSettled(page)
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
})

test('a table without a key says so and its rows are still edited', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/t/events?sort=n`)
  await expect(page.getByTestId('engine-keyless')).toBeVisible()
  await cell(page, 0, 'what').dblclick()
  await page.getByTestId('engine-cell-editor').locator('textarea, input').first().fill('started')
  await page.keyboard.press('Enter')
  await gridSettled(page)
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  await expect(cell(page, 0, 'what')).toHaveText('started')
  await expect(page.getByTestId('engine-count')).toContainText('3')
})

test('the insert form: defaults, a refusal, a stored row', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/t/customers/insert`)
  const form = page.getByTestId('engine-insert')
  await expect(form.locator('tr[data-field="id"]')).toContainText('numbered by the server')
  await page.getByTestId('engine-insert-go').click()
  await expect(page.getByTestId('engine-error')).toContainText('23514')
  await form.locator('tr[data-field="name"] textarea').fill('From The Form')
  await form.locator('tr[data-field="mood"] td select').last().selectOption('sad')
  await page.getByTestId('engine-insert-preview').click()
  await expect(page.getByTestId('preview-sql')).toContainText('INSERT INTO')
  await page.locator('#previewSQLCloseButton').click()
  await page.getByTestId('engine-insert-go').click()
  await expect(page).toHaveURL(/t\/customers\/browse/)
  await page.goto(`${shop}/t/customers?sort=-id`)
  await expect(cell(page, 0, 'name')).toHaveText('From The Form')
  await expect(cell(page, 0, 'mood')).toHaveText('sad')
  await expect(cell(page, 0, 'joined')).toHaveText('2026-01-01')
})

async function typeQuery(page: Page, text: string) {
  const editor = page.getByTestId('engine-console').locator('.cm-content')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  await page.keyboard.insertText(text)
}

test('the query page: several statements, an error marked in the editor, stop or continue', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${shop}/sql`)
  await typeQuery(page, 'select 1 as a; select n, what from events order by n')
  await page.getByTestId('engine-run').click()
  const statements = page.getByTestId('engine-statement')
  await expect(statements).toHaveCount(2)
  await expect(statements.nth(1).getByTestId('engine-result-count')).toContainText('3 rows')

  await typeQuery(page, 'select 1;\nselec 2;\nselect 3')
  await page.getByTestId('engine-run').click()
  await expect(statements).toHaveCount(2)
  await expect(statements.nth(1).getByTestId('engine-error')).toContainText('syntax error')
  await expect(statements.nth(1).getByTestId('engine-error')).toContainText('42601')
  await expect(statements.nth(1).getByTestId('error-caret')).toBeVisible()
  await expect(page.getByTestId('engine-skipped')).toContainText('1 statement')
  await expect(page.locator('.cm-lintRange-error')).toHaveText('selec')

  await page.getByTestId('engine-continue').check()
  await page.getByTestId('engine-run').click()
  await expect(statements).toHaveCount(3)
  await expect(page.getByTestId('engine-skipped')).toHaveCount(0)
})

test('the query page: a transaction stays open between runs, a notice, cancel, editable rows', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${shop}/sql`)
  await typeQuery(page, "begin; update events set what = 'tx' where n = 3")
  await page.getByTestId('engine-run').click()
  const tx = page.getByTestId('engine-transaction')
  await expect(tx).toHaveAttribute('data-state', 'open')
  await typeQuery(page, 'select what from events where n = 3')
  await page.getByTestId('engine-run').click()
  await expect(page.getByTestId('engine-result-grid-table').locator('tr[data-row="0"]')).toContainText('tx')
  await page.getByTestId('engine-rollback').click()
  await expect(tx).toHaveAttribute('data-state', 'idle')
  await page.getByTestId('engine-run').click()
  await expect(page.getByTestId('engine-result-grid-table').locator('tr[data-row="0"]')).toContainText(
    'pause',
  )

  await typeQuery(page, "do $$ begin raise notice 'hello from the server'; end $$")
  await page.getByTestId('engine-run').click()
  await expect(page.getByTestId('engine-notice')).toContainText('hello from the server')

  await typeQuery(page, 'select pg_sleep(30)')
  await page.getByTestId('engine-run').click()
  await expect(page.getByTestId('engine-running')).toBeVisible()
  await page.getByTestId('engine-cancel').click()
  await expect(page.getByTestId('engine-statement').getByTestId('engine-error')).toContainText('57014', {
    timeout: 15_000,
  })

  // rows of one table with its key are edited where they are shown
  await typeQuery(page, 'select id, name from customers order by id limit 3')
  await page.getByTestId('engine-run').click()
  const result = page.getByTestId('engine-result-grid-table')
  await result.locator('tr[data-row="1"] td[data-column="name"]').dblclick()
  await page.getByTestId('engine-cell-editor').locator('textarea, input').first().fill('Edited In Result')
  await page.keyboard.press('Enter')
  // Enter saves it, as on the Browse page
  await gridSettled(page, 'engine-result-grid')
  await expect(result.locator('tr[data-row="1"] td[data-column="name"]')).toHaveText('Edited In Result')
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
})

test('a role that is no superuser sees what it may and is told what it may not', async ({ page }) => {
  await login(page, PG.plainUser, PG.plainPassword)
  await page.goto(`${shop}/t/customers`)
  await expect(grid(page).locator('tr[data-row]')).toHaveCount(25)
  await expect(page.locator('#topmenu [data-tab="insert"]')).toHaveCount(0)
  await expect(page.getByTestId('engine-add-row')).toHaveCount(0)
  await cell(page, 0, 'name').dblclick()
  await expect(page.getByTestId('engine-cell-editor')).toHaveCount(0)
  await page.goto(`${shop}/t/orders`)
  // a table it may not read has no Browse tab; its structure is what opens
  await expect(page.getByTestId('engine-structure')).toBeVisible()
  await expect(page.locator('#topmenu [data-tab="browse"]')).toHaveCount(0)
  await page.goto(`${shop}/t/orders/browse`)
  await expect(page.getByTestId('engine-not-available')).toBeVisible()
  await page.goto(`${shop}/sql`)
  await typeQuery(page, 'delete from customers')
  await page.getByTestId('engine-run').click()
  // a DELETE with no WHERE is asked about first
  await page.getByRole('alertdialog').getByRole('button', { name: 'OK' }).click()
  await expect(page.getByTestId('engine-statement').getByTestId('engine-error')).toContainText(
    'permission denied',
  )
})
