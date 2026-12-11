import { readFileSync } from 'node:fs'
import { type Page, expect, test } from '@playwright/test'
import { adminPage, dbName, rows, scalar } from './admin-fixtures.ts'
import { FIXTURE, FIXTURE_MORE, PG, login, runSql } from './fixtures.ts'

/**
 * The pages on the server's own answers, against a real PostgreSQL server: the filter offers only
 * the operators the type catalogue declares, the query page counts and exports through the server
 * and marks a value it was sent only the beginning of, the tree has the server's headings, counts
 * and menus, an import leaves columns out and passes over rows already there, and a role that may
 * change nothing is not offered the changes.
 */
const DB = dbName('contracts')
const db = `/s/1/db/${DB}`
const shop = `${db}/schema/shop`
const grid = (page: Page) => page.getByTestId('engine-grid-table')
const result = (page: Page) => page.getByTestId('engine-result-grid-table')

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const page = await adminPage(browser)
  await runSql(page, `CREATE DATABASE ${DB}`)
  await runSql(page, `${FIXTURE(PG.plainUser)}${FIXTURE_MORE}`, DB)
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await adminPage(browser)
  await runSql(page, `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
  await page.close()
})

async function typeQuery(page: Page, text: string) {
  const editor = page.getByTestId('engine-console').locator('.cm-content')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  await page.keyboard.insertText(text)
}

test('the filter offers what the type of a column declares: no pattern for a number, and text and JSON filter', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${shop}/t/orders/browse`)
  await expect(page.getByTestId('engine-count')).toContainText('130')
  await page.getByTestId('engine-filter-toggle').click()
  const row = page.locator('[data-filter-row="0"]')
  const operators = async () =>
    row
      .getByLabel('Operator')
      .locator('option')
      .evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value))

  // a numeric column is compared, never matched against a pattern
  await row.getByLabel('Column').selectOption('total')
  await expect(row.getByLabel('Operator').locator('option[value="between"]')).toHaveCount(1)
  const numeric = await operators()
  expect(numeric).toContain('eq')
  for (const op of numeric) expect(op.toLowerCase()).not.toContain('like')
  expect(numeric).not.toContain('contains')
  expect(await row.getByLabel('Operator').locator('option').allInnerTexts()).not.toContain('LIKE')
  // so is an integer one
  await row.getByLabel('Column').selectOption('customer_id')
  await expect(row.getByLabel('Operator').locator('option[value="between"]')).toHaveCount(1)
  for (const op of await operators()) expect(op.toLowerCase()).not.toContain('like')

  // a text column has patterns, and the filter finds the row
  await row.getByLabel('Column').selectOption('note')
  await expect(row.getByLabel('Operator').locator('option[value="like"]')).toHaveCount(1)
  await row.getByLabel('Operator').selectOption('contains')
  await row.getByLabel('Value').fill('long note 13 ')
  await page.getByTestId('engine-filter-go').click()
  await expect(page).toHaveURL(/filter=/)
  await expect(grid(page).locator('tr[data-row]')).toHaveCount(1)
  await expect(grid(page).locator('tr[data-row="0"] td[data-column="id"]')).toHaveText('13')

  // a JSON column is searched in its text
  await row.getByLabel('Column').selectOption('meta')
  await expect(row.getByLabel('Operator').locator('option[value="contains"]')).toHaveCount(1)
  await row.getByLabel('Operator').selectOption('contains')
  await row.getByLabel('Value').fill('"n": 7,')
  await page.getByTestId('engine-filter-go').click()
  await expect(grid(page).locator('tr[data-row]')).toHaveCount(1)
  await expect(grid(page).locator('tr[data-row="0"] td[data-column="id"]')).toHaveText('7')
  await page.getByTestId('engine-filter-reset').click()
  await expect(page.getByTestId('engine-count')).toContainText('130')
})

test('the query page starts with the query the server writes, counts and exports through it, and marks a cut value', async ({
  page,
}) => {
  await login(page)
  // on a table's page the editor holds the server's query of the table
  await page.goto(`${shop}/t/events/sql`)
  const editor = page.getByTestId('engine-console').locator('.cm-content')
  await expect(editor).toHaveText('SELECT * FROM "shop"."events"')
  await page.getByTestId('engine-run').click()
  await expect(result(page).locator('tr[data-row]')).toHaveCount(3)

  // a paged result is counted by the server
  await typeQuery(page, 'SELECT id, total FROM shop.orders ORDER BY id')
  await page.getByTestId('engine-run').click()
  // the rows of this query, not the ones of the run before it, which stay until its answer
  await expect(result(page).locator('tr[data-row="0"] td[data-column="total"]')).toBeVisible()
  await page.getByTestId('engine-result-limit').selectOption('25')
  await expect(page.getByTestId('engine-result-count')).toHaveText('Rows 1 – 25')
  await page.getByTestId('engine-result-count-all').click()
  await expect(page.getByTestId('engine-result-total')).toHaveText('of 130')

  // "export this result": the server runs the query again and sends every row
  const menu = page.getByTestId('engine-result-export')
  await expect(menu.locator('option[value="csv:server"]')).toHaveCount(1)
  // what the server offers replaces the copies the page would make itself
  await expect(menu.locator('option[value="csv:all"]')).toHaveCount(0)
  const waiting = page.waitForEvent('download')
  await menu.selectOption('csv:server')
  const download = await waiting
  const lines = readFileSync(await download.path(), 'utf8')
    .trim()
    .split(/\r?\n/)
  expect(lines[0]).toBe('id,total')
  expect(lines).toHaveLength(131)
  expect(lines[130]).toBe('130,955.50')

  // a value longer than the server sends is shown as its beginning, and said to be
  await typeQuery(page, "SELECT repeat('x', 1100000) AS big, 'short' AS small")
  await page.getByTestId('engine-run').click()
  const big = result(page).locator('tr[data-row="0"] td[data-column="big"]')
  await expect(big).toHaveAttribute('data-cut', 'true')
  await expect(big).toHaveAttribute('title', /Only the beginning/)
  await expect(result(page).locator('tr[data-row="0"] td[data-column="small"]')).not.toHaveAttribute(
    'data-cut',
    'true',
  )
})

test('the tree shows the server headings with their counts, and a menu of what the engine has a form for', async ({
  page,
}) => {
  await login(page)
  await page.goto(shop)
  const tree = page.locator('#bma_engine_tree')
  await tree.locator('[data-kind="schema"][data-name="shop"] button').first().click()
  // the counts are of the whole schema, before anything under a heading is loaded
  await expect(tree.locator('[data-group="function"]')).toContainText('3')
  await expect(tree.locator('[data-group="sequence"]')).toContainText('4')
  await expect(tree.locator('[data-group="sequence"]')).toHaveAttribute('aria-expanded', 'false')
  await expect(tree.locator('[data-kind="sequence"]')).toHaveCount(0)

  // a heading under which something can be made offers it
  await tree.locator('[data-group="sequence"]').click({ button: 'right' })
  const list = page.getByTestId('engine-node-menu-list')
  await expect(list.locator('[data-action="create"]')).toBeVisible()
  await list.locator('[data-action="create"]').click()
  const form = page.getByTestId('object-editor')
  await expect(form).toHaveAttribute('data-kind', 'sequence')
  await page.keyboard.press('Escape')

  // an object is dropped from its row
  await tree.locator('[data-group="sequence"] button').first().click()
  const node = tree.locator('[data-kind="sequence"][data-name="counter_seq"]')
  await expect(node).toBeVisible()
  await node.hover()
  await node.getByTestId('engine-node-menu').click()
  await expect(list.locator('[data-action="alter"]')).toBeVisible()
  await list.locator('[data-action="drop"]').click()
  const drop = page.getByTestId('drop-dialog')
  await expect(page.getByTestId('drop-name')).toHaveText('counter_seq')
  await expect(drop).toContainText('DROP SEQUENCE "shop"."counter_seq"')
  await page.getByTestId('drop-go').click()
  await expect(drop).toHaveCount(0)
  // the level the object was in is read again: the row is gone and the heading counts one less,
  // and what was open stays open
  await expect(node).toHaveCount(0)
  await expect(tree.locator('[data-group="sequence"]')).toContainText('3')
  await expect(tree.locator('[data-kind="schema"][data-name="shop"]')).toHaveAttribute(
    'aria-expanded',
    'true',
  )
  await expect(tree.locator('[data-group="sequence"]')).toHaveAttribute('aria-expanded', 'true')
  await expect(tree.locator('[data-kind="sequence"]')).toHaveCount(3)
  expect(await scalar(page, "SELECT count(*)::text FROM pg_class WHERE relname = 'counter_seq'", DB)).toBe(
    '0',
  )
})

test('an import leaves a column of the file out and passes over rows that are already there', async ({
  page,
}) => {
  await login(page)
  await runSql(page, 'CREATE TABLE shop.codes (code text PRIMARY KEY, label text, n integer)', DB)
  await runSql(page, "INSERT INTO shop.codes VALUES ('a', 'kept', 1)", DB)
  await page.goto(`${shop}/t/codes`)
  await page.locator('#topmenu [data-tab="import"]').click()
  await page.getByTestId('import-source').locator('[data-pill="text"]').click()
  await page.getByTestId('import-text').fill('code,remark,label\na,ignored,changed\nb,ignored,new\n')
  const preview = page.getByTestId('import-preview-table')
  await expect(preview.locator('[data-map="0"]')).toHaveValue('code')
  // a column the table has no column for is left out, and the import is still offered
  await expect(preview.locator('[data-map="1"]')).toHaveValue('')
  await expect(preview.locator('[data-map="2"]')).toHaveValue('label')
  await expect(page.getByTestId('import-mapping-problem')).toHaveCount(0)
  await expect(page.getByTestId('import-go')).toBeEnabled()

  // without the switch the row that is there stops the import
  await page.getByTestId('import-go').click()
  await expect(page.getByTestId('engine-import').getByTestId('engine-error')).toContainText('23505')
  expect(await scalar(page, 'SELECT count(*)::text FROM shop.codes', DB)).toBe('1')

  await page.getByTestId('import-skip-existing').check()
  await page.getByTestId('import-go').click()
  await expect(page.getByTestId('import-done')).toHaveAttribute('data-records', '1')
  await expect(page.getByTestId('import-done')).toHaveAttribute('data-skipped', '1')
  await expect(page.getByTestId('import-skipped')).toContainText('1')
  expect(
    await rows(page, "SELECT code, label, coalesce(n::text, 'NULL') FROM shop.codes ORDER BY code", DB),
  ).toEqual([
    ['a', 'kept', '1'],
    ['b', 'new', 'NULL'],
  ])
})

test('a role that may not make roles is not offered it and is told so; what it may do stays', async ({
  page,
}) => {
  await login(page, PG.plainUser, PG.plainPassword)
  await page.goto('/s/1/privileges')
  // the server names what the engine has a form for and this role may not do
  const hint = page.getByTestId('accounts-withheld')
  await expect(hint).toBeVisible()
  await expect(hint).toHaveAttribute('data-kinds', /create-role/)
  await expect(hint).toHaveAttribute('data-kinds', /drop-roles/)
  await expect(page.getByTestId('accounts-create')).toHaveCount(0)
  await expect(page.locator('tr[data-account] [data-action="drop"]')).toHaveCount(0)
  // its own password is its own to change
  await expect(page.getByTestId('accounts-own-password')).toBeVisible()

  // the superuser is told nothing and offered everything
  await page.context().clearCookies()
  await login(page)
  await page.goto('/s/1/privileges')
  await expect(page.getByTestId('accounts-create')).toBeVisible()
  await expect(page.getByTestId('accounts-withheld')).toHaveCount(0)
})

test('reassign owned and drop owned act in the database chosen on the role page', async ({ page }) => {
  await login(page)
  const role = `bma_owner_${process.pid}`
  await runSql(page, `CREATE ROLE ${role}`)
  try {
    await runSql(
      page,
      `CREATE TABLE shop.owned_here (id integer); ALTER TABLE shop.owned_here OWNER TO ${role}`,
      DB,
    )
    await page.goto(`/s/1/privileges/account/${role}`)
    const owned = page.getByTestId('account-owned')
    // what the role owns is per database: the one chosen for its grants is where the change runs
    await page.getByTestId('account-grants-database').selectOption(DB)
    await expect(owned.getByTestId('owned-database')).toHaveAttribute('data-database', DB)
    await owned.getByTestId('owned-to').selectOption(PG.user)
    await owned.getByTestId('owned-reassign').click()
    const dialog = page.getByTestId('change-dialog')
    await expect(dialog).toContainText(`REASSIGN OWNED BY "${role}" TO "${PG.user}"`)
    await page.getByTestId('change-go').click()
    await expect(dialog).toHaveCount(0)
    expect(
      await scalar(
        page,
        "SELECT pg_get_userbyid(relowner)::text FROM pg_class WHERE relname = 'owned_here'",
        DB,
      ),
    ).toBe(PG.user)
  } finally {
    await runSql(page, `DROP ROLE IF EXISTS ${role}`)
  }
})
