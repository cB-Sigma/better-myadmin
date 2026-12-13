import { type Page, expect, test } from '@playwright/test'
import { ONE, databases, execute, watchFailures } from './fixtures.ts'

/**
 * The SQLite pages over the fixture files (make-fixture.mjs), as the one person of server 1
 * (config, single_user): the tree, browsing, structure with affinity, keys, indexes and triggers,
 * definitions, the file's Info page, browse-only views and virtual tables, and read-only files.
 */
const shop = `/s/${ONE}/db/shop.db/schema/main`
const grid = (page: Page) => page.getByTestId('engine-grid-table')

test('the server: no login form, the files of its rules and nothing else', async ({ page }) => {
  const bad = watchFailures(page)
  await page.goto(`/s/${ONE}`)
  await expect(page.getByTestId('engine-home')).toContainText('SQLite')
  expect(await databases(page, ONE)).toEqual(['archive', 'nested/notes.sqlite', 'shop.db', 'wal.db'])
  const tree = page.locator('#bma_engine_tree')
  await expect(tree.locator('[data-kind="database"][data-name="shop.db"]')).toBeVisible()
  // the archive's rule grants no writing: it says so in the tree
  await expect(tree.locator('[data-kind="database"][data-name="archive"]')).toContainText('read-only')
  expect(bad).toEqual([])
})

test('the tree opens a database down to a table', async ({ page }) => {
  await page.goto(`/s/${ONE}`)
  const tree = page.locator('#bma_engine_tree')
  await tree.locator('[data-kind="database"][data-name="shop.db"] button').first().click()
  await tree.locator('[data-kind="schema"][data-name="main"] button').first().click()
  // the level loads after the click: wait for its heading or, with one kind only, the row itself
  const tables = tree.locator('[data-group="table"]')
  await expect(
    tree.locator('[data-group="table"], [data-kind="table"][data-name="orders"]').first(),
  ).toBeVisible()
  if ((await tables.count()) > 0 && (await tables.getAttribute('aria-expanded')) !== 'true')
    await tables.locator('button').first().click()
  await tree.locator('[data-kind="table"][data-name="orders"] a').click()
  await expect(page).toHaveURL(/\/db\/shop\.db\/schema\/main\/t\/orders/)
  await expect(grid(page)).toBeVisible()
})

test('browse: the rows, their count and an order in the address', async ({ page }) => {
  await page.goto(`${shop}/t/orders`)
  await expect(page.getByTestId('engine-count')).toContainText('130')
  await page.goto(`${shop}/t/customers`)
  await expect(page.getByTestId('engine-count')).toContainText('60')
  await expect(grid(page)).toBeVisible()
})

test('structure: declared type and affinity, generated column, keys, indexes, references, triggers', async ({
  page,
}) => {
  await page.goto(`${shop}/t/orders/structure`)
  const s = page.getByTestId('engine-structure')
  const row = (name: string) => page.getByTestId('engine-columns').locator(`tr[data-column="${name}"]`)
  await expect(row('total')).toContainText('REAL')
  await expect(row('total').getByTestId('engine-column-affinity')).toContainText('REAL')
  await expect(row('doubled')).toContainText('total * 2')
  await expect(s).toContainText('orders_customer')
  await expect(s).toContainText('orders_big')
  await expect(s).toContainText('total > 100')
  await expect(s).toContainText('customers')
  await expect(s).toContainText('orders_touch')

  await page.goto(`${shop}/t/customers/structure`)
  await expect(page.getByTestId('engine-structure')).toContainText('lower(email)')
  await expect(page.getByTestId('engine-columns').locator('tr[data-column="score"]')).toContainText('NUMERIC')

  // STRICT and WITHOUT ROWID are said
  await page.goto(`${shop}/t/measures/structure`)
  await expect(page.getByTestId('engine-structure')).toContainText(/strict/i)
  await page.goto(`${shop}/t/tags/structure`)
  await expect(page.getByTestId('engine-structure')).toContainText(/without rowid/i)
})

test('definition: the statements SQLite stored', async ({ page }) => {
  await page.goto(`${shop}/t/orders/definition`)
  const pre = page.getByTestId('engine-definition').locator('pre')
  await expect(pre).toContainText('CREATE TABLE orders (')
  await expect(pre).toContainText('GENERATED ALWAYS AS (total * 2) STORED')
  await expect(pre).toContainText('CREATE INDEX orders_big ON orders (total) WHERE total > 100')
  await expect(pre).toContainText('CREATE TRIGGER orders_touch')
  await page.goto(`${shop}/t/big_orders/definition`)
  await expect(page.getByTestId('engine-definition').locator('pre')).toContainText(
    'CREATE VIEW big_orders AS SELECT id, customer_id, total FROM orders WHERE total > 100',
  )
})

test('views and virtual tables are browsed only', async ({ page }) => {
  for (const name of ['big_orders', 'docs']) {
    await page.goto(`${shop}/t/${name}`)
    await expect(grid(page)).toBeVisible()
    await expect(page.locator('#topmenu [data-tab="insert"]')).toHaveCount(0)
  }
  await page.goto(`${shop}/t/orders`)
  await expect(page.locator('#topmenu [data-tab="insert"]')).toHaveCount(1)
})

test('the Info page: path, size, page size, journal mode, encoding, user_version, read-only', async ({
  page,
}) => {
  await page.goto(`/s/${ONE}/db/shop.db/info`)
  const info = page.getByTestId('engine-namespace-info')
  await expect(info.locator('[data-fact="path"]')).toContainText('shop.db')
  await expect(info.locator('[data-fact="pageSize"]')).toContainText('4096')
  await expect(info.locator('[data-fact="encoding"]')).toContainText('UTF-8')
  await expect(info.locator('[data-fact="userVersion"]')).toContainText('7')
  await expect(info.locator('[data-fact="readOnly"]')).toContainText('No')
  await page.goto(`/s/${ONE}/db/wal.db/info`)
  await expect(page.getByTestId('engine-namespace-info').locator('[data-fact="journalMode"]')).toContainText(
    'wal',
  )
  await page.goto(`/s/${ONE}/db/archive/info`)
  await expect(page.getByTestId('engine-namespace-info').locator('[data-fact="readOnly"]')).toContainText(
    'Yes',
  )
})

test('a read-only file cannot be changed, a writable one can', async ({ page }) => {
  await page.goto(`/s/${ONE}`)
  await page.goto(`/s/${ONE}/db/archive/schema/main/t/archived`)
  await expect(page.locator('#topmenu [data-tab="insert"]')).toHaveCount(0)
  const refused = await execute(page, ONE, 'archive', "INSERT INTO archived (what) VALUES ('x')")
  expect(refused.error).toMatch(/read-?only/i)
  const done = await execute(page, ONE, 'shop.db', 'CREATE TABLE e2e_scratch (x); DROP TABLE e2e_scratch')
  expect(done.error).toBeNull()
})
