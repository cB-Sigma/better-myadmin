import { type Page, expect, test } from '@playwright/test'
import {
  databaseOf,
  open,
  removeDatabase,
  runSql,
  script,
  tablePage,
  watchFailures,
} from './console-fixtures.ts'

/**
 * The shared shell and the data pages on a SQLite server: Settings, the console drawer, the
 * keyboard shortcuts and the command palette; values of foreign keys that link and are picked
 * (one of two columns among them); the basics of the browse grid; and the object search, which
 * offers the kinds SQLite has and no others.
 */
const DB = databaseOf('shell')
const AT = `/s/1/db/${encodeURIComponent(DB)}`

const grid = (page: Page) => page.getByTestId('engine-grid')
const gridRows = (page: Page) => grid(page).locator('tbody tr[data-row]')
const cell = (page: Page, row: number, column: string) =>
  grid(page).locator(`tbody tr[data-row="${row}"] td[data-column="${column}"]`)
const headers = (page: Page) => grid(page).locator('thead th[data-column]')
const count = async (page: Page, sql: string) => Number((await runSql(page, DB, sql))[0]?.[0])

test.describe.configure({ mode: 'serial' })

test.beforeAll(() => {
  script(
    DB,
    `CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT);
     WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60)
       INSERT INTO customers (name, email) SELECT 'Customer ' || i, 'c' || i || '@example.org' FROM n;
     CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers (id), total REAL NOT NULL, note TEXT);
     WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 130)
       INSERT INTO orders (customer_id, total, note) SELECT 1 + i % 60, i * 1.5, 'note ' || i FROM n;
     CREATE TABLE pairs (region TEXT NOT NULL, no INTEGER NOT NULL, title TEXT, PRIMARY KEY (region, no));
     INSERT INTO pairs VALUES ('north', 1, 'First of the north'), ('north', 2, 'Second of the north'), ('south', 1, 'First of the south');
     CREATE TABLE pair_notes (id INTEGER PRIMARY KEY, pair_region TEXT, pair_no INTEGER, note TEXT,
       FOREIGN KEY (pair_region, pair_no) REFERENCES pairs (region, no));
     INSERT INTO pair_notes (pair_region, pair_no, note) VALUES ('north', 2, 'about north two'), ('south', 1, 'about south one'), (NULL, NULL, 'about nothing');
     CREATE VIEW order_totals AS SELECT customer_id, sum(total) AS total FROM orders GROUP BY customer_id;`,
  )
})

test.afterAll(() => removeDatabase(DB))

test('Settings are reached from the user menu and a form saves', async ({ page }) => {
  const bad = watchFailures(page)
  await open(page)
  await page.locator('#userAccountDropdown button').click()
  await page.getByRole('menuitem', { name: 'Settings' }).click()
  await expect(page).toHaveURL(/\/s\/1\/preferences\/manage$/)
  const pills = page.locator('#user_prefs_tabs')
  await expect(pills.getByRole('link', { name: 'Features' })).toBeVisible()
  await expect(pills.getByRole('link', { name: 'Export' })).toHaveCount(0)
  await pills.getByRole('link', { name: 'Main panel' }).click()
  await page.locator('#Browse-tab').click()
  await expect(page.locator('select#MaxRows')).toHaveValue('25')
  await page.locator('select#MaxRows').selectOption('50')
  await page.locator('#Browse input[name=submit_save]').click()
  await expect(page.getByText('Configuration has been saved.')).toBeVisible()
  await page.goto(`${tablePage(DB, 'customers')}/browse`)
  await expect(gridRows(page)).toHaveCount(50)
  // back to the default
  await page.goto('/s/1/preferences/main-panel')
  await page.locator('#Browse-tab').click()
  await page.locator('select#MaxRows').selectOption('25')
  await page.locator('#Browse input[name=submit_save]').click()
  await expect(page.getByText('Configuration has been saved.')).toBeVisible()
  expect(bad).toEqual([])
})

test('the console drawer runs a script on the query page of the database and keeps its history', async ({
  page,
}) => {
  const bad = watchFailures(page)
  await open(page)
  await page.goto(`${tablePage(DB, 'customers')}/browse`)
  await expect(gridRows(page)).toHaveCount(25)
  const drawer = page.locator('#pma_console')
  // the drawer listens for its shortcut once it is on the page (after its options have come)
  await expect(drawer).toBeVisible()
  await page.keyboard.press('Control+Alt+c')
  await expect(drawer.locator('.query_input .cm-content')).toBeVisible()
  await drawer.locator('.query_input .cm-content').click()
  await page.keyboard.type('SELECT count(*) AS how_many FROM customers')
  await page.keyboard.press('Control+Enter')
  await expect(page).toHaveURL(new RegExp(`${AT}(/schema/main)?/sql$`))
  await expect(
    page.getByTestId('engine-console').getByRole('cell', { name: '60', exact: true }),
  ).toBeVisible()
  await expect(drawer.locator('.message[data-state="successed"]')).toContainText('how_many')
  await drawer.locator('.query_input .cm-content').click()
  await page.keyboard.press('ArrowUp')
  await expect(drawer.locator('.query_input .cm-content')).toContainText('how_many')
  const closed = page.waitForResponse(
    (r) => r.url().endsWith('/console/config') && r.request().method() === 'POST',
  )
  await page.keyboard.press('Control+Alt+c')
  expect((await closed).ok()).toBe(true)
  await expect(drawer.locator('.query_input')).toHaveCount(0)
  expect(bad).toEqual([])
})

test('keyboard shortcuts and the command palette', async ({ page }) => {
  const bad = watchFailures(page)
  await open(page)
  await page.goto(`${tablePage(DB, 'customers')}/browse`)
  await expect(gridRows(page)).toHaveCount(25)
  await page.locator('#page_content').click({ position: { x: 5, y: 5 } })
  await page.keyboard.press('t')
  await page.keyboard.press('s')
  await expect(page).toHaveURL(/\/t\/customers\/structure$/)
  await page.keyboard.press('Control+Shift+P')
  const palette = page.locator('#bma_command_palette_dialog')
  await expect(palette.getByRole('option', { name: 'Settings' })).toBeVisible()
  await palette.getByRole('combobox').fill('order_tot')
  await palette.getByRole('option', { name: /order_totals/ }).click()
  await expect(page).toHaveURL(/order_totals/)
  expect(bad).toEqual([])
})

test('the object search offers tables and views, the kinds a SQLite database has', async ({ page }) => {
  await open(page)
  await page.goto(`${AT}/search`)
  const form = page.getByTestId('engine-object-search')
  await expect(form.locator('[data-kind-filter]')).toHaveCount(2)
  await expect(form.locator('[data-kind-filter="table"]')).toBeVisible()
  await expect(form.locator('[data-kind-filter="view"]')).toBeVisible()
  await page.getByTestId('engine-object-search-text').fill('order')
  const results = page.getByTestId('engine-object-search-results')
  await expect(results.locator('tbody tr')).toHaveCount(2)
  await form.locator('[data-kind-filter="view"]').check()
  await expect(results.locator('tbody tr')).toHaveCount(1)
  await expect(results).toContainText('order_totals')
})

test('a foreign key value links to its row, and the picker fills a key of two columns', async ({ page }) => {
  const bad = watchFailures(page)
  await open(page)
  await page.goto(`${tablePage(DB, 'orders')}/browse?sort=id`)
  await expect(gridRows(page)).toHaveCount(25)
  const link = cell(page, 0, 'customer_id').getByTestId('engine-fk-link')
  await expect(link).toHaveText('2')
  await link.click()
  await expect(page).toHaveURL(/\/t\/customers\/browse\?filter=/)
  await expect(gridRows(page)).toHaveCount(1)
  await expect(cell(page, 0, 'name')).toHaveText('Customer 2')

  await page.goto(`${tablePage(DB, 'pair_notes')}/browse?sort=id`)
  await expect(gridRows(page)).toHaveCount(3)
  await expect(cell(page, 2, 'pair_no').getByTestId('engine-fk-link')).toHaveCount(0)
  await cell(page, 0, 'pair_no').getByTestId('engine-fk-link').click()
  await expect(page).toHaveURL(/\/t\/pairs\/browse\?filter=/)
  await expect(gridRows(page)).toHaveCount(1)
  await expect(cell(page, 0, 'title')).toHaveText('Second of the north')

  await page.goto(`${tablePage(DB, 'pair_notes')}/insert`)
  const form = page.getByTestId('engine-insert')
  await form.locator('[data-fk-field="pair_region"]').click()
  const picker = page.getByTestId('engine-fk-picker')
  await expect(picker.locator('tr[data-fk-row]')).toHaveCount(3)
  await picker.getByTestId('engine-fk-search').fill('south')
  await expect(picker.locator('tr[data-fk-row]')).toHaveCount(1)
  await picker.getByTestId('engine-fk-use').click()
  await expect(form.locator('[id="engine_field_pair_region"]')).toHaveValue('south')
  await expect(form.locator('[id="engine_field_pair_no"]')).toHaveValue('1')
  await form.locator('[id="engine_field_note"]').fill('picked')
  await page.getByTestId('engine-insert-go').click()
  await expect(page).toHaveURL(/\/t\/pair_notes\/browse/)
  expect(await runSql(page, DB, "SELECT pair_region, pair_no FROM pair_notes WHERE note = 'picked'")).toEqual(
    [['south', '1']],
  )

  // the search form of a table offers the picker too
  await page.goto(`${tablePage(DB, 'orders')}/search`)
  const search = page.getByTestId('engine-table-search')
  await search.locator('[data-fk-field="customer_id"]').click()
  await picker.getByTestId('engine-fk-search').fill('Customer 42')
  await expect(picker.locator('tr[data-fk-row]')).toHaveCount(1)
  await picker.getByTestId('engine-fk-use').click()
  await expect(search.locator('[id="engine_search_customer_id"]')).toHaveValue('42')
  expect(bad).toEqual([])
})

test('the browse grid: columns, page size, Edit / Copy / Delete of a row, Copy of the ticked rows', async ({
  page,
}) => {
  const bad = watchFailures(page)
  await open(page)
  await page.goto(`${tablePage(DB, 'customers')}/browse`)
  await expect(headers(page)).toHaveCount(3)
  await page.getByTestId('engine-columns-toggle').click()
  const list = page.getByTestId('engine-columns')
  await list.locator('li[data-column="email"]').getByTestId('engine-column-shown').uncheck()
  await list.locator('li[data-column="name"]').getByTestId('engine-column-up').click()
  await page.getByTestId('engine-columns-done').click()
  await expect(headers(page).locator('button')).toHaveText(['name', 'id'])
  await page.getByTestId('engine-columns-toggle').click()
  await page.getByTestId('engine-columns-reset').click()
  await page.getByTestId('engine-columns-done').click()
  await expect(headers(page).locator('button')).toHaveText(['id', 'name', 'email'])

  await page.getByTestId('engine-page-size').fill('7')
  await page.getByTestId('engine-page-size-go').click()
  await expect(gridRows(page)).toHaveCount(7)
  await page.getByTestId('engine-show-all').click()
  await expect(page).toHaveURL(/limit=all/)
  await expect(gridRows(page)).toHaveCount(60)

  // Edit
  await page.goto(`${tablePage(DB, 'orders')}/browse?sort=id`)
  await gridRows(page).nth(2).getByTestId('engine-row-edit').click()
  await expect(page).toHaveURL(/\/t\/orders\/edit\?id=/)
  const edit = page.getByTestId('engine-edit')
  await expect(edit.locator('[id="engine_field_id"]')).toHaveValue('3')
  await edit.locator('[id="engine_field_note"]').fill('edited')
  await page.getByTestId('engine-insert-go').click()
  await expect(page).toHaveURL(/\/t\/orders\/browse/)
  expect(await runSql(page, DB, 'SELECT note FROM orders WHERE id = 3')).toEqual([['edited']])

  // Copy of one row, then of two ticked rows
  await page.goto(`${tablePage(DB, 'orders')}/browse?sort=id`)
  await gridRows(page).nth(0).getByTestId('engine-row-copy').click()
  await expect(page).toHaveURL(/\/t\/orders\/insert\?copy=/)
  const insert = page.getByTestId('engine-insert')
  await expect(insert.locator('[id="engine_field_total"]')).toHaveValue('1.5')
  await insert.locator('[id="engine_field_id"]').fill('')
  await insert.locator('[id="engine_field_note"]').fill('a copy')
  await page.getByTestId('engine-insert-go').click()
  await expect(page).toHaveURL(/\/t\/orders\/browse/)
  expect(await count(page, "SELECT count(*) FROM orders WHERE note = 'a copy' AND id > 130")).toBe(1)

  await page.goto(`${tablePage(DB, 'pairs')}/browse`)
  await expect(gridRows(page)).toHaveCount(3)
  await gridRows(page).nth(0).getByRole('checkbox').check()
  await gridRows(page).nth(1).getByRole('checkbox').check()
  await page.getByTestId('engine-copy-rows').click()
  await expect(insert).toHaveAttribute('data-forms', '2')
  await insert.locator('[id="engine_field_0_region"]').fill('east')
  await insert.locator('[id="engine_field_1_region"]').fill('east')
  await page.getByTestId('engine-insert-go').click()
  await expect(page).toHaveURL(/\/t\/pairs\/browse/)
  expect(await count(page, "SELECT count(*) FROM pairs WHERE region = 'east'")).toBe(2)

  // Delete
  await page.goto(`${tablePage(DB, 'orders')}/browse?sort=-id`)
  await expect(cell(page, 0, 'id')).toHaveText('131')
  await gridRows(page).nth(0).getByTestId('engine-row-delete').click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'OK' }).click()
  await expect(cell(page, 0, 'id')).toHaveText('130')
  expect(await count(page, 'SELECT count(*) FROM orders WHERE id = 131')).toBe(0)
  expect(bad).toEqual([])
})
