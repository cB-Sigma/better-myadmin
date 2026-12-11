import { expect, test } from '@playwright/test'
import { adminPage, confirmChange, dbName, scalar, setField } from './admin-fixtures.ts'
import { login, runSql } from './fixtures.ts'

/**
 * Databases, schemas, extensions and sequences through the one form their descriptions drive: made,
 * changed and dropped, each statement shown before it runs.
 */
const DBO = dbName('obj')
const MADE = dbName('made')

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const page = await adminPage(browser)
  await runSql(page, `CREATE DATABASE ${DBO}`)
  await runSql(
    page,
    'CREATE SCHEMA shop; CREATE SEQUENCE shop.ticket_seq; CREATE TABLE shop.t (id integer, name text);',
    DBO,
  )
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await adminPage(browser)
  for (const d of [DBO, MADE]) await runSql(page, `DROP DATABASE IF EXISTS ${d} WITH (FORCE)`)
  await page.close()
})

test('a database is created, changed and dropped by its name', async ({ page }) => {
  await login(page)
  await page.goto('/s/1/databases')
  await page.locator('[data-create="database"]').click()
  await expect(page.getByTestId('object-editor')).toHaveAttribute('data-kind', 'database')
  await setField(page, 'name', MADE)
  await setField(page, 'comment', 'made by a test')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, `CREATE DATABASE "${MADE}"`, 'COMMENT ON DATABASE')
  expect(await scalar(page, `SELECT count(*)::text FROM pg_database WHERE datname = '${MADE}'`)).toBe('1')

  await page.goto(`/s/1/db/${MADE}`)
  await page.locator('#topmenu [data-tab="operation"]').click()
  await expect(page.getByTestId('operations-properties')).toContainText('made by a test')
  await page.getByTestId('operations-edit').click()
  await setField(page, 'connectionLimit', '7')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, `ALTER DATABASE "${MADE}"`, 'CONNECTION LIMIT 7')
  await expect(
    page.getByTestId('operations-properties').locator('[data-property="connectionLimit"]'),
  ).toContainText('7')

  await page.getByTestId('operations-drop').click()
  const drop = page.getByTestId('drop-dialog')
  await expect(page.getByTestId('drop-name')).toHaveText(MADE)
  await expect(drop).toContainText(`DROP DATABASE "${MADE}"`)
  await drop.locator('[data-field="force"]').check()
  await expect(drop).toContainText('FORCE')
  await page.getByTestId('drop-go').click()
  await expect(page).toHaveURL(/\/s\/1\/?(databases)?$/)
  expect(await scalar(page, `SELECT count(*)::text FROM pg_database WHERE datname = '${MADE}'`)).toBe('0')
})

test('a schema is created, renamed, and dropped only with what is in it when that is asked for', async ({
  page,
}) => {
  await login(page)
  await page.goto(`/s/1/db/${DBO}`)
  await page.locator('[data-create="schema"]').click()
  await setField(page, 'name', 'staging')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'CREATE SCHEMA "staging"')
  await runSql(page, 'CREATE TABLE staging.t (id integer)', DBO)

  await page.goto(`/s/1/db/${DBO}/schema/staging/operations`)
  await page.getByTestId('operations-edit').click()
  await setField(page, 'name', 'staged')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'ALTER SCHEMA "staging" RENAME TO "staged"')
  expect(await scalar(page, "SELECT count(*)::text FROM pg_namespace WHERE nspname = 'staged'", DBO)).toBe(
    '1',
  )

  await page.goto(`/s/1/db/${DBO}/schema/staged/operations`)
  await page.getByTestId('operations-drop').click()
  const drop = page.getByTestId('drop-dialog')
  await expect(drop).toContainText('DROP SCHEMA "staged"')
  // the server refuses while a table is in it, and says so
  await page.getByTestId('drop-go').click()
  await expect(drop.getByTestId('engine-error')).toContainText('2BP01')
  await drop.locator('[data-field="cascade"]').check()
  await expect(drop).toContainText('CASCADE')
  await page.getByTestId('drop-go').click()
  await expect(drop).toHaveCount(0)
  expect(await scalar(page, "SELECT count(*)::text FROM pg_namespace WHERE nspname = 'staged'", DBO)).toBe(
    '0',
  )
})

test('extensions: what the server offers, installed, its dependencies, dropped', async ({ page }) => {
  await login(page)
  await page.goto(`/s/1/db/${DBO}`)
  await page.locator('#topmenu [data-tab="engine-extensions"]').click()
  const objects = page.getByTestId('engine-objects')
  await expect(objects).toHaveAttribute('data-kind', 'extension')
  await page.getByTestId('objects-filter').fill('pg_trgm')
  const row = page.locator('tr[data-object="pg_trgm"]')
  await row.locator('[data-action="install"]').click()
  await expect(page.getByTestId('object-editor').locator('[data-field="name"]')).toHaveValue('pg_trgm')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'CREATE EXTENSION', 'pg_trgm')
  await page.getByTestId('objects-show').locator('[data-pill="installed"]').click()
  await expect(row).toBeVisible()
  expect(await scalar(page, "SELECT similarity('abc', 'abd') > 0", DBO)).toMatch(/^t/)

  // what uses it is listed, and stands in the way of dropping it until that is asked for
  await runSql(page, 'CREATE INDEX t_name_trgm ON shop.t USING gin (name gin_trgm_ops)', DBO)
  await row.locator('[data-action="deps"]').click()
  await expect(page.getByTestId('dependents')).toContainText('t_name_trgm')
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).last().click()

  await row.locator('[data-action="drop"]').click()
  const drop = page.getByTestId('drop-dialog')
  await expect(page.getByTestId('drop-name')).toHaveText('pg_trgm')
  await expect(drop).toContainText('DROP EXTENSION "pg_trgm"')
  await page.getByTestId('drop-go').click()
  await expect(drop.getByTestId('engine-error')).toContainText('2BP01')
  await drop.locator('[data-field="cascade"]').check()
  await expect(drop).toContainText('CASCADE')
  await page.getByTestId('drop-go').click()
  await expect(drop).toHaveCount(0)
  expect(await scalar(page, "SELECT count(*)::text FROM pg_extension WHERE extname = 'pg_trgm'", DBO)).toBe(
    '0',
  )
  await page.getByTestId('objects-show').locator('[data-pill="available"]').click()
  await expect(row.locator('[data-action="install"]')).toBeVisible()
})

test('a sequence is altered through its properties', async ({ page }) => {
  await login(page)
  await page.goto(`/s/1/db/${DBO}/schema/shop`)
  await page.locator('[data-manage="sequence"]').click()
  await expect(page.getByTestId('engine-objects')).toHaveAttribute('data-kind', 'sequence')
  await page.locator('tr[data-object="ticket_seq"] [data-action="edit"]').click()
  await setField(page, 'increment', '5')
  await setField(page, 'restart', '100')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'ALTER SEQUENCE "shop"."ticket_seq"', 'INCREMENT BY 5', /RESTART/)
  expect(
    await scalar(page, "SELECT nextval('shop.ticket_seq')::text || ',' || nextval('shop.ticket_seq')", DBO),
  ).toBe('100,105')
})
