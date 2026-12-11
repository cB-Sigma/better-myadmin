import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { type Locator, type Page, expect, test } from '@playwright/test'
import { adminPage, confirmChange, dbName, scalar, setField } from './admin-fixtures.ts'
import { login, runSql } from './fixtures.ts'

/**
 * Creating and altering objects through the forms their descriptions drive: a table with its
 * columns, constraints and indexes, a view, a function. Every change shows its statements with what
 * each costs before it runs; one that loses data waits for a tick.
 */
const DBD = dbName('dsg')
const shop = `/s/1/db/${DBD}/schema/shop`
const SHOTS = process.env.BMA_SHOTS

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const page = await adminPage(browser)
  await runSql(page, `CREATE DATABASE ${DBD}`)
  await runSql(
    page,
    `CREATE SCHEMA shop;
     CREATE TABLE shop.customers (id integer PRIMARY KEY, name text NOT NULL);
     INSERT INTO shop.customers VALUES (1, 'Ada'), (2, 'Grace');`,
    DBD,
  )
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await adminPage(browser)
  await runSql(page, `DROP DATABASE IF EXISTS ${DBD} WITH (FORCE)`)
  await page.close()
})

async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS === undefined) return
  mkdirSync(SHOTS, { recursive: true })
  for (const mode of ['light', 'dark'] as const) {
    await page.evaluate((m) => {
      document.documentElement.dataset.colorMode = m
    }, mode)
    await page.screenshot({ path: join(SHOTS, `${name}-${mode}.png`) })
  }
  await page.evaluate(() => {
    document.documentElement.dataset.colorMode = 'light'
  })
}

const row = (page: Page, list: string, i: number): Locator =>
  page.locator(`[data-list="${list}"] [data-row="${i}"]`)

async function fillRow(page: Page, list: string, i: number, values: Record<string, string | boolean>) {
  const r = row(page, list, i)
  for (const [name, value] of Object.entries(values)) {
    const field = r.locator(`[data-field="${name}"]`)
    if (typeof value === 'boolean') await field.setChecked(value)
    else await field.fill(value)
  }
}

const q = (page: Page, text: string) => scalar(page, text, DBD)

test('a table is created from the schema page: columns in a grid, the statements with their classes', async ({
  page,
}) => {
  await login(page)
  await page.goto(shop)
  await page.locator('[data-create="table"]').click()
  await expect(page.getByTestId('object-editor')).toHaveAttribute('data-kind', 'table')
  await setField(page, 'name', 'orders')
  await expect(page.getByTestId('list-columns-empty')).toBeVisible()
  for (let i = 0; i < 3; i++) await page.getByTestId('list-columns-add').click()
  await fillRow(page, 'columns', 0, { name: 'id', type: 'bigint', notNull: true })
  await fillRow(page, 'columns', 1, { name: 'customer_id', type: 'integer', notNull: true })
  await fillRow(page, 'columns', 2, { name: 'total', type: 'numeric(10,2)', default: '0' })
  // the type field offers the catalogue's types
  await expect(page.locator('datalist#engine-type-names option[value="integer"]')).toHaveCount(1)
  // the less common fields of a column open below its row
  await row(page, 'columns', 0).locator('[data-action="more"]').click()
  await page.locator('[data-row-more="0"] [data-field="identity"]').selectOption('a')
  await page.locator('[data-row-more="0"] [data-field="comment"]').fill('The order number')
  await setField(page, 'comment', 'What was bought')
  await shot(page, 'table-create')
  await page.getByTestId('object-submit').click()
  const plan = page.getByTestId('plan-view')
  await expect(plan).toContainText('CREATE TABLE')
  await expect(plan).toContainText('GENERATED ALWAYS AS IDENTITY')
  await expect(plan.locator('[data-safety]').first()).toBeVisible()
  await shot(page, 'table-create-preview')
  await confirmChange(page, 'CREATE TABLE', 'COMMENT ON')
  expect(
    await q(
      page,
      `SELECT string_agg(column_name || ':' || data_type, ',' ORDER BY ordinal_position) FROM information_schema.columns WHERE table_schema='shop' AND table_name='orders'`,
    ),
  ).toBe('id:bigint,customer_id:integer,total:numeric')
  expect(await q(page, `SELECT obj_description('shop.orders'::regclass)`)).toBe('What was bought')
})

test('a table is altered: a column added, one retyped, one renamed; rows survive', async ({ page }) => {
  await login(page)
  await runSql(page, 'INSERT INTO shop.orders (customer_id, total) VALUES (1, 12.50), (2, 99)', DBD)
  await page.goto(`${shop}/t/orders/structure`)
  await page.getByTestId('designer-edit').click()
  await expect(page.getByTestId('object-editor')).toHaveAttribute('data-kind', 'table')
  await expect(row(page, 'columns', 2).locator('[data-field="name"]')).toHaveValue('total')
  await fillRow(page, 'columns', 2, { name: 'amount', type: 'numeric(12,2)' })
  await expect(row(page, 'columns', 2).getByTestId('list-renamed')).toContainText('total')
  await fillRow(page, 'columns', 1, { type: 'bigint' })
  await page.getByTestId('list-columns-add').click()
  await fillRow(page, 'columns', 3, { name: 'note', type: 'text' })
  await shot(page, 'table-alter')
  await page.getByTestId('object-submit').click()
  const plan = page.getByTestId('plan-view')
  await expect(plan).toContainText('RENAME COLUMN total TO amount')
  await expect(plan).toContainText('ADD COLUMN note text')
  // retyping integer to bigint writes the table again, and the plan says so
  await expect(plan.locator('[data-safety="rewrite"]').first()).toBeVisible()
  await expect(page.getByTestId('plan-understood')).toHaveCount(0)
  await shot(page, 'table-alter-preview')
  await confirmChange(page, 'ALTER TABLE')
  expect(
    await q(
      page,
      `SELECT string_agg(column_name || ':' || data_type, ',' ORDER BY ordinal_position) FROM information_schema.columns WHERE table_schema='shop' AND table_name='orders'`,
    ),
  ).toBe('id:bigint,customer_id:bigint,amount:numeric,note:text')
  expect(await q(page, 'SELECT sum(amount)::text FROM shop.orders')).toBe('111.50')
})

test('dropping a column is destructive: the change waits for a tick', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/t/orders/structure`)
  await page.getByTestId('designer-edit').click()
  await expect(row(page, 'columns', 3).locator('[data-field="name"]')).toHaveValue('note')
  await row(page, 'columns', 3).locator('[data-action="remove"]').click()
  await page.getByTestId('object-submit').click()
  const plan = page.getByTestId('plan-view')
  await expect(plan).toContainText('DROP COLUMN note')
  await expect(plan.locator('[data-safety="destructive"]').first()).toBeVisible()
  await expect(page.getByTestId('change-go')).toBeDisabled()
  await shot(page, 'column-drop-preview')
  await page.getByTestId('plan-understood').check()
  await confirmChange(page, 'DROP COLUMN')
  expect(
    await q(
      page,
      `SELECT count(*)::text FROM information_schema.columns WHERE table_schema='shop' AND table_name='orders' AND column_name='note'`,
    ),
  ).toBe('0')
})

test('constraints and indexes of a table: a primary key, a foreign key and an index are added, one dropped', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${shop}/t/orders/structure`)
  const constraints = page.getByTestId('designer-constraint')
  await constraints.locator('[data-create="constraint"]').click()
  await setField(page, 'name', 'orders_pkey')
  await setField(page, 'definition', 'PRIMARY KEY (id)')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'ADD CONSTRAINT orders_pkey PRIMARY KEY (id)')
  await expect(constraints.locator('[data-object="orders_pkey"]')).toBeVisible()

  await constraints.locator('[data-create="constraint"]').click()
  await setField(page, 'name', 'orders_customer_fk')
  await setField(
    page,
    'definition',
    'FOREIGN KEY (customer_id) REFERENCES shop.customers (id) ON DELETE CASCADE',
  )
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'FOREIGN KEY (customer_id) REFERENCES shop.customers')
  await expect(constraints.locator('[data-object="orders_customer_fk"]')).toContainText('FOREIGN KEY')
  expect(
    await q(
      page,
      `SELECT count(*)::text FROM pg_constraint WHERE conrelid='shop.orders'::regclass AND contype='f'`,
    ),
  ).toBe('1')

  const indexes = page.getByTestId('designer-index')
  await indexes.locator('[data-create="index"]').click()
  await expect(page.getByTestId('object-editor')).toHaveAttribute('data-kind', 'index')
  await setField(page, 'name', 'orders_customer_idx')
  await setField(page, 'columns', 'customer_id')
  await shot(page, 'index-create')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'CREATE INDEX orders_customer_idx')
  await expect(indexes.locator('[data-object="orders_customer_idx"]')).toBeVisible()
  await shot(page, 'table-structure')

  await indexes.locator('[data-object="orders_customer_idx"] [data-action="drop"]').click()
  await expect(page.getByTestId('drop-dialog')).toContainText('DROP INDEX')
  await page.getByTestId('drop-go').click()
  await expect(indexes.locator('[data-object="orders_customer_idx"]')).toHaveCount(0)
})

test('a view is created and its query changed', async ({ page }) => {
  await login(page)
  await page.goto(shop)
  await page.locator('[data-create="view"]').click()
  await setField(page, 'name', 'big_orders')
  await setField(page, 'definition', 'SELECT id, amount FROM shop.orders WHERE amount > 50')
  await shot(page, 'view-create')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'CREATE VIEW', 'big_orders')
  expect(await q(page, 'SELECT count(*)::text FROM shop.big_orders')).toBe('1')

  await page.goto(`${shop}/t/big_orders/structure`)
  await page.getByTestId('designer-edit').click()
  await expect(page.getByTestId('object-editor')).toHaveAttribute('data-kind', 'view')
  await setField(page, 'definition', 'SELECT id, amount FROM shop.orders WHERE amount > 5')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'CREATE OR REPLACE VIEW')
  expect(await q(page, 'SELECT count(*)::text FROM shop.big_orders')).toBe('2')
})

test('a function is created from its definition and changed', async ({ page }) => {
  await login(page)
  await page.goto(shop)
  await page.locator('[data-create="function"]').click()
  await setField(page, 'name', 'twice')
  await setField(
    page,
    'definition',
    'CREATE FUNCTION shop.twice(n integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT n * 2 $$',
  )
  await shot(page, 'function-create')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'FUNCTION shop.twice')
  expect(await q(page, 'SELECT shop.twice(21)::text')).toBe('42')

  await page.goto(`${shop}/objects/function`)
  await page.locator('[data-object="twice(n integer)"] [data-action="edit"]').click()
  const def = page.locator('[data-field="definition"]').last()
  await expect(def).toHaveValue(/n \* 2/)
  await def.fill((await def.inputValue()).replace('n * 2', 'n * 3'))
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'CREATE OR REPLACE FUNCTION')
  expect(await q(page, 'SELECT shop.twice(21)::text')).toBe('63')
})

test('the page of a function changes and drops it; a procedure has the same form', async ({ page }) => {
  await login(page)
  await runSql(page, 'CREATE PROCEDURE shop.tidy(days integer DEFAULT 7) LANGUAGE sql AS $$ SELECT 1 $$', DBD)
  await page.goto(`${shop}/o/function/${encodeURIComponent('twice(n integer)')}`)
  await page.getByTestId('designer-edit').click()
  await expect(page.getByTestId('object-editor')).toHaveAttribute('data-kind', 'function')
  await setField(page, 'comment', 'Three times, in fact')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'COMMENT ON FUNCTION')
  expect(await q(page, `SELECT obj_description('shop.twice(integer)'::regprocedure)`)).toBe(
    'Three times, in fact',
  )

  await page.goto(`${shop}/o/procedure/${encodeURIComponent('tidy(days integer)')}`)
  await page.getByTestId('designer-edit').click()
  await expect(page.locator('[data-field="definition"]').last()).toHaveValue(/PROCEDURE shop\.tidy/)
  await page.keyboard.press('Escape')
  await page.getByTestId('designer-drop').click()
  await expect(page.getByTestId('drop-dialog')).toContainText('DROP PROCEDURE')
  await page.getByTestId('drop-go').click()
  await expect(page).toHaveURL(/\/schema\/shop\/?$/)
  expect(await q(page, `SELECT count(*)::text FROM pg_proc WHERE proname = 'tidy'`)).toBe('0')
})

test('a trigger, a materialized view with an index, and an enum type are made from their forms', async ({
  page,
}) => {
  await login(page)
  await runSql(
    page,
    'CREATE FUNCTION shop.stamp() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$',
    DBD,
  )
  await page.goto(`${shop}/t/orders/structure`)
  const triggers = page.getByTestId('designer-trigger')
  await triggers.locator('[data-create="trigger"]').click()
  await setField(page, 'name', 'orders_stamp')
  await setField(
    page,
    'definition',
    'CREATE TRIGGER orders_stamp BEFORE INSERT ON shop.orders FOR EACH ROW EXECUTE FUNCTION shop.stamp()',
  )
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'CREATE TRIGGER orders_stamp')
  await expect(triggers.locator('[data-object="orders_stamp"]')).toBeVisible()

  await page.goto(shop)
  await page.locator('[data-create="matview"]').click()
  await setField(page, 'name', 'order_totals')
  await setField(
    page,
    'definition',
    'SELECT customer_id, sum(amount) AS total FROM shop.orders GROUP BY customer_id',
  )
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'CREATE MATERIALIZED VIEW')
  await page.goto(`${shop}/t/order_totals/structure`)
  await page.getByTestId('designer-index').locator('[data-create="index"]').click()
  await setField(page, 'name', 'order_totals_customer')
  await setField(page, 'unique', true)
  await setField(page, 'columns', 'customer_id')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'CREATE UNIQUE INDEX order_totals_customer')
  expect(
    await q(
      page,
      `SELECT count(*)::text FROM pg_indexes WHERE schemaname='shop' AND indexname='order_totals_customer'`,
    ),
  ).toBe('1')

  await page.goto(shop)
  await page.locator('[data-create="type"]').click()
  await setField(page, 'name', 'mood')
  await setField(page, 'variety', 'e')
  await setField(page, 'labels', 'happy\nsad')
  await shot(page, 'type-create')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'CREATE TYPE shop.mood AS ENUM')
  expect(await q(page, `SELECT string_agg(enumlabel, ',' ORDER BY enumsortorder) FROM pg_enum`)).toBe(
    'happy,sad',
  )
})

test('dropping a table lists what depends on it; CASCADE is a choice', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/t/orders/structure`)
  await page.getByTestId('designer-drop').click()
  const drop = page.getByTestId('drop-dialog')
  await expect(page.getByTestId('drop-dependents')).toContainText('big_orders')
  await expect(page.getByTestId('drop-dependents')).toContainText('order_totals')
  // without CASCADE the plan is refused, and nothing can be run
  await expect(drop).toContainText(/cannot be dropped on its own/)
  await expect(page.getByTestId('drop-go')).toBeDisabled()
  await shot(page, 'table-drop')
  await drop.locator('[data-field="cascade"]').check()
  await expect(drop).toContainText('DROP TABLE')
  await expect(drop).toContainText('CASCADE')
  await expect(drop.locator('[data-safety="destructive"]').first()).toBeVisible()
  await shot(page, 'table-drop-cascade')
  await page.getByTestId('drop-go').click()
  await expect(page).toHaveURL(/\/schema\/shop\/?$/)
  expect(
    await q(
      page,
      `SELECT count(*)::text FROM pg_class WHERE relname IN ('orders','big_orders','order_totals')`,
    ),
  ).toBe('0')
})
