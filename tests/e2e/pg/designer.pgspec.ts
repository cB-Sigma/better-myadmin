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
  // the designer of a table is a page of its own, under the Structure tab
  await expect(page).toHaveURL(/\/t\/orders\/structure\?design=1$/)
  await expect(page.getByTestId('object-editor-page')).toBeVisible()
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
  // done: back on the structure, which shows the columns as they are now
  await expect(page).toHaveURL(/\/t\/orders\/structure$/)
  await expect(page.locator('tr[data-column="amount"]')).toBeVisible()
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
  // each column has its actions on its row; Drop asks with the statements it means
  await page.locator('tr[data-column="note"] [data-action="column-drop"]').click()
  const plan = page.getByTestId('plan-view')
  await expect(plan).toContainText('DROP COLUMN note')
  await expect(plan.locator('[data-safety="destructive"]').first()).toBeVisible()
  await expect(page.getByTestId('change-go')).toBeDisabled()
  await shot(page, 'column-drop-preview')
  await page.getByTestId('plan-understood').check()
  await confirmChange(page, 'DROP COLUMN')
  await expect(page.locator('tr[data-column="note"]')).toHaveCount(0)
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
  const builder = page.getByTestId('constraint-builder')
  await page.locator('[data-create="constraint"]').first().click()
  await setField(page, 'name', 'orders_pkey')
  // a constraint is put together from its parts: its kind and the columns of the table
  await expect(builder).toHaveAttribute('data-mode', 'parts')
  await builder.locator('[data-field="constraintType"]').selectOption('primary')
  await builder.locator('[data-picker="columns"] select').selectOption('id')
  await expect(builder.locator('[data-picked="id"]')).toBeVisible()
  await shot(page, 'constraint-primary')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'ADD CONSTRAINT orders_pkey PRIMARY KEY (id)')
  await expect(constraints.locator('[data-object="orders_pkey"]')).toBeVisible()

  await constraints.locator('[data-create="constraint"]').click()
  await setField(page, 'name', 'orders_customer_fk')
  await builder.locator('[data-field="constraintType"]').selectOption('foreign')
  await builder.locator('[data-picker="columns"] select').selectOption('customer_id')
  // the referenced table and its columns come from the catalogue
  await builder.locator('[data-field="table"]').selectOption({ label: 'shop.customers' })
  await builder.locator('[data-picker="refColumns"] select').selectOption('id')
  await builder.locator('[data-field="onDelete"]').selectOption('cascade')
  await shot(page, 'constraint-foreign')
  // the same thing as SQL, behind a switch
  await page.getByTestId('builder-as-sql').check()
  await expect(page.locator('[data-field="definition"]').last()).toHaveValue(
    'FOREIGN KEY (customer_id) REFERENCES shop.customers(id) ON DELETE CASCADE',
  )
  await page.getByTestId('builder-as-sql').uncheck()
  await expect(builder.locator('[data-picked="customer_id"]')).toBeVisible()
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'FOREIGN KEY (customer_id) REFERENCES shop.customers')
  await expect(constraints.locator('[data-object="orders_customer_fk"]')).toContainText('FOREIGN KEY')
  expect(
    await q(
      page,
      `SELECT confdeltype::text FROM pg_constraint WHERE conrelid='shop.orders'::regclass AND contype='f'`,
    ),
  ).toBe('c')

  // a check is its expression
  await constraints.locator('[data-create="constraint"]').click()
  await setField(page, 'name', 'orders_amount_check')
  await builder.locator('[data-field="constraintType"]').selectOption('check')
  await builder.locator('[data-field="expression"]').fill('amount >= 0')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'CHECK (amount >= 0)')
  // the constraint of the table opens in its parts again
  await constraints.locator('[data-object="orders_customer_fk"] [data-action="edit"]').click()
  await expect(builder).toHaveAttribute('data-mode', 'parts')
  await expect(builder.locator('[data-field="table"]')).toHaveValue('["shop","customers"]')
  await expect(builder.locator('[data-field="table"] option:checked')).toHaveText('shop.customers')
  await expect(builder.locator('[data-field="onDelete"]')).toHaveValue('cascade')
  await page.keyboard.press('Escape')

  const indexes = page.getByTestId('designer-index')
  // the index of the primary key is shown by its constraint: there is no second, read-only list
  await expect(page.getByTestId('engine-indexes')).toHaveCount(0)
  await page.getByTestId('designer-add').locator('[data-create="index"]').click()
  await expect(page.getByTestId('object-editor')).toHaveAttribute('data-kind', 'index')
  await setField(page, 'name', 'orders_customer_idx')
  // the key of an index: a column or an expression per row, each with its order
  const key = page.getByTestId('index-builder')
  await key.locator('[data-index-column="0"] [data-field="expression"]').fill('customer_id')
  await page.getByTestId('index-column-add').click()
  await key.locator('[data-index-column="1"] [data-field="expression"]').fill('amount')
  await key.locator('[data-index-column="1"] [data-field="order"]').selectOption('desc')
  await key.locator('[data-index-column="1"] [data-field="nulls"]').selectOption('last')
  await shot(page, 'index-create')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'CREATE INDEX orders_customer_idx', 'customer_id, amount DESC NULLS LAST')
  await expect(indexes.locator('[data-object="orders_customer_idx"]')).toBeVisible()
  await expect(indexes).toContainText('Indexes')
  // what the table has nothing of takes one row, not a section each
  await expect(page.getByTestId('designer-add').locator('[data-create]')).toHaveText([
    /Trigger/,
    /Rule/,
    /Policy/,
  ])
  await expect(page.getByTestId('designer-trigger')).toHaveCount(0)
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
  // a function is its arguments, what it returns, how it runs and its body
  const routine = page.getByTestId('routine-builder')
  await expect(routine).toHaveAttribute('data-mode', 'parts')
  await page.getByTestId('routine-arg-add').click()
  await routine.locator('[data-arg="0"] [data-field="argName"]').fill('n')
  await routine.locator('[data-arg="0"] [data-field="argType"]').fill('integer')
  await routine.locator('[data-field="returns"]').fill('integer')
  await routine.locator('[data-field="language"]').fill('sql')
  await routine.locator('[data-field="volatility"]').selectOption('immutable')
  await routine.locator('[data-field="body"]').fill(' SELECT n * 2 ')
  await shot(page, 'function-create')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'FUNCTION shop.twice')
  expect(await q(page, 'SELECT shop.twice(21)::text')).toBe('42')

  await page.goto(`${shop}/objects/function`)
  await page.locator('[data-object="twice(n integer)"] [data-action="edit"]').click()
  // what the server prints for the function reads back into the same parts
  await expect(routine).toHaveAttribute('data-mode', 'parts')
  await expect(routine.locator('[data-arg="0"] [data-field="argType"]')).toHaveValue('integer')
  await expect(routine.locator('[data-field="volatility"]')).toHaveValue('immutable')
  await shot(page, 'function-edit')
  await page.getByTestId('builder-as-sql').check()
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
  await expect(page.getByTestId('routine-builder')).toHaveAttribute('data-mode', 'parts')
  await expect(
    page.getByTestId('routine-builder').locator('[data-arg="0"] [data-field="argDefault"]'),
  ).toHaveValue('7')
  await page.getByTestId('builder-as-sql').check()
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
  await page.getByTestId('designer-add').locator('[data-create="trigger"]').click()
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
  await page.locator('[data-create="index"]').first().click()
  await setField(page, 'name', 'order_totals_customer')
  await setField(page, 'unique', true)
  // the key can be typed as SQL as well
  await page.getByTestId('builder-as-sql').check()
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

test('columns from the structure page: Change opens the designer on that column, Add column on a new one', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${shop}/t/orders/structure`)
  await page.locator('tr[data-column="amount"] [data-action="column-change"]').click()
  await expect(page).toHaveURL(/structure\?design=1&column=amount$/)
  // the row of the column is open on its less common fields
  await expect(page.locator('[data-row-more="2"] [data-field="comment"]')).toBeVisible()
  await page.locator('[data-row-more="2"] [data-field="comment"]').fill('What was paid')
  // leaving with unsaved changes is asked about
  const asked: string[] = []
  page.once('dialog', (d) => {
    asked.push(d.message())
    void d.dismiss()
  })
  await page.getByTestId('object-cancel').click()
  await expect.poll(() => asked.length).toBe(1)
  expect(asked[0]).toContain('unsaved changes')
  await expect(page).toHaveURL(/design=1&column=amount$/)
  page.once('dialog', (d) => void d.accept())
  await page.getByTestId('object-cancel').click()
  await expect(page).toHaveURL(/structure$/)

  await page.getByTestId('engine-column-add').click()
  await expect(page).toHaveURL(/structure\?design=1&add=1$/)
  await expect(row(page, 'columns', 3).locator('[data-field="name"]')).toBeFocused()
  await fillRow(page, 'columns', 3, { name: 'paid_on', type: 'date' })
  // generated and identity columns are among the less common fields of a column
  await row(page, 'columns', 3).locator('[data-action="more"]').click()
  await expect(page.locator('[data-row-more="3"] [data-field="identity"]')).toBeVisible()
  await expect(page.locator('[data-row-more="3"] [data-field="generated"]')).toBeVisible()
  await shot(page, 'table-designer-page')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'ADD COLUMN paid_on date')
  await expect(page).toHaveURL(/structure$/)
  await expect(page.locator('tr[data-column="paid_on"]')).toBeVisible()
  // the address of the designer can be opened as it is
  await page.goto(`${shop}/t/orders/structure?design=1&column=paid_on`)
  await expect(page.locator('[data-row-more="3"] [data-field="comment"]')).toBeVisible()
})

test('a partitioned table shows its key, which cannot be changed', async ({ page }) => {
  await login(page)
  await runSql(page, 'CREATE TABLE shop.events (at date NOT NULL, what text) PARTITION BY RANGE (at)', DBD)
  await page.goto(`${shop}/t/events/structure?design=1`)
  const key = page.locator('[data-field="partitionBy"]').last()
  await expect(key).toHaveValue(/RANGE \(at\)/)
  await expect(key).toBeDisabled()
  await expect(page.locator('[data-fixed]')).toContainText('cannot be changed')
  await shot(page, 'table-partition-fixed')
})

test('a rule and a policy are made from their forms', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/t/orders/structure`)
  await page.locator('[data-create="rule"]').first().click()
  await expect(page.getByTestId('object-editor')).toHaveAttribute('data-kind', 'rule')
  await setField(page, 'name', 'orders_keep')
  await setField(page, 'definition', 'CREATE RULE orders_keep AS ON DELETE TO shop.orders DO INSTEAD NOTHING')
  await shot(page, 'rule-create')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'CREATE RULE orders_keep')
  await expect(page.getByTestId('designer-rule').locator('[data-object="orders_keep"]')).toBeVisible()
  expect(await q(page, `SELECT count(*)::text FROM pg_rules WHERE rulename = 'orders_keep'`)).toBe('1')

  await page.locator('[data-create="policy"]').first().click()
  await expect(page.getByTestId('object-editor')).toHaveAttribute('data-kind', 'policy')
  await setField(page, 'name', 'own_orders')
  await setField(page, 'command', 'r')
  await setField(page, 'using', 'customer_id = 1')
  await shot(page, 'policy-create')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'CREATE POLICY own_orders ON shop.orders', 'USING (customer_id = 1)')
  const policies = page.getByTestId('designer-policy')
  await expect(policies.locator('[data-object="own_orders"]')).toBeVisible()
  await shot(page, 'table-structure-full')
  await policies.locator('[data-object="own_orders"] [data-action="drop"]').click()
  await expect(page.getByTestId('drop-dialog')).toContainText('DROP POLICY')
  await page.getByTestId('drop-go').click()
  await expect(policies).toHaveCount(0)
  await page.getByTestId('designer-rule').locator('[data-object="orders_keep"] [data-action="drop"]').click()
  await page.getByTestId('drop-go').click()
  await expect(page.getByTestId('designer-rule')).toHaveCount(0)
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
