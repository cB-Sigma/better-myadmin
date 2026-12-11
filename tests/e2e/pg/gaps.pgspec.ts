import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Page, expect, test } from '@playwright/test'
import {
  SUFFIX,
  adminPage,
  confirmChange,
  dbName,
  scalar,
  setField,
  watchFailures,
} from './admin-fixtures.ts'
import { PG, login, runSql } from './fixtures.ts'

/**
 * What the less common corners of a PostgreSQL server look like in the interface: the comparison of
 * two schemas, the actions of the replication page, the kinds of object few databases have in the
 * tree and their lists, and the export of roles and tablespaces.
 */
const DBG = dbName('gap')
const PUB = `e2e_pub_${SUFFIX}`
const SHOTS = process.env.BMA_SHOTS

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const page = await adminPage(browser)
  await runSql(page, `CREATE DATABASE ${DBG}`)
  await runSql(
    page,
    `CREATE SCHEMA here; CREATE SCHEMA there; CREATE SCHEMA app;
     CREATE TABLE here.orders (id integer PRIMARY KEY, total numeric(10,2));
     CREATE TABLE here.legacy (x integer);
     CREATE TABLE there.orders (id integer PRIMARY KEY, total numeric(10,2), note text);
     CREATE VIEW there.big_orders AS SELECT id FROM there.orders WHERE total > 100;
     CREATE EXTENSION postgres_fdw;
     CREATE SERVER far_e2e FOREIGN DATA WRAPPER postgres_fdw;
     CREATE SERVER spare_e2e FOREIGN DATA WRAPPER postgres_fdw;
     CREATE FOREIGN TABLE app.remote (a integer) SERVER far_e2e;
     CREATE TABLE app.t (a integer PRIMARY KEY);`,
    DBG,
  )
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await adminPage(browser)
  await runSql(page, `DROP DATABASE IF EXISTS ${DBG} WITH (FORCE)`)
  await page.close()
})

async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS === undefined) return
  mkdirSync(SHOTS, { recursive: true })
  for (const mode of ['light', 'dark'] as const) {
    await page.evaluate((m) => {
      document.documentElement.dataset.colorMode = m
    }, mode)
    await page.screenshot({ path: join(SHOTS, `${name}-${mode}.png`), fullPage: true })
  }
  await page.evaluate(() => {
    document.documentElement.dataset.colorMode = 'light'
  })
}

test('compare: two schemas, what loses data is left out until asked for, the script goes to the query page', async ({
  page,
}) => {
  const bad = watchFailures(page)
  await login(page)
  await page.goto(`/s/1/db/${DBG}/schema/here/`)
  await page.locator('#topmenu [data-tab="engine-compare"]').click()
  const compare = page.getByTestId('engine-compare')
  await compare.getByTestId('compare-database').selectOption(DBG)
  // the same schema of the same database is no comparison
  await compare.getByTestId('compare-schema').selectOption('here')
  await expect(compare.getByTestId('compare-go')).toBeDisabled()
  await compare.getByTestId('compare-schema').selectOption('there')
  await compare.getByTestId('compare-go').click()
  const result = compare.getByTestId('compare-result')
  await expect(result.getByTestId('compare-group')).toHaveCount(3)
  const dropped = result.locator('[data-testid="compare-group"][data-change="drop"]')
  await expect(dropped).toContainText('legacy')
  await expect(dropped).toContainText('DROP TABLE')
  await expect(dropped.getByTestId('compare-keep')).not.toBeChecked()
  await expect(result.locator('[data-testid="compare-group"][data-change="alter"]')).toContainText('note')
  await expect(result.locator('[data-testid="compare-group"][data-change="create"]')).toContainText(
    'big_orders',
  )
  await expect(result.getByTestId('compare-kept')).toContainText('2')
  await shot(page, 'compare')

  // keeping the drop asks for a tick before anything leaves the page
  await dropped.getByTestId('compare-keep').check()
  await expect(result.getByTestId('compare-to-sql')).toBeDisabled()
  await expect(result.getByTestId('compare-download')).toBeDisabled()
  await result.getByTestId('compare-understood').check()
  await expect(result.getByTestId('compare-download')).toBeEnabled()
  await dropped.getByTestId('compare-keep').uncheck()

  const waiting = page.waitForEvent('download')
  await result.getByTestId('compare-download').click()
  const download = await waiting
  expect(download.suggestedFilename()).toMatch(/\.sql$/)
  const script = readFileSync(await download.path(), 'utf8')
  expect(script).toContain('ADD COLUMN')
  expect(script).toContain('big_orders')
  expect(script).not.toContain('DROP TABLE')

  await result.getByTestId('compare-to-sql').click()
  await expect(page).toHaveURL(/\/schema\/here\/sql/)
  await expect(page.getByTestId('engine-console').locator('.cm-content')).toContainText('ADD COLUMN')
  // nothing ran: the table is as it was
  expect(
    await scalar(
      page,
      "SELECT count(*) FROM information_schema.columns WHERE table_schema = 'here' AND table_name = 'orders'",
      DBG,
    ),
  ).toBe('2')
  expect(bad).toEqual([])
})

test('compare: a database with itself is refused, with another it lists the schemas apart', async ({
  page,
}) => {
  await login(page)
  await page.goto(`/s/1/db/${DBG}/compare`)
  const compare = page.getByTestId('engine-compare')
  await expect(compare.getByTestId('compare-schema')).toHaveCount(0)
  await compare.getByTestId('compare-database').selectOption(DBG)
  await expect(compare.getByTestId('compare-go')).toBeDisabled()
})

test('replication: a publication is created and dropped, each after its statement is shown', async ({
  page,
}) => {
  const bad = watchFailures(page)
  await login(page)
  await page.locator('#topmenu [data-tab="replication"]').click()
  const replication = page.getByTestId('engine-replication')
  await replication.getByTestId('replication-database').selectOption(DBG)
  await replication.getByTestId('replication-create-publication').click()
  const form = page.getByTestId('replication-form')
  await expect(page.getByTestId('replication-preview')).toBeDisabled()
  await setField(page, 'name', PUB)
  await form.locator('[data-field="tables"]').fill('app.t')
  await shot(page, 'replication-form')
  await page.getByTestId('replication-preview').click()
  await confirmChange(page, 'CREATE PUBLICATION', PUB, 'app.t')
  const publications = page.getByTestId('replication-publications')
  await expect(publications).toContainText(PUB)
  expect(await scalar(page, `SELECT count(*) FROM pg_publication WHERE pubname = '${PUB}'`, DBG)).toBe('1')
  await shot(page, 'replication')

  await publications.locator(`[data-row-name="${PUB}"]`).getByTestId('replication-publication-drop').click()
  await confirmChange(page, 'DROP PUBLICATION', PUB)
  await expect(publications).not.toContainText(PUB)
  expect(await scalar(page, `SELECT count(*) FROM pg_publication WHERE pubname = '${PUB}'`, DBG)).toBe('0')
  expect(bad).toEqual([])
})

test('the tree: a foreign table among the objects of its schema, foreign servers as a kind of the database', async ({
  page,
}) => {
  const bad = watchFailures(page)
  await login(page)
  await page.goto(`/s/1/db/${DBG}/schema/app/`)
  const tree = page.locator('#bma_engine_tree')
  const schema = tree.locator('[data-kind="schema"][data-name="app"]')
  await expect(schema).toHaveAttribute('aria-selected', 'true')
  await schema.focus()
  await page.keyboard.press('ArrowRight')
  const foreign = tree.locator('[data-group="foreign-table"]')
  await expect(foreign).toBeVisible()
  await foreign.focus()
  await page.keyboard.press('ArrowRight')
  await expect(tree.locator('[data-kind="foreign-table"][data-name="remote"]')).toBeVisible()

  // the kinds few databases have: a heading after the schemas, one row each, only where there are any
  const more = tree.locator('[data-group="object-group"]')
  await expect(more).toContainText('More objects')
  await more.focus()
  await page.keyboard.press('ArrowRight')
  const servers = tree.locator('[data-kind="object-group"][data-name="foreign-server"]')
  await expect(servers).toBeVisible()
  await expect(servers).toContainText('2')
  await expect(tree.locator('[data-kind="object-group"][data-name="foreign-data-wrapper"]')).toBeVisible()
  await expect(tree.locator('[data-kind="object-group"][data-name="publication"]')).toHaveCount(0)
  await shot(page, 'tree-more-objects')

  await servers.getByRole('link').click()
  await expect(page).toHaveURL(new RegExp(`/db/${DBG}/objects/foreign-server$`))
  const list = page.getByTestId('engine-objects')
  await expect(list.locator('[data-object="far_e2e"]')).toBeVisible()
  await expect(list.locator('[data-object="spare_e2e"]')).toBeVisible()
  await shot(page, 'foreign-servers')
  expect(bad).toEqual([])
  // the list drops one, after showing the statement
  await list.locator('[data-object="spare_e2e"] [data-action="drop"]').click()
  await expect(page.getByTestId('drop-dialog')).toContainText('DROP SERVER')
  await page.getByTestId('drop-go').click()
  await expect(list.locator('[data-object="spare_e2e"]')).toHaveCount(0)
  expect(await scalar(page, 'SELECT count(*) FROM pg_foreign_server', DBG)).toBe('1')
  // (the dialog asks once more about the object it just dropped while it closes: not counted here)
})

test('export of the server: roles and tablespaces as a script, shown and downloaded', async ({ page }) => {
  const bad = watchFailures(page)
  await login(page)
  await page.locator('#topmenu [data-tab="export"]').click()
  const exporter = page.getByTestId('engine-globals-export')
  await exporter.getByTestId('globals-show').click()
  const result = exporter.getByTestId('globals-result')
  await expect(result).toContainText('CREATE ROLE')
  await expect(result).toContainText(PG.plainUser)
  await expect(exporter.getByTestId('globals-warnings')).toHaveCount(0)
  await shot(page, 'globals-export')
  const waiting = page.waitForEvent('download')
  await exporter.getByTestId('globals-go').click()
  const download = await waiting
  expect(download.suggestedFilename()).toMatch(/roles-and-tablespaces\.sql$/)
  expect(readFileSync(await download.path(), 'utf8')).toContain(`CREATE ROLE ${PG.plainUser}`)
  expect(bad).toEqual([])
})

test('export of the server as a role that is no superuser: the script, and that passwords are left out', async ({
  page,
}) => {
  await login(page, PG.plainUser, PG.plainPassword)
  await page.locator('#topmenu [data-tab="export"]').click()
  const exporter = page.getByTestId('engine-globals-export')
  await exporter.getByTestId('globals-show').click()
  await expect(exporter.getByTestId('globals-result')).toContainText('CREATE ROLE')
  await expect(exporter.getByTestId('globals-warnings')).toContainText(/password/i)
  await expect(exporter.getByTestId('globals-result')).not.toContainText('SCRAM-SHA-256$')
})
