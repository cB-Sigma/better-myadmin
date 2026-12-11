import { type Page, expect, test } from '@playwright/test'
import { DB as BASE_DB, E2E_PORT, FIXTURE, PG, login, runSql } from './fixtures.ts'

/**
 * Follow-ups on the PostgreSQL pages against a real server: the query page after its session was
 * ended from outside, the Execute form's empty string, NULL and default, and the Recent and
 * Favorites lists above the tree.
 */
const DB = `${BASE_DB}_f`
const shop = `/s/1/db/${DB}/schema/shop`
const enc = encodeURIComponent
const result = (page: Page) => page.getByTestId('engine-result-grid-table')
const resultCell = (page: Page, row: number, column: string) =>
  result(page).locator(`tr[data-row="${row}"] td[data-column="${column}"]`)

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage({ baseURL: `http://127.0.0.1:${E2E_PORT}` })
  await login(page)
  await runSql(page, `CREATE DATABASE ${DB}`)
  await runSql(
    page,
    `${FIXTURE(PG.plainUser)}
CREATE FUNCTION shop.greet(who text, n integer, sep text DEFAULT ', ') RETURNS text LANGUAGE sql
  AS $$ select '[' || who || ']' || sep || n $$;
CREATE TABLE shop.gone_soon (id integer PRIMARY KEY);`,
    DB,
  )
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await browser.newPage({ baseURL: `http://127.0.0.1:${E2E_PORT}` })
  await login(page)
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
const run = (page: Page) => page.getByTestId('engine-run').click()

test('the query page says when its session was ended, and goes on with a new one', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/sql`)
  await typeQuery(page, 'BEGIN; CREATE TEMP TABLE bma_lost_probe (i integer); SELECT pg_backend_pid() AS pid')
  await run(page)
  const tx = page.getByTestId('engine-transaction')
  await expect(tx).toHaveAttribute('data-state', 'open')
  const pid = Number(await resultCell(page, 0, 'pid').innerText())
  expect(pid).toBeGreaterThan(0)
  await expect(page.getByTestId('engine-session-lost')).toHaveCount(0)

  // somebody ends the session (Activity → Kill, a restart of the server)
  await runSql(page, `SELECT pg_terminate_backend(${pid})`, DB)

  await typeQuery(page, 'SELECT 1 AS one')
  await run(page)
  const lost = page.getByTestId('engine-session-lost')
  await expect(lost).toBeVisible()
  await expect(lost).toHaveAttribute('data-transaction', 'lost')
  await expect(lost).toContainText('The open transaction was rolled back')
  // nothing is open any more: no Commit or Rollback is offered for a transaction that is gone
  await expect(tx).toHaveAttribute('data-state', 'idle')
  await expect(page.getByTestId('engine-commit')).toHaveCount(0)
  await expect(page.getByTestId('engine-rollback')).toHaveCount(0)

  // the next run has a new session: the notice goes, the temporary table is not there
  await run(page)
  await expect(lost).toHaveCount(0)
  await expect(resultCell(page, 0, 'one')).toHaveText('1')
  await typeQuery(page, "SELECT to_regclass('pg_temp.bma_lost_probe') IS NULL AS gone")
  await run(page)
  await expect(resultCell(page, 0, 'gone')).toHaveText(/^(t|true)$/)
  await expect(tx).toHaveAttribute('data-state', 'idle')
})

test('the Execute form: nothing typed, the empty string, NULL and a default are four things', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${shop}/o/function/${enc('greet(who text, n integer, sep text)')}`)
  const form = page.getByTestId('engine-call-form')
  const modes = form.getByTestId('engine-call-mode')
  const values = form.getByTestId('engine-call-value')
  const statement = page.getByTestId('engine-call-statement')
  await expect(modes).toHaveCount(3)
  // the argument with a default starts left out; only it offers that choice
  await expect(modes.nth(0)).toHaveValue('value')
  await expect(modes.nth(2)).toHaveValue('default')
  await expect(modes.nth(0).locator('option[value="default"]')).toHaveCount(0)
  await expect(modes.nth(2).locator('option[value="default"]')).toHaveCount(1)

  // nothing typed is not a value: the form says so and offers no statement to open
  await expect(form.getByTestId('engine-call-problem')).toHaveCount(2)
  await expect(form.getByTestId('engine-call-open')).toHaveCount(0)
  await expect(form.getByTestId('engine-call-open-disabled')).toBeVisible()
  await expect(statement).not.toContainText("''")

  await modes.nth(0).selectOption('empty')
  await values.nth(1).fill('2')
  await expect(form.getByTestId('engine-call-problem')).toHaveCount(0)
  await expect(statement).toContainText(`SELECT * FROM "shop"."greet"(''::text, '2'::integer);`)

  await page.getByTestId('engine-call-open').click()
  await expect(page).toHaveURL(new RegExp(`${shop}/sql\\?sql=`))
  await run(page)
  await expect(resultCell(page, 0, 'greet')).toHaveText('[], 2')

  // NULL is passed as NULL, and a default given a value is passed by its place
  await page.goto(`${shop}/o/function/${enc('greet(who text, n integer, sep text)')}`)
  await modes.nth(0).selectOption('null')
  await values.nth(1).fill('3')
  await modes.nth(2).selectOption('empty')
  await expect(statement).toContainText(`"greet"(NULL::text, '3'::integer, ''::text);`)
  await modes.nth(2).selectOption('value')
  await expect(form.getByTestId('engine-call-problem')).toHaveCount(1)
  await values.nth(2).fill(' - ')
  await modes.nth(0).selectOption('value')
  await values.nth(0).fill('x')
  await expect(statement).toContainText(`"greet"('x'::text, '3'::integer, ' - '::text);`)
  await page.getByTestId('engine-call-open').click()
  await run(page)
  await expect(resultCell(page, 0, 'greet')).toHaveText('[x] - 3')
})

test('Recent and Favorites above the tree: visited tables, a star, and a table that is gone', async ({
  page,
}) => {
  await login(page)
  const warp = page.getByTestId('engine-quick-warp')
  // nothing was visited from this browser yet
  await expect(warp).toHaveCount(0)

  await page.goto(`${shop}/t/customers/browse`)
  await expect(page.getByTestId('engine-browse')).toBeVisible()
  await expect(warp.getByRole('button', { name: 'Recent' })).toBeVisible()
  await expect(warp.getByRole('button', { name: 'Favorites' })).toHaveCount(0)
  await page.goto(`${shop}/t/gone_soon/structure`)
  await expect(page.getByTestId('engine-structure')).toBeVisible()
  await expect(page.locator('#server-breadcrumb')).toContainText('gone_soon')
  await page.goto(`${shop}/t/orders/structure`)
  await expect(page.locator('#server-breadcrumb')).toContainText('orders')
  await expect(page.getByTestId('engine-structure')).toBeVisible()

  // newest first; a click opens the table
  await warp.getByRole('button', { name: 'Recent' }).click()
  const recent = page.locator('#recentTableList a')
  await expect(recent).toHaveText([`${DB}.shop.orders`, `${DB}.shop.gone_soon`, `${DB}.shop.customers`])
  await recent.nth(2).click()
  await expect(page).toHaveURL(new RegExp(`${shop}/t/customers(/|$)`))
  await expect(page.getByTestId('engine-browse')).toBeVisible()

  // the star of a table in the schema's list
  await page.goto(`${shop}/structure`)
  const star = (name: string) =>
    page.locator(`[data-testid="engine-object-list"] tr[data-name="${name}"] [data-testid="engine-favorite"]`)
  await expect(star('orders')).toHaveAttribute('aria-pressed', 'false')
  await star('orders').click()
  await expect(star('orders')).toHaveAttribute('aria-pressed', 'true')
  await star('events').click()
  await warp.getByRole('button', { name: 'Favorites' }).click()
  const favorites = page.locator('#favoriteTableList a')
  await expect(favorites).toHaveText([`${DB}.shop.events`, `${DB}.shop.orders`])
  // taken out from the list: the star in the page follows
  await page.locator('#favoriteTableList .favorite_table_anchor').first().click()
  await expect(favorites).toHaveText([`${DB}.shop.orders`])
  await page.keyboard.press('Escape')
  await expect(star('events')).toHaveAttribute('aria-pressed', 'false')

  // the lists are this browser's and survive a reload
  await page.reload()
  await expect(star('orders')).toHaveAttribute('aria-pressed', 'true')
  await warp.getByRole('button', { name: 'Favorites' }).click()
  await page.locator('#favoriteTableList a').click()
  await expect(page).toHaveURL(new RegExp(`${shop}/t/orders(/|$)`))

  // a table that was dropped leaves the lists when its page is asked for
  await runSql(page, 'DROP TABLE shop.gone_soon', DB)
  await page.goto(`${shop}/t/gone_soon/structure`)
  // the page says what is missing by the name of a table, whatever kinds were asked for
  await expect(page.locator('body')).toContainText('There is no table "shop"."gone_soon"')
  await warp.getByRole('button', { name: 'Recent' }).click()
  await expect(page.locator('#recentTableList a').filter({ hasText: 'gone_soon' })).toHaveCount(0)
  await expect(page.locator('#recentTableList a').first()).toHaveText(`${DB}.shop.orders`)
})
