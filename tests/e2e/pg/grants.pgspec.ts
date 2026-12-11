import { expect, test } from '@playwright/test'
import { SUFFIX, adminPage, confirmChange, dbName, execute, scalar } from './admin-fixtures.ts'
import { login, runSql } from './fixtures.ts'

/**
 * A grant on many objects of a schema at once, from the schema's Privileges page: objects picked
 * from a list, the privileges every selected kind has, the preview, then the revoke of a whole kind.
 */
const DBG = dbName('grants')
const ROLE = `bmae2e_g_${SUFFIX}`
const page_ = `/s/1/db/${DBG}/schema/shop/privileges`

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const page = await adminPage(browser)
  await runSql(page, `CREATE DATABASE ${DBG}`)
  await execute(page, `CREATE ROLE ${ROLE}`)
  await runSql(
    page,
    `CREATE SCHEMA shop;
     CREATE TABLE shop.items (id integer PRIMARY KEY);
     CREATE TABLE shop.orders (id integer PRIMARY KEY);
     CREATE VIEW shop.cheap AS SELECT id FROM shop.items;
     CREATE SEQUENCE shop.numbers;
     CREATE SEQUENCE shop.tickets;
     CREATE FUNCTION shop.twice(n integer) RETURNS integer LANGUAGE sql AS 'SELECT n * 2';`,
    DBG,
  )
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await adminPage(browser)
  await runSql(page, `DROP DATABASE IF EXISTS ${DBG} WITH (FORCE)`)
  await execute(page, `DROP ROLE IF EXISTS ${ROLE}`)
  await page.close()
})

test('grant on many objects: the shared privileges, a preview, one transaction, a whole kind revoked', async ({
  page,
}) => {
  await login(page)
  await page.goto(page_)
  await page.getByTestId('privileges-many').click()
  const many = page.getByTestId('many-grants')
  const objects = many.getByTestId('many-objects')
  await expect(objects.locator('tr[data-object="twice(n integer)"]')).toBeVisible()

  // a table and a sequence share SELECT and UPDATE only
  await objects.locator('tr[data-object="items"] input').check()
  await objects.locator('tr[data-object="numbers"] input').check()
  const offered = many.getByTestId('many-privileges').locator('[data-privilege]')
  await expect(offered).toHaveCount(2)
  await expect(many.getByTestId('many-privileges-why')).toContainText('Sequences')
  // with a function nothing is shared
  await objects.locator('tr[data-object="twice(n integer)"] input').check()
  await expect(offered).toHaveCount(0)
  await objects.locator('tr[data-object="twice(n integer)"] input').uncheck()

  // every table and view, by the kind filter and select-all: named as a whole kind
  await many.getByTestId('many-kind').selectOption('table')
  await many.getByTestId('many-all').check()
  await many.getByTestId('many-kind').selectOption('')
  await expect(many.getByTestId('many-count')).toHaveAttribute('data-count', '4')
  await many.locator('[data-privilege="SELECT"]').check()
  await many.locator(`[data-testid="many-grantees"] [data-grantee="${ROLE}"]`).check()
  await many.getByTestId('many-grant-option').check()
  await many.getByTestId('many-preview').click()
  const dialog = page.getByTestId('change-dialog')
  await expect(dialog.locator('[data-classes="metadata"]')).toHaveCount(2)
  await confirmChange(
    page,
    `GRANT SELECT ON ALL TABLES IN SCHEMA "shop" TO "${ROLE}" WITH GRANT OPTION`,
    `GRANT SELECT ON SEQUENCE "shop"."numbers" TO "${ROLE}" WITH GRANT OPTION`,
  )
  const has = (fn: string, object: string, p: string) =>
    scalar(page, `SELECT ${fn}('${ROLE}', '${object}', '${p}')::text`, DBG)
  expect(await has('has_table_privilege', 'shop.orders', 'SELECT WITH GRANT OPTION')).toBe('true')
  expect(await has('has_table_privilege', 'shop.cheap', 'SELECT')).toBe('true')
  expect(await has('has_sequence_privilege', 'shop.numbers', 'SELECT')).toBe('true')
  expect(await has('has_sequence_privilege', 'shop.numbers', 'UPDATE')).toBe('false')
  // one sequence of two was ticked: the other is untouched
  expect(await has('has_sequence_privilege', 'shop.tickets', 'SELECT')).toBe('false')

  // revoked again from every table and view
  await many.getByTestId('many-action').selectOption('revoke')
  await many.getByTestId('many-kind').selectOption('table')
  await many.getByTestId('many-all').check()
  await many.getByTestId('many-kind').selectOption('')
  await objects.locator('tr[data-object="numbers"] input').check()
  await expect(many.getByTestId('many-count')).toHaveAttribute('data-count', '4')
  await many.locator('[data-privilege="SELECT"]').check()
  await many.locator(`[data-testid="many-grantees"] [data-grantee="${ROLE}"]`).check()
  await many.getByTestId('many-preview').click()
  await confirmChange(page, `REVOKE SELECT ON ALL TABLES IN SCHEMA "shop" FROM "${ROLE}"`)
  expect(await has('has_table_privilege', 'shop.orders', 'SELECT')).toBe('false')
  expect(await has('has_sequence_privilege', 'shop.numbers', 'SELECT')).toBe('false')
})
