import { readFile } from 'node:fs/promises'
import { type Page, expect, test } from '@playwright/test'
import { DB as BASE_DB, E2E_PORT, FIXTURE, FIXTURE_MORE, PG, login, runSql } from './fixtures.ts'

/**
 * The second slice of the PostgreSQL pages against a real server: paged and re-ordered query
 * results with export, copy and in-place refresh; the query history; the pages of sequences,
 * functions, procedures and types; the Structure page's triggers, partitions and inheritance;
 * object search and the table Search tab; the breadcrumb, the tree's keys and clean addresses.
 */
const DB = `${BASE_DB}_b`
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
  await runSql(page, FIXTURE(PG.plainUser) + FIXTURE_MORE, DB)
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await browser.newPage({ baseURL: `http://127.0.0.1:${E2E_PORT}` })
  await login(page)
  await runSql(page, `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
  await page.close()
})

function watchFailures(page: Page): string[] {
  const bad: string[] = []
  page.on('response', (r) => {
    if (r.status() >= 400) bad.push(`${r.status()} ${r.url()}`)
  })
  page.on('pageerror', (e) => bad.push(String(e)))
  return bad
}

async function typeQuery(page: Page, text: string) {
  const editor = page.getByTestId('engine-console').locator('.cm-content')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  await page.keyboard.insertText(text)
}
const run = (page: Page) => page.getByTestId('engine-run').click()

test('query results: pages, order and a row count come from the server', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/sql`)
  await typeQuery(page, "select g as n, 'row ' || g as label from generate_series(1, 600) g")
  await run(page)
  const count = page.getByTestId('engine-result-count')
  await expect(count).toHaveText('Rows 1 – 250')
  await expect(result(page).locator('tr[data-row]')).toHaveCount(250)

  await page.getByTestId('engine-result-next').click()
  await expect(count).toHaveText('Rows 251 – 500')
  await expect(resultCell(page, 0, 'n')).toHaveText('251')
  await page.getByTestId('engine-result-next').click()
  await expect(count).toHaveText('Rows 501 – 600')
  await expect(page.getByTestId('engine-result-next')).toBeDisabled()
  await page.getByTestId('engine-result-prev').click()
  await expect(count).toHaveText('Rows 251 – 500')

  // the order is the server's: the largest of all 600 comes first, not the largest of a page
  await result(page).locator('thead th[data-column="n"] button').click()
  await expect(count).toHaveText('Rows 1 – 250')
  await expect(resultCell(page, 0, 'n')).toHaveText('1')
  await result(page).locator('thead th[data-column="n"] button').click()
  await expect(resultCell(page, 0, 'n')).toHaveText('600')
  await expect(result(page).locator('thead th[data-column="n"]')).toHaveAttribute('aria-sort', 'descending')

  await page.getByTestId('engine-result-limit').selectOption('25')
  await expect(count).toHaveText('Rows 1 – 25')
  await expect(resultCell(page, 24, 'n')).toHaveText('576')
  await page.getByTestId('engine-result-count-all').click()
  await expect(page.getByTestId('engine-result-total')).toHaveText('of 600')

  // a result that fits has no pager, a statement that writes is never sent again
  await typeQuery(page, 'select n, what from events order by n')
  await run(page)
  await expect(count).toHaveText('3 rows')
  await expect(page.getByTestId('engine-result-next')).toHaveCount(0)
  await typeQuery(page, "insert into events (what, n) values ('made', 9) returning n, what")
  await run(page)
  await expect(count).toHaveText('1 row')
  await expect(page.getByTestId('engine-result-limit')).toHaveCount(0)
  await expect(result(page).locator('thead th[data-column="n"] button')).toHaveCount(0)
})

test('query results: saved as CSV and JSON, this page or all rows; rows and cells are copied', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await login(page)
  await page.goto(`${shop}/sql`)
  await typeQuery(
    page,
    'select g as n, case when g % 2 = 0 then \'a, "b"\' end as label from generate_series(1, 300) g',
  )
  await run(page)
  await expect(page.getByTestId('engine-result-count')).toHaveText('Rows 1 – 250')
  const menu = page.getByTestId('engine-result-export')
  // this page is written by the browser; the whole result is the server's export of the query
  await expect(menu.locator('option[value="csv:page"]')).toHaveText('CSV — this page')
  await expect(menu.locator('option[value="json:page"]')).toHaveText('JSON — this page')
  await expect(menu.locator('option[value="csv:server"]')).toHaveText(
    'CSV — export this result (the server runs the query again)',
  )
  await expect(menu.locator('option[value="json:server"]')).toHaveCount(1)
  await expect(menu.locator('option[value$=":all"]')).toHaveCount(0)

  const save = async (choice: string) => {
    const download = page.waitForEvent('download')
    await menu.selectOption(choice)
    const d = await download
    return { name: d.suggestedFilename(), text: await readFile(await d.path(), 'utf8') }
  }
  const pageCsv = await save('csv:page')
  expect(pageCsv.name).toMatch(/^result-\d{8}-\d{6}\.csv$/)
  const lines = pageCsv.text.split('\r\n')
  expect(lines[0]).toBe('n,label')
  // NULL is an empty field; a value with a comma and quotes is quoted
  expect(lines[1]).toBe('1,')
  expect(lines[2]).toBe('2,"a, ""b"""')
  expect(lines).toHaveLength(252)

  const allCsv = (await save('csv:server')).text.trim().split(/\r?\n/)
  expect(allCsv).toHaveLength(301)
  expect(allCsv[0]).toBe('n,label')
  expect(allCsv[300]).toBe('300,"a, ""b"""')
  const allJson = JSON.parse((await save('json:server')).text) as { n: number; label: string | null }[]
  expect(allJson).toHaveLength(300)
  expect(allJson[0]).toEqual({ n: 1, label: null })
  expect(allJson[299]).toEqual({ n: 300, label: 'a, "b"' })
  expect(JSON.parse((await save('json:page')).text)).toHaveLength(250)

  await page.getByTestId('engine-result-limit').selectOption('25')
  await expect(page.getByTestId('engine-result-count')).toHaveText('Rows 1 – 25')
  await page.getByTestId('engine-result-copy').click()
  const copied = await page.evaluate(() => navigator.clipboard.readText())
  expect(copied.split('\n')).toHaveLength(26)
  expect(copied.split('\n').slice(0, 3)).toEqual(['n\tlabel', '1\tNULL', '2\ta, "b"'])

  await resultCell(page, 1, 'label').click()
  await page.keyboard.press('ControlOrMeta+c')
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('a, "b"')
})

test('query results: saved edits are put in place from what the server stored', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/sql`)
  await typeQuery(page, 'select id, name, email from customers order by id')
  await run(page)
  await page.getByTestId('engine-result-limit').selectOption('25')
  await page.getByTestId('engine-result-next').click()
  const count = page.getByTestId('engine-result-count')
  await expect(count).toHaveText('Rows 26 – 50')
  await expect(resultCell(page, 2, 'id')).toHaveText('28')

  // the whole script is not run again: the page and its place stay
  const executes: string[] = []
  page.on('request', (r) => {
    if (r.url().endsWith('/execute')) executes.push(r.postData() ?? '')
  })
  await resultCell(page, 2, 'name').dblclick()
  await page.getByTestId('engine-cell-editor').locator('textarea, input').first().fill('Stored In Place')
  await page.keyboard.press('Enter')
  await resultCell(page, 4, 'name').dblclick()
  await page.getByTestId('engine-cell-editor').locator('textarea, input').first().fill('')
  await page.keyboard.press('Enter')
  await page.getByTestId('engine-save').click()
  // the second change breaks a CHECK: nothing is stored, the rows stay as they were typed
  await expect(page.getByTestId('engine-row-error')).toContainText('customers_name_check')
  await page.getByRole('button', { name: 'Discard' }).click()
  await expect(page.getByTestId('engine-row-error')).toHaveCount(0)
  await expect(resultCell(page, 2, 'name')).toHaveText('Customer 28')

  await resultCell(page, 2, 'name').dblclick()
  await page.getByTestId('engine-cell-editor').locator('textarea, input').first().fill('Stored In Place')
  await page.keyboard.press('Enter')
  await page.getByTestId('engine-save').click()
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  await expect(resultCell(page, 2, 'name')).toHaveText('Stored In Place')
  await expect(resultCell(page, 2, 'email')).toHaveText('c28@example.org')
  await expect(count).toHaveText('Rows 26 – 50')
  expect(executes).toEqual([])

  // the row is edited again by its (unchanged) identity
  await resultCell(page, 2, 'name').dblclick()
  await page.getByTestId('engine-cell-editor').locator('textarea, input').first().fill('Stored Twice')
  await page.keyboard.press('Enter')
  await page.getByTestId('engine-save').click()
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  await expect(resultCell(page, 2, 'name')).toHaveText('Stored Twice')
  await page.goto(`${shop}/t/customers/browse?pos=25`)
  await expect(
    page.getByTestId('engine-grid-table').locator('tr[data-row="2"] td[data-column="name"]'),
  ).toHaveText('Stored Twice')
})

test('the query history is kept per server and database in this browser', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/sql`)
  const history = page.getByTestId('engine-history')
  await history.locator('summary').click()
  await expect(page.getByTestId('engine-history-empty')).toBeVisible()
  await typeQuery(page, 'select 41 + 1 as answer')
  await run(page)
  await expect(page.getByTestId('engine-result-count')).toHaveText('1 row')
  await typeQuery(page, 'selec nothing')
  await run(page)
  await expect(page.getByTestId('engine-statement').getByTestId('engine-error')).toBeVisible()
  await typeQuery(page, 'select 41 + 1 as answer')
  await run(page)
  const entries = page.getByTestId('engine-history-entry')
  await expect(entries).toHaveCount(2)
  await expect(entries.nth(0)).toContainText('select 41 + 1 as answer')
  await expect(entries.nth(1)).toHaveAttribute('data-failed', 'true')

  // it survives a reload, and another database has its own
  await page.reload()
  await page.getByTestId('engine-history').locator('summary').click()
  await expect(entries).toHaveCount(2)
  await entries.nth(1).click()
  await expect(page.getByTestId('engine-console').locator('.cm-content')).toHaveText('selec nothing')
  await expect(page.getByTestId('engine-results')).toHaveCount(0)
  await page.goto('/s/1/db/postgres/sql')
  await page.getByTestId('engine-history').locator('summary').click()
  await expect(page.getByTestId('engine-history-empty')).toBeVisible()

  await page.goto(`${shop}/t/orders/sql`)
  await page.getByTestId('engine-history').locator('summary').click()
  await expect(entries).toHaveCount(2)
  await page.getByTestId('engine-history-clear').click()
  await expect(page.getByTestId('engine-history-empty')).toBeVisible()
  await page.reload()
  await expect(page.getByTestId('engine-history').locator('summary')).toContainText('(0)')
})

test('a sequence has a page: its facts, its last value without taking one, its definition', async ({
  page,
}) => {
  const bad = watchFailures(page)
  await login(page)
  await page.goto(shop)
  await page.locator('[data-kind-section="sequence"] [data-name="counter_seq"] a').first().click()
  await expect(page).toHaveURL(new RegExp(`${shop}/o/sequence/counter_seq$`))
  const object = page.getByTestId('engine-object')
  await expect(object).toHaveAttribute('data-kind', 'sequence')
  const facts = page.getByTestId('engine-object-facts')
  await expect(page.getByTestId('engine-sequence-last')).toHaveText('none yet')
  await expect(facts.locator('tr', { hasText: 'Increment' })).toContainText('5')
  await expect(facts.locator('tr', { hasText: 'Start' })).toContainText('100')
  await expect(page.getByTestId('engine-object-definition')).toContainText('CREATE SEQUENCE shop.counter_seq')
  await expect(page.getByTestId('engine-object-definition')).toContainText('INCREMENT BY 5')

  await runSql(page, "select nextval('shop.counter_seq')", DB)
  await page.reload()
  await expect(page.getByTestId('engine-sequence-last')).toHaveText('100')
  await page.reload()
  // looking twice did not move it
  await expect(page.getByTestId('engine-sequence-last')).toHaveText('100')

  // a sequence of a column says whose it is; the tree shows where the page is
  await page.goto(`${shop}/o/sequence/orders_id_seq`)
  await expect(facts.locator('tr', { hasText: 'Owned by' })).toContainText('orders.id')
  const node = page.locator('#bma_engine_tree [data-kind="sequence"][data-name="orders_id_seq"]')
  await expect(node).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('#server-breadcrumb [data-kind="sequence"]')).toHaveText(
    'Sequence: orders_id_seq',
  )
  expect(bad).toEqual([])
})

test('functions and procedures: signature, source, definition, and a call written for the query page', async ({
  page,
}) => {
  const bad = watchFailures(page)
  await login(page)
  // overloads are told apart by their arguments
  await page.goto(`${shop}/o/function/${enc('add(a integer, b integer)')}`)
  const facts = page.getByTestId('engine-object-facts')
  await expect(page.getByTestId('engine-object')).toContainText('Adds two integers')
  await expect(facts.locator('tr', { hasText: 'Signature' })).toContainText(
    'add(a integer, b integer) → integer',
  )
  await expect(facts.locator('tr', { hasText: 'Language' })).toContainText('sql')
  await expect(facts.locator('tr', { hasText: 'Volatility' })).toContainText('VOLATILE')
  await expect(page.getByTestId('engine-routine-args').locator('tbody tr')).toHaveCount(2)
  await expect(page.getByTestId('engine-routine-source')).toContainText('select a+b')
  await expect(page.getByTestId('engine-object-definition')).toContainText(
    'CREATE OR REPLACE FUNCTION shop.add(a integer, b integer)',
  )

  const form = page.getByTestId('engine-call-form')
  await form.getByTestId('engine-call-value').nth(0).fill('40')
  await form.getByTestId('engine-call-value').nth(1).fill('2')
  await expect(page.getByTestId('engine-call-statement')).toContainText(
    `SELECT * FROM "shop"."add"('40'::integer, '2'::integer);`,
  )
  await form.getByTestId('engine-call-mode').nth(1).selectOption('null')
  await expect(page.getByTestId('engine-call-statement')).toContainText(`'40'::integer, NULL::integer`)
  await form.getByTestId('engine-call-mode').nth(1).selectOption('value')

  // nothing ran: the statement is in the editor of the query page, to be read and sent
  await page.getByTestId('engine-call-open').click()
  await expect(page).toHaveURL(new RegExp(`${shop}/sql\\?sql=`))
  await expect(page.getByTestId('engine-console').locator('.cm-content')).toHaveText(
    `SELECT * FROM "shop"."add"('40'::integer, '2'::integer);`,
  )
  await expect(page.getByTestId('engine-results')).toHaveCount(0)
  await run(page)
  await expect(resultCell(page, 0, 'add')).toHaveText('42')

  await page.goto(`${shop}/o/function/${enc('add(a numeric, b numeric)')}`)
  await expect(facts.locator('tr', { hasText: 'Signature' })).toContainText('→ numeric')

  // a trigger function has no arguments; PL/pgSQL is shown as stored
  await page.goto(`${shop}/o/function/${enc('touch()')}`)
  await expect(facts.locator('tr', { hasText: 'Language' })).toContainText('plpgsql')
  await expect(page.getByTestId('engine-routine-source')).toContainText('NEW.note := coalesce')

  // a procedure is called, an argument left to its default is left out
  await page.locator('#bma_engine_tree [data-group="procedure"] button').first().click()
  await page.locator('#bma_engine_tree [data-kind="procedure"] a').click()
  await expect(page.getByTestId('engine-object')).toHaveAttribute('data-kind', 'procedure')
  await expect(page.locator('#server-breadcrumb [data-kind="procedure"]')).toContainText(
    'Procedure: archive(',
  )
  await page.getByTestId('engine-call-value').nth(0).fill('2026-01-01')
  await page.getByTestId('engine-call-mode').nth(1).selectOption('default')
  await expect(page.getByTestId('engine-call-statement')).toContainText(
    `CALL "shop"."archive"('2026-01-01'::date);`,
  )
  await page.getByTestId('engine-call-open').click()
  await run(page)
  await expect(resultCell(page, 0, 'moved')).toHaveText('0')
  expect(bad).toEqual([])
})

test('types: enum labels, composite attributes, a domain and a range', async ({ page }) => {
  const bad = watchFailures(page)
  await login(page)
  await page.goto(`${shop}/o/type/mood`)
  await expect(page.getByTestId('engine-type-kind')).toHaveText('enum')
  await expect(page.getByTestId('engine-type-labels').locator('li')).toHaveText(['happy', 'sad', 'ok'])

  await page.goto(`${shop}/o/type/address`)
  await expect(page.getByTestId('engine-type-kind')).toHaveText('composite')
  const attributes = page.getByTestId('engine-type-attributes').locator('tbody tr')
  await expect(attributes).toHaveCount(3)
  await expect(attributes.nth(2)).toContainText('zip')
  await expect(attributes.nth(2)).toContainText('character varying(10)')

  await page.goto(`${shop}/o/type/posint`)
  await expect(page.getByTestId('engine-type-kind')).toHaveText('domain')
  const facts = page.getByTestId('engine-object-facts')
  await expect(facts.locator('tr', { hasText: 'Base type' })).toContainText('integer')
  await expect(facts.locator('tr', { hasText: 'Null' })).toContainText('No')
  await expect(page.getByTestId('engine-type-constraints')).toContainText('VALUE > 0')

  await page.goto(`${shop}/o/type/price_range`)
  await expect(page.getByTestId('engine-type-kind')).toHaveText('range')
  await expect(facts.locator('tr', { hasText: 'Subtype' })).toContainText('numeric')
  await expect(facts.locator('tr', { hasText: 'Multirange type' })).toContainText('price_multirange')
  expect(bad).toEqual([])

  // an object that is not there says so
  await page.goto(`${shop}/o/type/no_such_type`)
  await expect(page.getByTestId('engine-object-missing')).toContainText('Type not found')
  await page.goto(`${shop}/o/sequence/no_such_seq`)
  await expect(page.getByTestId('engine-object-missing')).toContainText('Sequence not found')
})

test('a materialized view: browsed, named for what it is, refreshed through the query page', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${shop}/t/order_totals`)
  await expect(page.getByTestId('engine-grid-table').locator('tr[data-row]')).toHaveCount(25)
  await expect(page.locator('#server-breadcrumb [data-kind="matview"]')).toHaveText(
    'Materialized view: order_totals',
  )
  await page.locator('#topmenu [data-tab="structure"]').click()
  await expect(page.getByTestId('engine-structure')).toHaveAttribute('data-kind', 'matview')
  // PostgreSQL 15 writes the column with its table (orders.customer_id); 16 and later do not.
  await expect(page.getByTestId('engine-native').locator('[data-fact="definition"]')).toContainText(
    /GROUP BY (orders\.)?customer_id/,
  )

  await runSql(page, 'delete from shop.orders where customer_id = 1', DB)
  await page.getByTestId('engine-matview-refresh').click()
  await expect(page.getByTestId('engine-console').locator('.cm-content')).toHaveText(
    'REFRESH MATERIALIZED VIEW "shop"."order_totals";',
  )
  await expect(page.getByTestId('engine-results')).toHaveCount(0)
  await run(page)
  await expect(page.getByTestId('engine-message')).toContainText('REFRESH MATERIALIZED VIEW')
  await typeQuery(page, 'select count(*) as c from order_totals where customer_id = 1')
  await run(page)
  await expect(resultCell(page, 0, 'c')).toHaveText('0')

  await page.goto(`${shop}/t/big_orders`)
  await expect(page.locator('#server-breadcrumb [data-kind="view"]')).toHaveText('View: big_orders')
  await page.goto(`${shop}/t/orders`)
  await expect(page.locator('#server-breadcrumb [data-kind="table"]')).toHaveText('Table: orders')
})

test('structure: triggers, partitions, inheritance, sizes; columns filtered, copied and linked', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const bad = watchFailures(page)
  await login(page)
  await page.goto(`${shop}/t/orders/structure`)
  const trigger = page.getByTestId('engine-triggers').locator('[data-trigger="orders_touch"]')
  await expect(trigger).toContainText('BEFORE INSERT OR UPDATE')
  await expect(trigger).toContainText('Enabled')
  const native = page.getByTestId('engine-native')
  await expect(native.locator('[data-fact="totalBytes"]')).toContainText(/^Total size\s*\d+(\.\d)? (kB|MB)$/)
  await expect(native.locator('[data-fact="owner"]')).toContainText(PG.user)

  const columns = page.getByTestId('engine-columns').locator('tbody tr[data-column]')
  await expect(columns).toHaveCount(7)
  await page.getByTestId('engine-column-filter').fill('ID')
  await expect(columns).toHaveCount(2)
  await page.getByTestId('engine-column-filter').fill('json')
  await expect(columns).toHaveCount(1)
  await expect(page.getByTestId('engine-column-count')).toHaveText('1 of 7 shown')
  await page.getByTestId('engine-column-filter').fill('to')
  await page.getByTestId('engine-copy-columns').click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('customer_id, total')
  await page.getByTestId('engine-column-filter').fill('zzz')
  await expect(page.getByTestId('engine-columns')).toContainText('No matches found')
  await page.getByTestId('engine-column-filter').fill('')

  // the column that points at another table leads there; that table leads back
  await page.getByTestId('engine-column-fk').locator('a').click()
  await expect(page).toHaveURL(new RegExp(`${shop}/t/customers/?$`))
  await page.locator('#topmenu [data-tab="structure"]').click()
  await page
    .getByTestId('engine-structure')
    .locator('section', { hasText: 'Referenced by' })
    .locator('a')
    .click()
  await expect(page).toHaveURL(new RegExp(`${shop}/t/orders/?$`))

  // the trigger's function has a page
  await page.locator('#topmenu [data-tab="structure"]').click()
  await trigger.locator('a').click()
  await expect(page.getByTestId('engine-object')).toHaveAttribute('data-name', 'touch()')

  await page.goto(`${shop}/t/measure/structure`)
  const partitions = page.getByTestId('engine-partitions').locator('tbody tr')
  await expect(partitions).toHaveCount(2)
  await expect(partitions.nth(0)).toContainText("FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')")
  await expect(page.getByTestId('engine-native').locator('[data-fact="partitionKey"]')).toContainText(
    'RANGE (at)',
  )
  await partitions.nth(1).locator('a').click()
  await expect(page).toHaveURL(new RegExp(`${shop}/t/measure_2027/?$`))
  await page.locator('#topmenu [data-tab="structure"]').click()
  await expect(page.getByTestId('engine-native').locator('[data-fact="partitionOf"] a')).toHaveText(
    'shop.measure',
  )
  await expect(page.getByTestId('engine-partitions')).toHaveCount(0)

  await page.goto(`${shop}/t/special_item/structure`)
  await expect(page.getByTestId('engine-inherits')).toContainText('shop.base_item')
  await page.getByTestId('engine-inherits').locator('a').click()
  await page.locator('#topmenu [data-tab="structure"]').click()
  await expect(page.getByTestId('engine-inherited-by')).toContainText('shop.special_item')
  expect(bad).toEqual([])
})

test('search: objects by name and kind, in the address', async ({ page }) => {
  const bad = watchFailures(page)
  await login(page)
  await page.goto(shop)
  await page.locator('#topmenu [data-tab="search"]').click()
  await expect(page.getByTestId('engine-object-search-hint')).toBeVisible()
  await page.getByTestId('engine-object-search-text').fill('or')
  const rows = page.getByTestId('engine-object-search-results').locator('tbody tr')
  await expect(rows.filter({ hasText: 'orders_id_seq' })).toHaveAttribute('data-kind', 'sequence')
  await expect(rows.filter({ hasText: 'order_totals' })).toHaveAttribute('data-kind', 'matview')
  await expect(page).toHaveURL(/search\?q=or$/)
  const all = await rows.count()

  await page.locator('[data-kind-filter="sequence"]').check()
  await expect(page).toHaveURL(/search\?q=or&kinds=sequence$/)
  await expect(rows).toHaveCount(1)
  await page.locator('[data-kind-filter="view"]').check()
  await expect(rows).toHaveCount(2)
  await page.locator('[data-kind-filter="sequence"]').uncheck()
  await page.locator('[data-kind-filter="view"]').uncheck()
  await expect(rows).toHaveCount(all)

  // a match opens the page of what it is
  await rows.filter({ hasText: 'archive(' }).locator('a').first().click()
  await expect(page.getByTestId('engine-object')).toHaveAttribute('data-kind', 'procedure')
  await page.goBack()
  await expect(page.getByTestId('engine-object-search-text')).toHaveValue('or')
  await page.getByTestId('engine-object-search-text').fill('zzzz_nothing')
  await expect(page.getByTestId('engine-object-search')).toContainText('No matches found')

  // the whole database: every schema is searched, and says which
  await page.goto(`/s/1/db/${DB}/search?q=custom`)
  await expect(rows.filter({ hasText: 'customers' }).first()).toContainText(`${DB}.shop`)
  expect(bad).toEqual([])
})

test('search: a table is searched by example and the result is a browse filter', async ({ page }) => {
  const bad = watchFailures(page)
  await login(page)
  await page.goto(`${shop}/t/customers`)
  await page.locator('#topmenu [data-tab="search"]').click()
  const form = page.getByTestId('engine-table-search')
  await expect(form.locator('tbody tr')).toHaveCount(6)
  await expect(page.getByTestId('engine-search-conditions')).toHaveText('Conditions: 0')
  // an enum column offers its values
  await form.locator('tr[data-field="mood"]').getByTestId('engine-search-value').selectOption('happy')
  await form.locator('tr[data-field="id"]').getByTestId('engine-search-op').selectOption({ label: 'BETWEEN' })
  await form.locator('tr[data-field="id"]').getByTestId('engine-search-value').nth(0).fill('1')
  await form.locator('tr[data-field="id"]').getByTestId('engine-search-value').nth(1).fill('30')
  await expect(page.getByTestId('engine-search-conditions')).toHaveText('Conditions: 2')
  await page.getByTestId('engine-search-go').click()
  await expect(page).toHaveURL(/\/t\/customers\/browse\?.*filter=/)
  await expect(page.getByTestId('engine-count')).toContainText('10 rows in total')
  // the filter is the browse page's own: its builder shows the two conditions
  await expect(page.getByTestId('engine-filter').locator('[data-filter-row]')).toHaveCount(2)

  await page.goBack()
  await form.locator('tr[data-field="name"]').getByTestId('engine-search-value').fill('Customer 6%')
  await form.locator('tr[data-field="email"]').getByTestId('engine-search-value').fill('c7@example.org')
  await page.getByTestId('engine-search-match').selectOption('any')
  await page.getByTestId('engine-search-go').click()
  await expect(page.getByTestId('engine-count')).toContainText('3 rows in total')

  // nothing filled in is the whole table
  await page.goto(`${shop}/t/customers/search`)
  await page.getByTestId('engine-search-go').click()
  await expect(page.getByTestId('engine-count')).toContainText('60 rows in total')
  // a view is searched too; a table the role may not read has no Search tab
  await page.goto(`${shop}/t/big_orders/search`)
  await expect(form.locator('tbody tr')).toHaveCount(7)
  expect(bad).toEqual([])
})

test('navigation: the tree by keyboard, clean addresses, empty and missing things say so', async ({
  page,
}) => {
  await login(page)
  // the ported page's search parameters are not written into this server's address
  await page.locator('#topmenu [data-tab]').first().click()
  await expect(page.getByTestId('engine-object-list')).toContainText(DB)
  await expect(page).toHaveURL(/\/s\/1\/databases$/)
  await page.goto('/s/1/databases')
  await expect(page.getByTestId('engine-object-list')).toContainText(DB)
  await expect(page).toHaveURL(/\/s\/1\/databases$/)

  await page.goto(shop)
  const tree = page.locator('#bma_engine_tree')
  const schema = tree.locator('[data-kind="schema"][data-name="shop"]')
  await expect(schema).toHaveAttribute('aria-selected', 'true')
  // the tree is one stop of the Tab order
  await expect(tree.locator('[role="treeitem"][tabindex="0"]')).toHaveCount(1)
  await schema.focus()
  await page.keyboard.press('ArrowRight')
  await expect(schema).toHaveAttribute('aria-expanded', 'true')
  await expect(tree.locator('[data-group="table"]')).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await expect(tree.locator('[data-group="table"]')).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(tree.locator('[data-group="table"]')).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('ArrowRight')
  await expect(tree.locator('[data-kind="table"]').first()).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(tree.locator('[data-group="table"]')).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(tree.locator('[data-group="table"]')).toHaveAttribute('aria-expanded', 'false')
  await page.keyboard.press('End')
  await expect(tree.locator('[role="treeitem"]').last()).toBeFocused()
  await page.keyboard.press('Home')
  await expect(tree.locator('[role="treeitem"]').first()).toBeFocused()
  // Enter follows the link of the item
  await tree.locator('[data-group="sequence"]').focus()
  await page.keyboard.press('ArrowRight')
  // the sequences are asked for when their heading first opens
  await expect(tree.locator('[data-group="sequence"]')).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(new RegExp(`${shop}/o/sequence/`))
  await expect(page.getByTestId('engine-object')).toHaveAttribute('data-kind', 'sequence')

  // an empty schema, a table that is not there
  await page.goto(`/s/1/db/${DB}/schema/empty_one`)
  await expect(page.getByTestId('engine-object-list')).toContainText('Nothing here')
  await page.goto(`${shop}/t/no_such_table`)
  await expect(page.getByTestId('engine-error')).toBeVisible()
})
