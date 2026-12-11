import { expect, test } from '@playwright/test'
import { SUFFIX, adminPage, confirmChange, dbName, execute, scalar } from './admin-fixtures.ts'
import { login, runSql } from './fixtures.ts'

/**
 * Roles and privileges against a real PostgreSQL server: the life of a role from its creation to its
 * drop, memberships, stored settings, passwords, the privileges of an object, default privileges.
 */
const DBR = dbName('acc')
const ROLE = `bmae2e_r_${SUFFIX}`
const RENAMED = `bmae2e_rn_${SUFFIX}`
const table = `/s/1/db/${DBR}/schema/shop/t/items`

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const page = await adminPage(browser)
  await runSql(page, `CREATE DATABASE ${DBR}`)
  await runSql(
    page,
    'CREATE SCHEMA shop; CREATE TABLE shop.items (id integer PRIMARY KEY, name text); INSERT INTO shop.items VALUES (1, $$one$$);',
    DBR,
  )
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await adminPage(browser)
  await runSql(page, `DROP DATABASE IF EXISTS ${DBR} WITH (FORCE)`)
  for (const r of [ROLE, RENAMED]) await execute(page, `DROP ROLE IF EXISTS ${r}`)
  await page.close()
})

test('a role is created with a password that is never shown, and listed with what it may do', async ({
  page,
}) => {
  await login(page)
  await page.locator('#topmenu [data-tab="rights"]').click()
  const list = page.getByTestId('accounts-table')
  await expect(list.locator('tr[data-account="postgres"]')).toContainText('you')
  // predefined roles are a switch away
  await expect(list.locator('tr[data-account="pg_monitor"]')).toHaveCount(0)
  await page.getByTestId('accounts-predefined').check()
  await expect(list.locator('tr[data-account="pg_monitor"]')).toBeVisible()
  await page.getByTestId('accounts-predefined').uncheck()

  await page.getByTestId('accounts-create').click()
  await page.getByTestId('role-name').fill(ROLE)
  await page.getByTestId('role-password').fill('first-Secret-1')
  // the two passwords must agree before anything is offered
  await page.getByTestId('role-password-again').fill('first-Secret-2')
  await expect(page.getByTestId('role-submit')).toBeDisabled()
  await page.getByTestId('role-password-again').fill('first-Secret-1')
  await page.locator('[data-testid="role-editor"] [data-flag="createDb"]').check()
  await page.getByTestId('role-limit').fill('5')
  await page.getByTestId('role-comment').fill('made by a test')
  await page.getByTestId('role-submit').click()
  const dialog = page.getByTestId('change-dialog')
  await expect(dialog).toContainText(`CREATE ROLE "${ROLE}"`)
  await expect(dialog).toContainText('CREATEDB')
  await expect(dialog).toContainText("'********'")
  await expect(dialog).not.toContainText('first-Secret-1')
  await page.getByTestId('change-go').click()
  const row = list.locator(`tr[data-account="${ROLE}"]`)
  await expect(row).toContainText('made by a test')
  expect(
    await scalar(page, `SELECT rolcreatedb::text || rolconnlimit FROM pg_roles WHERE rolname = '${ROLE}'`),
  ).toBe('true5')

  // the password works: the role logs in
  const other = await adminPage(page.context().browser()!, ROLE, 'first-Secret-1')
  await other.close()
})

test('the page of a role: membership, a stored setting, a new password, a new name', async ({
  page,
  browser,
}) => {
  await login(page)
  await page.goto('/s/1/privileges')
  await page.getByTestId('accounts-filter').fill(SUFFIX)
  await page.locator(`tr[data-account="${ROLE}"] a`).click()
  const account = page.getByTestId('engine-account')
  await expect(account).toHaveAttribute('data-account', ROLE)

  // membership of a predefined role, with its options
  await page.getByTestId('membership-role').selectOption('pg_monitor')
  await page.getByTestId('membership-grant').click()
  await confirmChange(page, `GRANT "pg_monitor" TO "${ROLE}"`)
  const membership = page.getByTestId('account-member-of').locator('tr[data-group="pg_monitor"]')
  await expect(membership).toBeVisible()
  expect(await scalar(page, `SELECT pg_has_role('${ROLE}', 'pg_monitor', 'MEMBER')::text`)).toBe('true')
  await membership.locator('[data-action="revoke"]').click()
  await confirmChange(page, `REVOKE "pg_monitor" FROM "${ROLE}"`)
  await expect(membership).toHaveCount(0)

  // a setting stored for the role
  await page.getByTestId('account-setting-name').fill('statement_timeout')
  await page.getByTestId('account-setting-value').fill('33s')
  await page.getByTestId('account-setting-set').click()
  await confirmChange(page, `ALTER ROLE "${ROLE}" SET`)
  const setting = page.getByTestId('account-settings').locator('tr[data-setting="statement_timeout"]')
  await expect(setting).toContainText('33s')
  await setting.locator('[data-action="reset"]').click()
  await confirmChange(page, 'RESET')
  await expect(setting).toHaveCount(0)

  // a new password and a new name, each its own statement
  await page.getByTestId('account-edit').click()
  await page.getByTestId('role-name').fill(RENAMED)
  await page.getByTestId('role-password').fill('second-Secret-2')
  await page.getByTestId('role-password-again').fill('second-Secret-2')
  await page.locator('[data-testid="role-editor"] [data-flag="createDb"]').uncheck()
  await page.getByTestId('role-submit').click()
  const dialog = page.getByTestId('change-dialog')
  await expect(dialog).toContainText('RENAME TO')
  await expect(dialog).toContainText('NOCREATEDB')
  await expect(dialog).not.toContainText('second-Secret-2')
  await page.getByTestId('change-go').click()
  await expect(page.getByTestId('engine-account')).toHaveAttribute('data-account', RENAMED)
  const other = await adminPage(browser, RENAMED, 'second-Secret-2')

  // the role changes its own password, without a statement to show
  await other.goto('/s/1/privileges')
  await other.getByTestId('accounts-own-password').click()
  await other.getByTestId('own-password-new').fill('third-Secret-3')
  await other.getByTestId('own-password-again').fill('third-Secret-3')
  await other.getByTestId('own-password-go').click()
  await expect(other.getByTestId('own-password')).toHaveCount(0)
  await other.close()
  await (await adminPage(browser, RENAMED, 'third-Secret-3')).close()
})

test('privileges of a table: granted, widened with the grant option, revoked', async ({ page }) => {
  await login(page)
  await page.goto(table)
  await page.locator('#topmenu [data-tab="privileges"]').click()
  await expect(page.getByTestId('privileges-owner')).toContainText('postgres')
  const matrix = page.getByTestId('privileges-matrix')
  await page.getByTestId('privileges-add').click()
  await page.getByTestId('grantee-name').selectOption(RENAMED)
  const editor = page.getByTestId('grantee-editor')
  await editor.locator('tr[data-privilege="SELECT"] [data-grant]').check()
  await editor.locator('tr[data-privilege="UPDATE"] [data-grant]').check()
  await editor.locator('tr[data-privilege="UPDATE"] [data-grant-option]').check()
  await page.getByTestId('grantee-submit').click()
  await confirmChange(page, /GRANT .* ON .*"shop"\."items" TO/, 'WITH GRANT OPTION')
  const row = matrix.locator(`tr[data-grantee="${RENAMED}"]`)
  await expect(row.locator('[data-privilege="SELECT"]')).toHaveAttribute('data-held', 'true')
  await expect(row.locator('[data-privilege="DELETE"]')).toHaveAttribute('data-held', 'false')
  const has = (p: string) =>
    scalar(page, `SELECT has_table_privilege('${RENAMED}', 'shop.items', '${p}')::text`, DBR)
  expect(await has('SELECT')).toBe('true')
  expect(await has('UPDATE WITH GRANT OPTION')).toBe('true')
  expect(await has('DELETE')).toBe('false')

  // one privilege taken away again
  await row.locator('[data-action="edit"]').click()
  await editor.locator('tr[data-privilege="UPDATE"] [data-grant]').uncheck()
  await page.getByTestId('grantee-submit').click()
  await confirmChange(page, /REVOKE .*UPDATE/)
  expect(await has('UPDATE')).toBe('false')
  expect(await has('SELECT')).toBe('true')

  // what the role holds is on its own page, in the database chosen
  await page.goto(`/s/1/privileges/account/${RENAMED}`)
  await page.getByTestId('account-grants-database').selectOption(DBR)
  await expect(page.getByTestId('account-grants-table')).toContainText('items')

  await page.goto(`${table}/privileges`)
  await row.locator('[data-action="revoke-all"]').click()
  await confirmChange(page, /REVOKE/)
  await expect(row).toHaveCount(0)
  expect(await has('SELECT')).toBe('false')
})

test('default privileges of a schema: granted for tables made later, and revoked', async ({ page }) => {
  await login(page)
  await page.goto(`/s/1/db/${DBR}/schema/shop/privileges`)
  const defaults = page.getByTestId('default-privileges')
  await page.getByTestId('default-schema').fill('shop')
  await page.getByTestId('default-objects').selectOption('tables')
  await defaults.locator('[data-testid="default-privileges-choice"] [data-privilege="SELECT"]').check()
  await page.getByTestId('default-grantee').selectOption(RENAMED)
  await page.getByTestId('default-grant').click()
  await confirmChange(page, 'ALTER DEFAULT PRIVILEGES', 'IN SCHEMA "shop"')
  const entry = defaults.locator(`tr[data-default="tables:${RENAMED}"]`)
  await expect(entry).toContainText('SELECT')
  // a table made afterwards is readable by the role
  await runSql(page, 'CREATE TABLE shop.later (id integer)', DBR)
  expect(
    await scalar(page, `SELECT has_table_privilege('${RENAMED}', 'shop.later', 'SELECT')::text`, DBR),
  ).toBe('true')
  await entry.locator('[data-action="revoke"]').click()
  await confirmChange(page, 'ALTER DEFAULT PRIVILEGES', 'REVOKE')
  await expect(entry).toHaveCount(0)
})

test('a role that owns something is not dropped until that is given away; then it is', async ({ page }) => {
  await login(page)
  // what it was granted goes first, the server says so otherwise
  await runSql(page, `GRANT SELECT ON shop.items TO ${RENAMED}`, DBR)
  await page.goto('/s/1/privileges')
  await page.getByTestId('accounts-filter').fill(SUFFIX)
  const row = page.locator(`tr[data-account="${RENAMED}"]`)
  await row.locator('[data-action="drop"]').click()
  const dialog = page.getByTestId('change-dialog')
  await expect(dialog).toContainText(RENAMED)
  await expect(dialog).toContainText(`DROP ROLE "${RENAMED}"`)
  await page.getByTestId('change-go').click()
  await expect(dialog.getByTestId('engine-error')).toContainText('2BP01')
  await page.getByTestId('change-cancel').click()
  await runSql(page, `REVOKE ALL ON ALL TABLES IN SCHEMA shop FROM ${RENAMED}`, DBR)
  await row.locator('[data-action="drop"]').click()
  await page.getByTestId('change-go').click()
  await expect(row).toHaveCount(0)
  expect(await scalar(page, `SELECT count(*)::text FROM pg_roles WHERE rolname = '${RENAMED}'`)).toBe('0')
})
