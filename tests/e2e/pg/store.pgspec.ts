import { type Page, expect, test } from '@playwright/test'
import { oathTotp } from '../../../apps/server/src/preferences/totp.ts'
import { DB, E2E_PORT, FIXTURE, PG, login, runSql } from './fixtures.ts'

/**
 * What a PostgreSQL server keeps in BetterMyAdmin's own store
 * (docs/architecture/22-configuration-store.md): bookmarks and the query history of a person,
 * the central list of columns, transformations of columns, tracking, and the second factor of a
 * login. Nothing of it is created in the database.
 */
const dbHome = `/s/1/db/${DB}`
const shop = `${dbHome}/schema/shop`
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

async function typeQuery(page: Page, text: string) {
  const editor = page.getByTestId('engine-console').locator('.cm-content')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  await page.keyboard.insertText(text)
}

/** A POST of the API as the logged-in user. */
async function post(page: Page, path: string, data: unknown = {}) {
  const token = (await page.context().cookies()).find((c) => c.name === 'bma_token')?.value ?? ''
  const res = await page.request.post(`/api${path}`, { headers: { 'X-BMA-Token': token }, data })
  return { status: res.status(), json: (await res.json()) as Record<string, unknown> }
}

/** The tab keys the server sends for a page scope. */
async function tabsOf(page: Page, path: { kind: string; name: string }[]): Promise<string[]> {
  const res = await page.request.get(`/api/servers/1/scope?ref=${encodeURIComponent(JSON.stringify(path))}`)
  const body = (await res.json()) as { tabs?: { key: string }[] }
  return (body.tabs ?? []).map((x) => x.key)
}

test('bookmarks: a role that may create nothing saves, runs with a variable, views and deletes', async ({
  page,
}) => {
  await login(page, PG.plainUser, PG.plainPassword)
  await page.goto(`${shop}/sql`)
  const box = page.getByTestId('engine-bookmarks')
  await expect(box).toBeVisible()
  await typeQuery(page, 'select name from customers where id = [VARIABLE]')
  await page.getByTestId('engine-bookmark-label').fill('one customer')
  await page.getByTestId('engine-bookmark-save').click()
  await expect(page.getByText('Bookmark one customer has been created.')).toBeVisible()

  // the card of saved bookmarks appears with it; Submit fills the variable in and runs
  await typeQuery(page, 'select 0')
  await box.locator('#id_bookmark').selectOption({ label: 'one customer' })
  await box.locator('#bookmarkVariable1').fill('7')
  await box.locator('#button_submit_bookmark').click()
  const statement = page.getByTestId('engine-statement')
  await expect(statement).toHaveCount(1)
  await expect(statement).toContainText('Customer 7')
  await expect(page.getByTestId('engine-console').locator('.cm-content')).toContainText('where id = 7')

  // View only puts the statement as saved into the editor and runs nothing
  await page.reload()
  await page.getByTestId('engine-bookmarks').locator('#id_bookmark').selectOption({ label: 'one customer' })
  await page.locator('#radio_bookmark_view').check()
  await page.locator('#button_submit_bookmark').click()
  await expect(page.getByTestId('engine-console').locator('.cm-content')).toContainText('[VARIABLE]')
  await expect(page.getByTestId('engine-statement')).toHaveCount(0)

  // private: the superuser of the same server does not have it
  const other = await page
    .context()
    .browser()
    ?.newContext({ baseURL: `http://127.0.0.1:${E2E_PORT}` })
  if (other === undefined) throw new Error('no browser')
  const theirs = await other.newPage()
  await login(theirs)
  await theirs.goto(`${shop}/sql`)
  await expect(theirs.getByTestId('engine-bookmarks')).toBeVisible()
  await expect(theirs.locator('#id_bookmark')).toHaveCount(0)
  await other.close()

  await page.locator('#radio_bookmark_del').check()
  await page.locator('#button_submit_bookmark').click()
  await expect(page.getByText('The bookmark has been deleted.')).toBeVisible()
  await expect(page.locator('#id_bookmark')).toHaveCount(0)
})

test('the query history of a person is kept on the server and offered in another session', async ({
  page,
}) => {
  const marker = `select 'kept-${Date.now()}' as history_marker`
  await login(page, PG.plainUser, PG.plainPassword)
  await page.goto(`${shop}/sql`)
  await typeQuery(page, marker)
  await page.getByTestId('engine-run').click()
  await expect(page.getByTestId('engine-statement')).toHaveCount(1)

  // a new session: nothing of the first browser's own storage is left
  await page.goto('about:blank')
  await page.context().clearCookies()
  await login(page, PG.plainUser, PG.plainPassword)
  await page.goto(`${shop}/sql`)
  await page.evaluate(() => window.localStorage.clear())
  await page.reload()
  const history = page.getByTestId('engine-server-history')
  await expect(history).toBeVisible()
  await history.locator('summary').click()
  const entry = history.getByTestId('engine-server-history-entry').filter({ hasText: 'history_marker' })
  await expect(entry.first()).toBeVisible()
  await entry.first().click()
  await expect(page.getByTestId('engine-console').locator('.cm-content')).toContainText(marker)
})

test('central columns: from a table and by hand, edited, filtered and removed', async ({ page }) => {
  await login(page)
  // the database has the tab (in the bar, or under More where the bar is full)
  expect(await tabsOf(page, [{ kind: 'database', name: DB }])).toEqual(
    expect.arrayContaining(['central_columns', 'tracking']),
  )
  await page.goto(`${dbHome}/central-columns`)
  const central = page.getByTestId('engine-central-columns')
  await expect(central).toBeVisible()
  await expect(central).toContainText('The central list of columns for the current database is empty.')

  // from the Structure page of a table
  await page.goto(`${shop}/t/customers/structure`)
  const store = page.getByTestId('engine-store-columns')
  await store.locator('summary').click()
  await store.locator('tr[data-column="email"]').getByRole('checkbox').check()
  await store.locator('tr[data-column="joined"]').getByRole('checkbox').check()
  await page.getByTestId('central-of-add').click()
  await expect(page.getByText('Success!')).toBeVisible()

  await page.goto(`${dbHome}/central-columns`)
  const list = page.getByTestId('central-list')
  await expect(list.locator('tbody tr')).toHaveCount(2)
  await expect(list.locator('tr[data-column="email"]')).toContainText('character varying(120)')

  // by hand
  const add = page.getByTestId('central-add')
  await add.locator('input[name="name"]').fill('created_at')
  await add.locator('input[name="type"]').fill('timestamp with time zone')
  await add.locator('input[name="default"]').fill('now()')
  await page.getByTestId('central-add-go').click()
  await expect(list.locator('tr[data-column="created_at"]')).toContainText('now()')
  // the same name again is refused
  await add.locator('input[name="name"]').fill('created_at')
  await add.locator('input[name="type"]').fill('date')
  await page.getByTestId('central-add-go').click()
  await expect(
    page.getByText('Could not add created_at as they already exist in central list!'),
  ).toBeVisible()
  await expect(list.locator('tbody tr')).toHaveCount(3)

  // edit
  await list.locator('tr[data-column="joined"]').getByTestId('central-edit').click()
  const editing = list.locator('tr[data-editing="true"]')
  await editing.locator('input[name="name"]').fill('joined_on')
  await editing.getByRole('button', { name: 'Save' }).click()
  await expect(list.locator('tr[data-column="joined_on"]')).toBeVisible()
  await expect(list.locator('tr[data-column="joined"]')).toHaveCount(0)

  // filter, then delete
  await page.getByTestId('central-filter').fill('mail')
  await expect(list.locator('tbody tr')).toHaveCount(1)
  await page.getByTestId('central-filter').fill('')
  await expect(list.locator('tbody tr')).toHaveCount(3)
  await list.locator('tr[data-column="email"]').getByRole('checkbox').check()
  await list.locator('tr[data-column="joined_on"]').getByRole('checkbox').check()
  await list.locator('tr[data-column="created_at"]').getByRole('checkbox').check()
  await page.getByTestId('central-delete').click()
  await page.locator('#functionConfirmOkButton').click()
  await expect(central).toContainText('The central list of columns for the current database is empty.')
})

test('transformations: a display transformation in the grid, an input transformation on save', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${shop}/t/customers/structure`)
  const store = page.getByTestId('engine-store-columns')
  await store.locator('summary').click()
  const email = store.locator('tr[data-column="email"]')
  await email.getByTestId('tf-display').selectOption('Text_Plain_Link')
  await email.getByTestId('tf-display-options').fill("'https://example.org/u/'")
  await email.getByTestId('tf-save').click()
  await expect(page.getByText('Success!')).toBeVisible()
  const name = store.locator('tr[data-column="name"]')
  await name.getByTestId('tf-input').selectOption('Input/Text_Plain_RegexValidation')
  await name.getByTestId('tf-input-options').fill("'/^[A-Z]/'")
  await name.getByTestId('tf-save').click()
  await expect(name).not.toHaveAttribute('data-changed', 'true')
  // stored: the page shows it again after a reload
  await page.reload()
  await page.getByTestId('engine-store-columns').locator('summary').click()
  await expect(
    page.getByTestId('engine-store-columns').locator('tr[data-column="email"]').getByTestId('tf-display'),
  ).toHaveValue('Text_Plain_Link')

  // the grid shows the address as a link
  await page.goto(`${shop}/t/customers?sort=id`)
  const link = cell(page, 1, 'email').locator('a')
  await expect(link).toHaveAttribute('href', 'https://example.org/u/c2@example.org')
  await expect(link).toHaveText('c2@example.org')
  // the cell still edits as the value it is
  await expect(cell(page, 1, 'name')).toHaveText('Customer 2')

  // a name that does not start with a capital is refused by the input transformation
  await cell(page, 1, 'name').dblclick()
  const editor = page.getByTestId('engine-cell-editor')
  await editor.locator('textarea, input[aria-label="name"]').first().fill('lower case')
  await page.keyboard.press('Enter')
  await page.getByTestId('engine-save').click()
  await expect(page.getByText(/Validation failed for the input string lower case\./)).toBeVisible()
  await page.reload()
  await expect(cell(page, 1, 'name')).toHaveText('Customer 2')

  // taken away again: the grid shows the plain value
  await post(page, `/servers/1/databases/${DB}/schemas/shop/tables/customers/transformations`, {
    column: 'email',
  })
  await post(page, `/servers/1/databases/${DB}/schemas/shop/tables/customers/transformations`, {
    column: 'name',
  })
  await page.reload()
  await expect(cell(page, 1, 'email')).toHaveText('c2@example.org')
  await expect(cell(page, 1, 'email').locator('a')).toHaveCount(0)
})

test('tracking: a version records what the query page runs; report, filter, stop and delete', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${shop}/t/events/tracking`)
  const tracking = page.getByTestId('engine-tracking')
  await expect(tracking).toHaveAttribute('data-tracked', 'false')
  await expect(page.getByTestId('tracking-state')).toContainText('This table is not tracked.')
  await page.getByTestId('tracking-create-go').click()
  await expect(page.getByText('Version 1 was created, tracking for shop.events is active.')).toBeVisible()
  await expect(tracking).toHaveAttribute('data-tracked', 'true')
  await expect(page.getByTestId('tracking-versions').locator('tbody tr')).toHaveCount(1)

  // the query page: a change of rows and a change of the structure
  await page.goto(`${shop}/sql`)
  await typeQuery(
    page,
    "insert into events values ('2026-02-01 09:00', 'tracked', 9); alter table shop.events add column source text; select count(*) from events",
  )
  await page.getByTestId('engine-run').click()
  await expect(page.getByTestId('engine-statement')).toHaveCount(3)

  await page.goto(`${shop}/t/events/tracking`)
  await page.getByTestId('tracking-report-open').click()
  const report = page.getByTestId('tracking-report')
  const entries = report.getByTestId('tracking-entries').locator('tbody tr')
  await expect(entries).toHaveCount(2)
  await expect(entries.nth(0)).toHaveAttribute('data-kind', 'data')
  await expect(entries.nth(0)).toContainText("insert into events values ('2026-02-01 09:00', 'tracked', 9)")
  await expect(entries.nth(0)).toContainText(PG.user)
  await expect(entries.nth(1)).toHaveAttribute('data-operation', 'ALTER TABLE')
  // the table as it was when the version was made
  const snapshot = report.getByTestId('tracking-snapshot')
  await expect(snapshot.locator('tr[data-column="what"]')).toBeVisible()
  await expect(snapshot.locator('tr[data-column="source"]')).toHaveCount(0)
  await expect(report.getByTestId('tracking-definition')).toContainText('CREATE TABLE')

  // filters
  await report.getByTestId('tracking-filter-kind').selectOption('structure')
  await expect(entries).toHaveCount(1)
  await report.getByTestId('tracking-filter-kind').selectOption('both')
  await report.getByTestId('tracking-filter-users').fill('nobody_at_all')
  await expect(report.getByTestId('tracking-empty')).toBeVisible()
  await report.getByTestId('tracking-filter-users').fill('*')
  await expect(entries).toHaveCount(2)

  // the database's list
  await page.goto(`${dbHome}/tracking`)
  const tracked = page.getByTestId('tracked-list').locator('tr[data-table="shop.events"]')
  await expect(tracked).toContainText('active')
  await tracked.getByRole('link').click()
  await expect(page.getByTestId('engine-tracking')).toHaveAttribute('data-tracked', 'true')

  // stopped: nothing more is recorded
  await page.getByTestId('tracking-toggle').click()
  await expect(page.getByTestId('engine-tracking')).toHaveAttribute('data-tracked', 'false')
  await runSql(page, "insert into shop.events (what, n) values ('unseen', 10)", DB)
  await page.getByTestId('tracking-report-open').click()
  await expect(page.getByTestId('tracking-entries').locator('tbody tr')).toHaveCount(2)

  // a version goes with its log
  await page.getByTestId('tracking-delete').click()
  await page.locator('#functionConfirmOkButton').click()
  await expect(page.getByText('Version 1 of shop.events was deleted.')).toBeVisible()
  await expect(page.getByTestId('tracking-state')).toContainText('This table is not tracked.')
  await expect(page.getByTestId('tracking-report')).toHaveCount(0)
})

test('tracking is not shown for a table the role may not read', async ({ page }) => {
  await login(page, PG.plainUser, PG.plainPassword)
  const table = (name: string) => [
    { kind: 'database', name: DB },
    { kind: 'schema', name: 'shop' },
    { kind: 'table', name },
  ]
  // may read customers: the tab is there; may not read orders: no tab, and the address says why
  expect(await tabsOf(page, table('customers'))).toContain('tracking')
  expect(await tabsOf(page, table('orders'))).not.toContain('tracking')
  await page.goto(`${shop}/t/orders/tracking`)
  await expect(page.getByText(/may not read this table/)).toBeVisible()
})

test('two-factor authentication: configured for a role, asked at its next login, removed', async ({
  page,
}) => {
  await login(page, PG.plainUser, PG.plainPassword)
  const step = await post(page, '/servers/1/preferences/two-factor/configure', { backend: 'application' })
  const secret = (step.json.form as { secret: string }).secret
  const code = () => oathTotp(secret, Math.floor(Date.now() / 30000))
  const done = await post(page, '/servers/1/preferences/two-factor/configure', {
    backend: 'application',
    fields: { '2fa_code': code() },
  })
  expect(done.json.status).toBe('done')

  // a new login: password first, then the code
  await page.goto('about:blank')
  await page.context().clearCookies()
  await page.goto('/')
  await page.fill('#input_username', PG.plainUser)
  await page.fill('#input_password', PG.plainPassword)
  await page.click('#input_go')
  await expect(
    page.getByText('You have enabled two factor authentication, please confirm your login.'),
  ).toBeVisible()
  await page.locator('[id="2faCodeInput"]').fill('000000')
  await page.getByRole('button', { name: 'Verify' }).click()
  await expect(page.getByText('Two-factor authentication failed.')).toBeVisible()
  await page.locator('[id="2faCodeInput"]').fill(code())
  await page.getByRole('button', { name: 'Verify' }).click()
  await expect(page.getByTestId('engine-home')).toBeVisible()
  await expect(page.getByTestId('engine-home')).toContainText(PG.plainUser)

  // removed again, with the current code
  const removed = await post(page, '/servers/1/preferences/two-factor/remove', {
    fields: { '2fa_code': code() },
  })
  expect(removed.json.status).toBe('done')
  await page.goto('about:blank')
  await page.context().clearCookies()
  await login(page, PG.plainUser, PG.plainPassword)
})
