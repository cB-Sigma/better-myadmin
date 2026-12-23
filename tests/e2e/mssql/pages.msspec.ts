import { type Page, expect, test } from '@playwright/test'
import { gridSettled, saveCellsAtOnce } from '../engine-grid.ts'
import { DB, DROP, E2E_PORT, FIXTURE, MSSQL, login, runSql } from './fixtures.ts'

/**
 * The SQL Server pages against a real server: login, the tree, structure, definitions of tables,
 * views, routines, triggers, types and synonyms, browsing with order, filter and paging, and
 * editing through change sets with and without a key.
 */
const shop = `/s/1/db/${DB}/schema/shop`
const grid = (page: Page) => page.getByTestId('engine-grid-table')
const cell = (page: Page, row: number, column: string) =>
  grid(page).locator(`tr[data-row="${row}"] td[data-column="${column}"]`)

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage({ baseURL: `http://127.0.0.1:${E2E_PORT}` })
  await login(page)
  await runSql(page, [DROP(DB), `CREATE DATABASE [${DB}]`])
  await runSql(page, FIXTURE, DB)
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await browser.newPage({ baseURL: `http://127.0.0.1:${E2E_PORT}` })
  await login(page)
  await runSql(page, [DROP(DB)])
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

test('a wrong password shows the server error with its number; login and logout work', async ({ page }) => {
  await page.goto('/')
  await page.fill('#input_username', MSSQL.user)
  await page.fill('#input_password', 'certainly-wrong')
  await page.click('#input_go')
  await expect(page.getByText(/18456/)).toBeVisible()

  await login(page)
  const home = page.getByTestId('engine-home')
  await expect(home).toContainText('SQL Server')
  await expect(home).toContainText(MSSQL.user)
  await expect(home).toContainText('T-SQL')
  await page.locator('#pma_navigation .logout').click()
  await expect(page.locator('#input_username')).toBeVisible()
})

test('the shell of a SQL Server asks for nothing MySQL-only and shows no dead tabs', async ({ page }) => {
  const bad = watchFailures(page)
  await login(page)
  await page.locator('#topmenu [data-tab]').first().click()
  await expect(page.getByTestId('engine-object-list')).toContainText(DB)
  await page.goto(shop)
  await expect(page.getByTestId('engine-object-list')).toContainText('customers')
  await expect(page.getByTestId('engine-object-list')).toContainText('big_orders')
  await page.goto(`${shop}/t/orders`)
  await expect(grid(page)).toBeVisible()
  for (const tab of ['structure', 'sql', 'search', 'definition', 'browse']) {
    await page.locator(`#topmenu [data-tab="${tab}"]`).click()
    await expect(page.getByTestId('engine-not-available')).toHaveCount(0)
  }
  // an address of a MySQL-only page says so instead of breaking (Tracking is no longer one: it is
  // kept in the local store since 1.4.0)
  await page.goto(`${shop}/t/orders/chart`)
  await expect(page.getByTestId('engine-not-available')).toBeVisible()
  expect(bad).toEqual([])
})

test('the tree: databases, schemas, grouped kinds, the current object, a synonym', async ({ page }) => {
  await login(page)
  const tree = page.locator('#bma_engine_tree')
  await tree.locator(`[data-kind="database"][data-name="${DB}"] button`).first().click()
  await tree.locator('[data-kind="schema"][data-name="shop"] button').first().click()
  await expect(tree.locator('[data-group="table"]')).toContainText('3')
  await expect(tree.locator('[data-group="view"]')).toBeVisible()
  await tree.locator('[data-group="table"] button').first().click()
  await tree.locator('[data-kind="table"][data-name="orders"] a').click()
  await expect(page).toHaveURL(/\/schema\/shop\/t\/orders/)
  await expect(grid(page)).toBeVisible()

  // a page load on an object opens the tree down to it
  await page.goto(`${shop}/t/big_orders`)
  const current = tree.locator('[data-kind="view"][data-name="big_orders"]')
  await expect(current).toBeVisible()
  await expect(current).toHaveAttribute('aria-selected', 'true')

  // a synonym opens the object it names
  await tree.locator('[data-kind="schema"][data-name="dbo"] button').first().click()
  // the level loads after the click: wait for its heading or, with one kind only, the row itself
  const synonyms = tree.locator('[data-group="synonym"]')
  await expect(
    tree.locator('[data-group="synonym"], [data-kind="synonym"][data-name="clients"]').first(),
  ).toBeVisible()
  if ((await synonyms.count()) > 0 && (await synonyms.getAttribute('aria-expanded')) !== 'true')
    await synonyms.locator('button').first().click()
  await tree.locator('[data-kind="synonym"][data-name="clients"] a').click()
  await expect(page).toHaveURL(/\/schema\/shop\/t\/customers/)
  await expect(grid(page)).toBeVisible()
})

test('structure: identity, computed and row version columns, keys, indexes, references', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/t/orders/structure`)
  const s = page.getByTestId('engine-structure')
  const row = (name: string) => page.getByTestId('engine-columns').locator(`tr[data-column="${name}"]`)
  await expect(row('id')).toContainText('bigint')
  await expect(row('id').getByTestId('engine-column-default')).toHaveText('Identity')
  await expect(row('doubled').getByTestId('engine-column-default')).toContainText('Computed:')
  await expect(row('doubled').getByTestId('engine-column-default')).toContainText('(stored)')
  await expect(row('ver')).toContainText('rowversion')
  await expect(row('ver').getByTestId('engine-column-default')).toHaveText('Set by the server')
  await expect(row('note')).toContainText('nvarchar(max)')
  await expect(s).toContainText('orders_pk')
  await expect(s).toContainText('orders_customer')
  await expect(s).toContainText('orders_customer_fk')
  await expect(s).toContainText('orders_touch')

  await page.goto(`${shop}/t/customers/structure`)
  await expect(page.getByTestId('engine-structure')).toContainText('shop.posint')
  await expect(page.getByTestId('engine-structure')).toContainText('customers_name_check')
  await expect(page.getByTestId('engine-structure')).toContainText('customers_email_uq')
  await page.goto(`${shop}/t/big_orders/structure`)
  await expect(page.getByTestId('engine-structure')).toHaveAttribute('data-kind', 'view')
})

test('definition: a table and a view as statements, a schema; no switches the engine ignores', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${shop}/t/orders/definition`)
  const d = page.getByTestId('engine-definition')
  const pre = d.locator('pre')
  await expect(pre).toContainText('CREATE TABLE [shop].[orders] (')
  await expect(pre).toContainText('[id] bigint IDENTITY(1,1) NOT NULL')
  await expect(pre).toContainText('[doubled] AS ([total]*(2)) PERSISTED')
  await expect(pre).toContainText('[ver] rowversion NOT NULL')
  await expect(pre).toContainText('CONSTRAINT [orders_pk] PRIMARY KEY CLUSTERED ([id] ASC)')
  await expect(pre).toContainText(
    'FOREIGN KEY ([customer_id]) REFERENCES [shop].[customers] ([id]) ON DELETE CASCADE',
  )
  await expect(pre).toContainText('CREATE NONCLUSTERED INDEX [orders_customer]')
  await expect(d.locator('[data-option]')).toHaveCount(0)
  const download = page.waitForEvent('download')
  await page.getByTestId('engine-definition-download').click()
  expect((await download).suggestedFilename()).toMatch(/orders\.sql$/)

  await page.goto(`${shop}/t/big_orders/definition`)
  await expect(page.getByTestId('engine-definition').locator('pre')).toContainText(
    'CREATE VIEW shop.big_orders AS SELECT id, customer_id, total FROM shop.orders WHERE total > 100',
  )
  await page.goto(`${shop}/definition`)
  await expect(page.getByTestId('engine-definition').locator('pre')).toContainText('CREATE SCHEMA [shop]')
})

test('routines, triggers, types and synonyms show their definitions', async ({ page }) => {
  const bad = watchFailures(page)
  await login(page)
  const object = page.getByTestId('engine-object')
  const definition = page.getByTestId('engine-object-definition')
  const expectations: [string, string, string][] = [
    ['shop/o/procedure/archive', 'Procedure', 'CREATE PROCEDURE shop.archive @before date'],
    ['shop/o/function/add2', 'Function', 'CREATE FUNCTION shop.add2 (@a int, @b int) RETURNS int'],
    [
      'shop/o/trigger/orders_touch',
      'Trigger',
      'CREATE TRIGGER shop.orders_touch ON shop.orders AFTER INSERT',
    ],
    ['shop/o/type/posint', 'Type', 'CREATE TYPE [shop].[posint] FROM int NOT NULL;'],
    ['dbo/o/synonym/clients', 'Synonym', 'CREATE SYNONYM [dbo].[clients] FOR [shop].[customers];'],
  ]
  for (const [path, kind, text] of expectations) {
    await page.goto(`/s/1/db/${DB}/schema/${path}`)
    await expect(object).toContainText(kind)
    await expect(definition).toContainText(text)
  }
  // the object list of a schema names the kind of each
  await page.goto(`/s/1/db/${DB}/schema/dbo`)
  await expect(page.getByTestId('engine-object-list')).toContainText('Synonym')
  expect(bad).toEqual([])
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
  await page.reload()
  await expect(grid(page).locator('tr[data-row]')).toHaveCount(2)
  await page.getByTestId('engine-filter-reset').click()
  await expect(page.getByTestId('engine-count')).toContainText('130')
})

test('browse: long values open whole in the viewer', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/t/orders?sort=id`)
  await expect(cell(page, 0, 'note')).toContainText('…')
  await cell(page, 0, 'note').hover()
  await cell(page, 0, 'note').getByRole('button').click()
  await expect(page.getByTestId('engine-viewer')).toContainText('long note 1 '.repeat(40).trim())
  await page.keyboard.press('Escape')
})

test('browse, edits collected until Save (SaveCellsAtOnce on): a preview, a refusal on its row, insert and delete rows', async ({
  page,
}) => {
  await login(page)
  await saveCellsAtOnce(page, true)
  await page.goto(`${shop}/t/customers?sort=id`)
  const editor = page.getByTestId('engine-cell-editor')
  await cell(page, 0, 'name').dblclick()
  await editor.locator('textarea, input[aria-label="name"]').first().fill('Renamed One')
  await page.keyboard.press('Enter')
  await expect(cell(page, 0, 'name')).toHaveAttribute('data-pending', 'true')
  await page.getByTestId('engine-preview').click()
  await expect(page.getByTestId('preview-sql')).toContainText('UPDATE')
  await page.locator('#previewSQLCloseButton').click()
  await page.getByTestId('engine-save').click()
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  await page.reload()
  await expect(cell(page, 0, 'name')).toHaveText('Renamed One')

  // a nullable column takes NULL
  await cell(page, 1, 'email').dblclick()
  await page.getByTestId('engine-cell-null').check()
  await page.keyboard.press('Enter')
  await page.getByTestId('engine-save').click()
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  await expect(cell(page, 1, 'email')).toHaveText('NULL')

  // what the server refuses stays on the row, with the server's number
  await cell(page, 2, 'name').dblclick()
  await editor.locator('textarea, input[aria-label="name"]').first().fill('')
  await page.keyboard.press('Enter')
  await page.getByTestId('engine-save').click()
  await expect(page.getByTestId('engine-row-error')).toContainText('customers_name_check')
  await expect(page.getByTestId('engine-row-error')).toContainText('547')
  await page.getByRole('button', { name: 'Discard' }).click()
  await expect(page.getByTestId('engine-row-error')).toHaveCount(0)

  // a new row typed into the grid, numbered by the server
  await page.getByTestId('engine-add-row').click()
  const fresh = grid(page).locator('tr[data-new-row="0"]')
  await fresh.locator('td[data-column="name"]').dblclick()
  await editor.locator('textarea, input[aria-label="name"]').first().fill('Inline New')
  await page.keyboard.press('Enter')
  await fresh.locator('td[data-column="score"]').dblclick()
  await editor.locator('textarea, input').first().fill('7')
  await page.keyboard.press('Enter')
  // a UNIQUE constraint of SQL Server takes one NULL, and row 1 has it now
  await fresh.locator('td[data-column="email"]').dblclick()
  await editor.locator('textarea, input').first().fill('new@example.org')
  await page.keyboard.press('Enter')
  await page.getByTestId('engine-save').click()
  await expect(page.getByTestId('engine-count')).toContainText('61')

  // and deleted again
  await page.goto(`${shop}/t/customers?sort=-id`)
  await expect(cell(page, 0, 'name')).toHaveText('Inline New')
  await expect(cell(page, 0, 'id')).toHaveText('61')
  await grid(page).locator('tr[data-row="0"] input[type="checkbox"]').check()
  await page.getByTestId('engine-delete-rows').click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'OK' }).click()
  await expect(page.getByTestId('engine-count')).toContainText('60')
  await saveCellsAtOnce(page, false)
})

test('browse: by default a cell is saved on Enter, as on a MySQL server', async ({ page }) => {
  await login(page)
  await saveCellsAtOnce(page, false)
  await page.goto(`${shop}/t/customers?sort=id`)
  const editor = page.getByTestId('engine-cell-editor')
  const name = editor.locator('textarea, input[aria-label="name"]').first()
  await cell(page, 3, 'name').dblclick()
  await name.fill('Saved On Enter')
  await page.keyboard.press('Enter')
  await gridSettled(page)
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  await expect(grid(page).locator('td[data-pending]')).toHaveCount(0)
  await page.reload()
  await expect(cell(page, 3, 'name')).toHaveText('Saved On Enter')

  // what the server refuses stays in its cell, with the server's number under the row
  await cell(page, 5, 'name').dblclick()
  await name.fill('')
  await page.keyboard.press('Enter')
  const error = page.getByTestId('engine-row-error')
  await expect(error).toContainText('customers_name_check')
  await expect(error).toContainText('547')
  await expect(cell(page, 5, 'name')).toHaveAttribute('data-refused', 'true')
  await expect(page.getByTestId('engine-pending')).toContainText('1 unsaved row')
  await cell(page, 5, 'name').dblclick()
  await name.fill('Fixed Name')
  await page.keyboard.press('Enter')
  await gridSettled(page)
  await expect(error).toHaveCount(0)
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  await page.reload()
  await expect(cell(page, 5, 'name')).toHaveText('Fixed Name')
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
