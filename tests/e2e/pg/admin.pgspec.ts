import { expect, test } from '@playwright/test'
import {
  SUFFIX,
  adminPage,
  confirmChange,
  dbName,
  execute,
  ownSession,
  rows,
  scalar,
  watchFailures,
} from './admin-fixtures.ts'
import { PG, login, runSql } from './fixtures.ts'

/**
 * Server administration against a real PostgreSQL server: status, activity with cancel and
 * terminate, configuration with a server-wide and a stored value, replication, maintenance, query
 * plans, and what a role that is no superuser gets.
 */
const DBA = dbName('adm')
const shop = `/s/1/db/${DBA}/schema/shop`

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const page = await adminPage(browser)
  await runSql(page, `CREATE DATABASE ${DBA}`)
  await runSql(
    page,
    `CREATE SCHEMA shop;
     CREATE TABLE shop.orders (id integer PRIMARY KEY, customer_id integer, total numeric(10,2));
     CREATE INDEX orders_customer ON shop.orders (customer_id);
     INSERT INTO shop.orders SELECT g, g % 50, g * 1.5 FROM generate_series(1, 5000) g;
     ANALYZE shop.orders;
     GRANT USAGE ON SCHEMA shop TO ${PG.plainUser}; GRANT SELECT ON shop.orders TO ${PG.plainUser};`,
    DBA,
  )
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await adminPage(browser)
  await execute(page, 'ALTER SYSTEM RESET checkpoint_warning')
  await runSql(page, `DROP DATABASE IF EXISTS ${DBA} WITH (FORCE)`)
  await page.close()
})

test('status: the server snapshot, one row per database, and the top statements', async ({ page }) => {
  const bad = watchFailures(page)
  await login(page)
  await page.locator('#topmenu [data-tab="status"]').click()
  const status = page.getByTestId('engine-status')
  await expect(status.getByTestId('status-tiles')).toContainText('max connections')
  // the tile shows the version of the server the tests run against, whichever that is
  const major = (await scalar(page, 'SHOW server_version')).match(/^\d+/)?.[0] ?? ''
  expect(major).not.toBe('')
  await expect(status.locator('[data-tile="version"]')).toContainText(major)
  await expect(status.locator('[data-tile="in recovery"]')).toContainText('No')
  await status.locator('[data-pill="databases"]').click()
  await expect(page.getByTestId('status-databases')).toContainText(DBA)
  await status.locator('[data-pill="statements"]').click()
  await expect(
    page.getByTestId('status-statements-order').or(page.getByTestId('status-statements-none')),
  ).toBeVisible()
  expect(bad).toEqual([])
})

test('replication: the state of the server, its tables, and what can be created (gaps.pgspec.ts)', async ({
  page,
}) => {
  await login(page)
  await page.locator('#topmenu [data-tab="replication"]').click()
  const state = page.getByTestId('replication-state')
  // the server's keys are printed as labels, a switch as Yes or No
  await expect(state.locator('[data-key="walLevel"] th')).toHaveText('WAL level')
  await expect(state.locator('[data-key="inRecovery"]')).toHaveText(/In recovery\s*No/)
  await expect(page.getByTestId('replication-slots')).toBeVisible()
  await expect(page.getByTestId('replication-create-publication')).toBeVisible()
  await expect(page.getByTestId('replication-create-slot')).toBeVisible()
})

test('activity: a running statement is cancelled and a session ended, each after a confirmation', async ({
  page,
}) => {
  // the session the test cancels and ends is its own: a connection of the test process that sleeps
  const marker = `bma_e2e_${SUFFIX}`
  const own = await ownSession(DBA, marker)
  const sleeping = own.query('SELECT pg_sleep(60)').then(
    () => 'finished',
    (e: { code?: string }) => e.code ?? 'failed',
  )

  await login(page)
  await page.locator('#topmenu [data-tab="engine-activity"]').click()
  const sessions = page.getByTestId('activity-sessions')
  await page.getByTestId('activity-refresh').selectOption('2')
  const row = sessions.locator('tr', {
    has: page.locator('[data-column="application"]', { hasText: marker }),
  })
  await expect(row).toBeVisible()
  await expect(row.locator('[data-column="state"]')).toHaveText('active')
  await expect(row.locator('[data-column="role"]')).toHaveText(PG.plainUser)
  await expect(row.locator('[data-column="query"]')).toContainText('pg_sleep')
  const pid = await row.getAttribute('data-session')
  await row.locator('[data-action="cancel"]').click()
  const ask = page.getByRole('alertdialog')
  await expect(ask).toContainText(`${pid}`)
  await expect(ask).toContainText(PG.plainUser)
  await ask.getByRole('button', { name: 'OK' }).click()
  // the statement ends as cancelled; the session stays
  expect(await sleeping).toBe('57014')
  await expect(row.locator('[data-column="state"]')).toHaveText('idle')

  // ending the session: it leaves the list, and its connection is gone
  await row.locator('[data-action="terminate"]').click()
  await expect(ask).toContainText(`${pid}`)
  await ask.getByRole('button', { name: 'OK' }).click()
  await expect(sessions.locator(`tr[data-session="${pid}"]`)).toHaveCount(0)
  await expect
    .poll(() =>
      own.query('SELECT 1').then(
        () => 'alive',
        () => 'gone',
      ),
    )
    .toBe('gone')
  await own.end()

  await page.locator('[data-pill="locks"]').click()
  await expect(page.getByTestId('activity-locks').or(page.getByTestId('activity-locks-empty'))).toBeVisible()
})

test('configuration: search, a server-wide value set and reset, and a value stored for a database', async ({
  page,
}) => {
  await login(page)
  await page.locator('#topmenu [data-tab="engine-settings"]').click()
  const settings = page.getByTestId('engine-settings')
  await expect(page.getByTestId('settings-count')).toContainText('/')
  await page.getByTestId('settings-filter').fill('checkpoint_warning')
  const row = settings.locator('tr[data-setting="checkpoint_warning"]')
  await expect(row).toContainText('sighup')
  await expect(settings.locator('tr[data-setting]')).toHaveCount(1)

  // the server's configuration: ALTER SYSTEM, shown before it runs
  await row.locator('[data-action="edit"]').click()
  await page.getByTestId('setting-value').fill('31s')
  await page.getByTestId('setting-set').click()
  await confirmChange(page, 'ALTER SYSTEM SET', 'checkpoint_warning')
  expect(await scalar(page, "SELECT setting FROM pg_file_settings WHERE name = 'checkpoint_warning'")).toBe(
    '31s',
  )
  await row.locator('[data-action="edit"]').click()
  await page.getByTestId('setting-reset').click()
  await confirmChange(page, 'ALTER SYSTEM RESET')
  expect(await rows(page, "SELECT 1 FROM pg_file_settings WHERE name = 'checkpoint_warning'")).toEqual([])

  // a value the server refuses stays in the dialog with the server's words
  await row.locator('[data-action="edit"]').click()
  await page.getByTestId('setting-value').fill('not-a-time')
  await page.getByTestId('setting-set').click()
  await page.getByTestId('change-go').click()
  await expect(page.getByTestId('change-dialog').getByTestId('engine-error')).toContainText('22023')
  await page.getByTestId('change-cancel').click()
  await page
    .getByRole('dialog')
    .filter({ has: page.getByTestId('setting-editor') })
    .getByRole('button', { name: 'Cancel' })
    .click()

  // stored for one database
  await page.getByTestId('settings-filter').fill('statement_timeout')
  await settings.locator('tr[data-setting="statement_timeout"] [data-action="edit"]').click()
  await page.getByTestId('setting-value').fill('45s')
  await page.getByTestId('setting-scope').selectOption('stored')
  await page.getByTestId('setting-database').fill(DBA)
  await page.getByTestId('setting-set').click()
  await confirmChange(page, `ALTER DATABASE "${DBA}" SET`)
  await page.locator('[data-pill="stored"]').click()
  const stored = page.getByTestId('settings-stored').locator('tr', { hasText: DBA })
  await expect(stored).toContainText('statement_timeout')
  await expect(stored).toContainText('45s')
  await stored.locator('[data-action="reset"]').click()
  await confirmChange(page, 'RESET')
  await expect(page.getByTestId('settings-stored').locator('tr', { hasText: DBA })).toHaveCount(0)
})

test('maintenance: an operation with its switches, its statement and what the server said', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${shop}/t/orders`)
  await page.locator('#topmenu [data-tab="operation"]').click()
  const m = page.getByTestId('operations-maintenance')
  await m.getByTestId('maintenance-operation').selectOption('vacuum')
  await m.locator('[data-field="verbose"]').check()
  await m.locator('[data-field="analyze"]').check()
  await expect(m).toContainText(/VACUUM \(.*VERBOSE.*\) "shop"\."orders"/)
  await m.getByTestId('maintenance-run').click()
  const result = m.getByTestId('maintenance-result')
  await expect(result).toHaveAttribute('data-ok', 'true')
  await expect(result).toContainText('orders')

  // the schema's page lists its tables with sizes and the last maintenance
  await page.goto(`${shop}/operations`)
  const overview = page.getByTestId('maintenance-overview')
  await expect(overview).toContainText('orders')
  // sizes are sizes and the columns have labels
  await expect(overview.locator('th[data-key="total_bytes"]')).toHaveText('Total size')
  await expect(overview.locator('tbody tr').first()).toContainText(/\d (B|kB|MB)/)
})

test('query plans: from the query page to the plan tree, estimates against what happened, raw output', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${shop}/sql`)
  const editor = page.getByTestId('engine-console').locator('.cm-content')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  await page.keyboard.insertText('SELECT * FROM shop.orders WHERE customer_id = 7 ORDER BY total')
  await page.getByTestId('engine-explain').click()
  const explain = page.getByTestId('engine-explain-page')
  await expect(explain.locator('.cm-content')).toContainText('customer_id = 7')
  await explain.getByTestId('explain-run').click()
  const nodes = page.getByTestId('explain-nodes')
  await expect(nodes.locator('tr[data-node="Sort"]')).toBeVisible()
  await expect(nodes).not.toContainText('Actual rows')
  await expect(page.getByTestId('explain-result')).toContainText('EXPLAIN')

  await explain.getByTestId('explain-analyze').check()
  await explain.getByTestId('explain-options').locator('summary').click()
  await explain.locator('[data-field="buffers"]').check()
  await explain.getByTestId('explain-run').click()
  await expect(nodes).toContainText('Actual rows')
  await expect(page.getByTestId('explain-plan')).toContainText('Execution')
  await expect(page.getByTestId('explain-result')).toContainText(/BUFFERS/i)
  await nodes.locator('tr[data-node="Sort"] button').click()
  await expect(nodes.locator('tr[data-node-details]')).toBeVisible()
  await page.locator('[data-pill="raw"]').click()
  await expect(page.getByTestId('explain-raw')).toContainText('"Node Type"')

  // an error of the statement is the server's, with its code
  await explain.locator('.cm-content').click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.insertText('SELECT * FROM shop.nothing_here')
  await explain.getByTestId('explain-run').click()
  await expect(explain.getByTestId('engine-error')).toContainText('42P01')
})

test('a role that is no superuser gets the pages its connection can use, and the server’s refusals', async ({
  page,
}) => {
  const bad = watchFailures(page)
  await login(page, PG.plainUser, PG.plainPassword)
  const tabs = page.locator('#topmenu [data-tab]')
  await expect(page.locator('#topmenu [data-tab="status"]')).toBeVisible()
  // no replication for this connection: no tab
  await expect(page.locator('#topmenu [data-tab="replication"]')).toHaveCount(0)
  // Databases, SQL, Status, Activity, User accounts, Configuration, Export
  await expect(tabs).toHaveCount(7)
  await page.locator('#topmenu [data-tab="engine-settings"]').click()
  await expect(page.getByTestId('settings-table')).toBeVisible()
  // nothing is editable server-wide, and the configuration cannot be reloaded
  await expect(page.getByTestId('settings-table').locator('[data-action="edit"]')).toHaveCount(0)
  await expect(page.getByTestId('settings-reload')).toHaveCount(0)
  await page.locator('#topmenu [data-tab="engine-activity"]').click()
  await expect(page.getByTestId('activity-sessions')).toBeVisible()
  await page.goto(`${shop}/t/orders/privileges`)
  await expect(
    page
      .getByTestId('privileges-matrix')
      .locator(`tr[data-grantee="${PG.plainUser}"] [data-privilege="SELECT"]`),
  ).toHaveAttribute('data-held', 'true')
  expect(bad).toEqual([])

  // a change it may not make is refused by the server, in the dialog
  await page.goto('/s/1/databases')
  await page.locator('[data-create="database"]').click()
  await page.locator('[data-field="name"]').fill(`bmae2e_no_${SUFFIX}`)
  await page.getByTestId('object-submit').click()
  await page.getByTestId('change-go').click()
  await expect(page.getByTestId('change-dialog').getByTestId('engine-error')).toContainText('42501')
})
