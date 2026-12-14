import { type Locator, type Page, expect, test } from '@playwright/test'
import { DROP, E2E_PORT, login, runSql } from './fixtures.ts'

/**
 * Structure on a SQL Server through the forms: a table with its columns, keys, indexes and checks,
 * a view, a procedure with its Execute form, a sequence, a database; a copy of a table, a relation
 * drawn in the Designer, find and replace, normalization, and the notice of a table without a key.
 * Every change shows its statements before it runs.
 */
const DBS = `bmas_e2e_ddl_${E2E_PORT}_${process.pid}`
const MADE = `${DBS}_made`
const COPIED = `${DBS}_copied`
const shop = `/s/1/db/${DBS}/schema/shop`

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage({ baseURL: `http://127.0.0.1:${E2E_PORT}` })
  await login(page)
  await runSql(page, [DROP(DBS), DROP(MADE), DROP(`${MADE}_2`), DROP(COPIED), `CREATE DATABASE [${DBS}]`])
  await runSql(
    page,
    [
      'CREATE SCHEMA shop',
      'CREATE SCHEMA archive',
      'CREATE TABLE shop.customers (id int NOT NULL CONSTRAINT customers_pk PRIMARY KEY, name nvarchar(40) NOT NULL)',
      "INSERT INTO shop.customers VALUES (1, N'Ada'), (2, N'Grace')",
      'CREATE TABLE shop.tags (id int NOT NULL CONSTRAINT tags_pk PRIMARY KEY, customer_id int NULL, label nvarchar(40) NULL)',
      "INSERT INTO shop.tags VALUES (1, 1, N'Paris'), (2, 1, N'Paris'), (3, 2, N'Lyon'), (4, 2, N'Parisville')",
      'CREATE TABLE shop.events (at datetime2 NULL, what nvarchar(20) NULL, n int NULL)',
      "INSERT INTO shop.events VALUES ('2026-01-01', N'start', 1), ('2026-01-02', N'stop', 2)",
      `CREATE TABLE shop.lines (order_id int NOT NULL, product_id int NOT NULL, product_name nvarchar(40) NULL,
         tag1 nvarchar(10) NULL, tag2 nvarchar(10) NULL, CONSTRAINT lines_pk PRIMARY KEY (order_id, product_id))`,
      "INSERT INTO shop.lines VALUES (1, 10, N'pen', N'a', N'b'), (1, 20, N'ink', N'c', NULL), (2, 10, N'pen', NULL, NULL)",
      `CREATE PROCEDURE shop.rename_customer @id int, @name nvarchar(40) = N'nobody', @changed int OUTPUT AS
         BEGIN SET NOCOUNT ON; UPDATE shop.customers SET name = @name WHERE id = @id; SET @changed = @@ROWCOUNT; RETURN 5 END`,
      'CREATE SEQUENCE shop.ticket AS int START WITH 100 INCREMENT BY 5',
    ],
    DBS,
  )
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await browser.newPage({ baseURL: `http://127.0.0.1:${E2E_PORT}` })
  await login(page)
  await runSql(page, [DROP(DBS), DROP(MADE), DROP(`${MADE}_2`), DROP(COPIED)])
  await page.close()
})

/** The first cell of the first row of a query, as text ('' when there is none). */
async function scalar(page: Page, text: string, database = DBS): Promise<string> {
  const token = (await page.context().cookies()).find((c) => c.name === 'bma_token')?.value ?? ''
  const res = await page.request.post(`/api/servers/1/databases/${encodeURIComponent(database)}/execute`, {
    headers: { 'X-BMA-Token': token },
    data: { query: { language: 'sql:mssql', text } },
  })
  const body = (await res.json()) as {
    statements: { error: { message: string } | null; rows: unknown[][] }[]
  }
  const last = body.statements.at(-1)
  if (last === undefined || last.error !== null) throw new Error(`${last?.error?.message}: ${text}`)
  const v = last.rows[0]?.[0]
  return v === null || v === undefined ? '' : String(v)
}

async function confirmChange(page: Page, ...expected: (string | RegExp)[]): Promise<void> {
  const dialog = page.getByTestId('change-dialog')
  await expect(dialog).toBeVisible()
  for (const e of expected) await expect(dialog).toContainText(e)
  const understood = page.getByTestId('plan-understood')
  await expect(page.getByTestId('plan-view')).toBeVisible()
  if ((await understood.count()) > 0) await understood.check()
  await page.getByTestId('change-go').click()
  await expect(dialog).toHaveCount(0)
}

async function setField(page: Page, name: string, value: string | boolean): Promise<void> {
  const field = page.locator(`[data-field="${name}"]`).last()
  await expect(field).toBeVisible()
  if (typeof value === 'boolean') await field.setChecked(value)
  else if ((await field.evaluate((e) => e.tagName)) === 'SELECT') await field.selectOption(value)
  else await field.fill(value)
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

const columnsOf = (page: Page, table: string) =>
  scalar(
    page,
    `SELECT STRING_AGG(CONCAT(c.name, ':', TYPE_NAME(c.user_type_id)), ',') WITHIN GROUP (ORDER BY c.column_id)
       FROM sys.columns AS c WHERE c.object_id = OBJECT_ID(N'${table}')`,
  )

test('a table is created from the schema page, with an identity, a default and a key', async ({ page }) => {
  await login(page)
  await page.goto(shop)
  await page.locator('[data-create="table"]').click()
  await expect(page.getByTestId('object-editor')).toHaveAttribute('data-kind', 'table')
  await setField(page, 'name', 'orders')
  for (let i = 0; i < 3; i++) await page.getByTestId('list-columns-add').click()
  await fillRow(page, 'columns', 0, { name: 'id', type: 'int', notNull: true, primaryKey: true })
  await fillRow(page, 'columns', 1, { name: 'customer_id', type: 'int', notNull: true })
  await fillRow(page, 'columns', 2, { name: 'total', type: 'decimal(10,2)', default: '0' })
  await expect(page.locator('datalist#engine-type-names option[value="nvarchar"]')).toHaveCount(1)
  await row(page, 'columns', 0).locator('[data-action="more"]').click()
  await page.locator('[data-row-more="0"] [data-field="identity"]').setChecked(true)
  await page.locator('[data-row-more="0"] [data-field="comment"]').fill('The order number')
  await setField(page, 'comment', 'What was bought')
  await page.getByTestId('object-submit').click()
  const plan = page.getByTestId('plan-view')
  await expect(plan).toContainText('CREATE TABLE [shop].[orders]')
  await expect(plan).toContainText('[id] int IDENTITY(1,1) NOT NULL')
  await expect(plan).toContainText('sp_addextendedproperty')
  // nothing ran yet
  expect(await scalar(page, "SELECT OBJECT_ID(N'shop.orders')")).toBe('')
  await confirmChange(page, 'CREATE TABLE')
  expect(await columnsOf(page, 'shop.orders')).toBe('id:int,customer_id:int,total:decimal')
  expect(
    await scalar(
      page,
      "SELECT CONVERT(nvarchar(100), value) FROM sys.extended_properties WHERE major_id = OBJECT_ID(N'shop.orders') AND minor_id = 0",
    ),
  ).toBe('What was bought')
})

test('a table is altered: a column renamed and retyped with its default kept, one added; rows survive', async ({
  page,
}) => {
  await login(page)
  await runSql(page, ['INSERT INTO shop.orders (customer_id, total) VALUES (1, 12.50), (2, 99)'], DBS)
  await page.goto(`${shop}/t/orders/structure`)
  await page.getByTestId('designer-edit').click()
  await expect(page.getByTestId('object-editor')).toHaveAttribute('data-kind', 'table')
  await expect(row(page, 'columns', 2).locator('[data-field="name"]')).toHaveValue('total')
  await fillRow(page, 'columns', 2, { name: 'amount', type: 'decimal(12,2)' })
  await expect(row(page, 'columns', 2).getByTestId('list-renamed')).toContainText('total')
  await page.getByTestId('list-columns-add').click()
  await fillRow(page, 'columns', 3, { name: 'note', type: 'nvarchar(100)' })
  await page.getByTestId('object-submit').click()
  const plan = page.getByTestId('plan-view')
  await expect(plan).toContainText('sp_rename')
  await expect(plan).toContainText('ALTER COLUMN [amount] decimal(12,2)')
  await expect(plan).toContainText('ADD [note] nvarchar(100)')
  // the default bound to the column is dropped and put back around its change
  await expect(plan).toContainText('DROP CONSTRAINT')
  await confirmChange(page, 'ALTER TABLE')
  await expect(page.locator('tr[data-column="amount"]')).toBeVisible()
  expect(await columnsOf(page, 'shop.orders')).toBe('id:int,customer_id:int,amount:decimal,note:nvarchar')
  expect(await scalar(page, 'SELECT CONVERT(varchar(20), SUM(amount)) FROM shop.orders')).toBe('111.50')
  expect(
    await scalar(
      page,
      "SELECT COUNT(*) FROM sys.default_constraints WHERE parent_object_id = OBJECT_ID(N'shop.orders')",
    ),
  ).toBe('1')
})

test('dropping a column waits for a tick', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/t/orders/structure`)
  await page.locator('tr[data-column="note"] [data-action="column-drop"]').click()
  const plan = page.getByTestId('plan-view')
  await expect(plan).toContainText('DROP COLUMN [note]')
  await expect(page.getByTestId('change-go')).toBeDisabled()
  await page.getByTestId('plan-understood').check()
  await page.getByTestId('change-go').click()
  await expect(page.locator('tr[data-column="note"]')).toHaveCount(0)
  expect(await columnsOf(page, 'shop.orders')).toBe('id:int,customer_id:int,amount:decimal')
})

test('a foreign key, a check and an index with included columns are added from their forms; one is dropped', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${shop}/t/orders/structure`)
  const constraints = page.getByTestId('designer-constraint')
  const builder = page.getByTestId('constraint-builder')
  await page.locator('[data-create="constraint"]').first().click()
  await setField(page, 'name', 'orders_customer_fk')
  await expect(builder).toHaveAttribute('data-mode', 'parts')
  await builder.locator('[data-field="constraintType"]').selectOption('foreign')
  await builder.locator('[data-picker="columns"] select').selectOption('customer_id')
  await builder.locator('[data-field="table"]').selectOption({ label: 'shop.customers' })
  await builder.locator('[data-picker="refColumns"] select').selectOption('id')
  await builder.locator('[data-field="onDelete"]').selectOption('cascade')
  // what SQL Server has no word for is not asked
  await expect(builder.locator('[data-field="deferrable"]')).toHaveCount(0)
  await expect(builder.locator('[data-field="matchFull"]')).toHaveCount(0)
  await page.getByTestId('object-submit').click()
  await confirmChange(
    page,
    'FOREIGN KEY ([customer_id]) REFERENCES [shop].[customers] ([id]) ON DELETE CASCADE',
  )
  await expect(constraints.locator('[data-object="orders_customer_fk"]')).toContainText('FOREIGN KEY')
  expect(
    await scalar(
      page,
      "SELECT delete_referential_action_desc FROM sys.foreign_keys WHERE name = N'orders_customer_fk'",
    ),
  ).toBe('CASCADE')

  await constraints.locator('[data-create="constraint"]').click()
  await setField(page, 'name', 'orders_amount_check')
  await builder.locator('[data-field="constraintType"]').selectOption('check')
  await builder.locator('[data-field="expression"]').fill('amount >= 0')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'CHECK (amount >= 0)')
  await expect(constraints.locator('[data-object="orders_amount_check"]')).toBeVisible()

  // the constraint opens in its parts again
  await constraints.locator('[data-object="orders_customer_fk"] [data-action="edit"]').click()
  await expect(builder).toHaveAttribute('data-mode', 'parts')
  await expect(builder.locator('[data-field="table"] option:checked')).toHaveText('shop.customers')
  await page.keyboard.press('Escape')

  await page.locator('[data-create="index"]').first().click()
  await expect(page.getByTestId('object-editor')).toHaveAttribute('data-kind', 'index')
  await setField(page, 'name', 'orders_by_customer')
  const key = page.getByTestId('index-builder')
  await key.locator('[data-index-column="0"] [data-field="expression"]').fill('customer_id')
  await page.getByTestId('index-column-add').click()
  await key.locator('[data-index-column="1"] [data-field="expression"]').fill('amount')
  await key.locator('[data-index-column="1"] [data-field="order"]').selectOption('desc')
  // SQL Server orders NULLs one way only
  await expect(key.locator('[data-field="nulls"]')).toHaveCount(0)
  await setField(page, 'where', 'amount > 0')
  await page.getByTestId('object-submit').click()
  await confirmChange(
    page,
    'CREATE NONCLUSTERED INDEX [orders_by_customer] ON [shop].[orders] ([customer_id], [amount] DESC)',
    'WHERE amount > 0',
  )
  const indexes = page.getByTestId('designer-index')
  await expect(indexes.locator('[data-object="orders_by_customer"]')).toBeVisible()
  expect(
    await scalar(page, "SELECT filter_definition FROM sys.indexes WHERE name = N'orders_by_customer'"),
  ).toBe('([amount]>(0))')

  await indexes.locator('[data-object="orders_by_customer"] [data-action="drop"]').click()
  await expect(page.getByTestId('drop-dialog')).toContainText(
    'DROP INDEX [orders_by_customer] ON [shop].[orders]',
  )
  await page.getByTestId('drop-go').click()
  await expect(indexes.locator('[data-object="orders_by_customer"]')).toHaveCount(0)
})

test('a view is created from its statement, which starts as a template', async ({ page }) => {
  await login(page)
  await page.goto(shop)
  await page.locator('[data-create="view"]').click()
  await setField(page, 'name', 'big_orders')
  await expect(page.locator('[data-field="definition"]').last()).toHaveValue(/^CREATE VIEW/)
  // the name in the statement follows the Name field
  await setField(page, 'definition', 'CREATE VIEW v AS SELECT id, amount FROM shop.orders WHERE amount > 50')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'CREATE VIEW [shop].[big_orders]')
  expect(await scalar(page, 'SELECT COUNT(*) FROM shop.big_orders')).toBe('1')
})

test('the page of a procedure: its parameters, and an Execute form with the return value and what comes out', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${shop}/o/procedure/rename_customer`)
  await expect(page.getByTestId('engine-object')).toHaveAttribute('data-kind', 'procedure')
  await expect(page.getByTestId('engine-object')).toContainText('@changed')
  const form = page.getByTestId('engine-call-form')
  const modes = form.getByTestId('engine-call-mode')
  const values = form.getByTestId('engine-call-value')
  // the parameter with a default starts left out, and so does the one that comes out (it may be given a value)
  await expect(modes).toHaveCount(3)
  await expect(modes.nth(0)).toHaveValue('value')
  await expect(modes.nth(1)).toHaveValue('default')
  await expect(modes.nth(2)).toHaveValue('default')
  await values.nth(0).fill('2')
  const statement = page.getByTestId('engine-call-statement')
  await expect(statement).toContainText('EXEC @return_value = [shop].[rename_customer]')
  await expect(statement).toContainText('@changed = @changed OUTPUT')
  await page.getByTestId('engine-call-open').click()
  await expect(page).toHaveURL(new RegExp(`${shop}/sql\\?sql=`))
  await page.getByTestId('engine-run').click()
  const result = page.getByTestId('engine-result-grid-table')
  await expect(result.locator('tr[data-row="0"] td[data-column="Return value"]')).toHaveText('5')
  await expect(result.locator('tr[data-row="0"] td[data-column="@changed"]')).toHaveText('1')
  expect(await scalar(page, 'SELECT name FROM shop.customers WHERE id = 2')).toBe('nobody')
})

test('a sequence: in the tree and the search, its page, and its form', async ({ page }) => {
  await login(page)
  await page.goto(shop)
  await page.locator('[data-kind-section="sequence"] [data-name="ticket"] a').first().click()
  await expect(page).toHaveURL(new RegExp(`${shop}/o/sequence/ticket$`))
  await expect(page.getByTestId('engine-object')).toHaveAttribute('data-kind', 'sequence')
  const facts = page.getByTestId('engine-object-facts')
  await expect(facts.locator('tr', { hasText: 'Increment' })).toContainText('5')
  await expect(facts.locator('tr', { hasText: 'Start' })).toContainText('100')
  await expect(page.getByTestId('engine-object-definition')).toContainText('CREATE SEQUENCE [shop].[ticket]')
  await expect(page.locator('#bma_engine_tree [data-kind="sequence"][data-name="ticket"]')).toBeVisible()

  await page.goto(shop)
  await page.locator('[data-create="sequence"]').click()
  await setField(page, 'name', 'invoice')
  await setField(page, 'start', '10')
  await page.getByTestId('object-submit').click()
  await confirmChange(page, 'CREATE SEQUENCE [shop].[invoice]')
  expect(
    await scalar(page, "SELECT CONVERT(varchar(20), start_value) FROM sys.sequences WHERE name = N'invoice'"),
  ).toBe('10')
})

test('a table is copied with its rows into another schema, from the Operations page', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/t/tags`)
  await page.locator('#topmenu [data-tab="operation"]').click()
  const copy = page.getByTestId('operations-copy')
  await expect(copy.getByTestId('copy-name')).toHaveValue('tags_copy')
  await copy.getByTestId('copy-schema').fill('archive')
  await copy.getByTestId('copy-name').fill('tags_kept')
  await expect(copy).toContainText('CREATE TABLE [archive].[tags_kept]')
  await expect(copy).toContainText('INSERT INTO [archive].[tags_kept]')
  await copy.getByTestId('copy-run').click()
  await expect(page).toHaveURL(/\/schema\/archive\/t\/tags_kept/)
  expect(await scalar(page, 'SELECT COUNT(*) FROM archive.tags_kept')).toBe('4')

  await page.goto(`${shop}/t/tags`)
  await page.locator('#topmenu [data-tab="operation"]').click()
  const again = page.getByTestId('operations-copy')
  await again.getByTestId('copy-name').fill('tags_empty')
  await again.getByTestId('copy-content').getByLabel('Structure only').check()
  await expect(again).not.toContainText('INSERT INTO')
  await again.getByTestId('copy-run').click()
  await expect(page).toHaveURL(/\/t\/tags_empty/)
  expect(await scalar(page, 'SELECT COUNT(*) FROM shop.tags_empty')).toBe('0')
})

test('a table is emptied from the Operations page after its statement is shown', async ({ page }) => {
  await login(page)
  await page.goto(`/s/1/db/${DBS}/schema/archive/t/tags_kept`)
  await page.locator('#topmenu [data-tab="operation"]').click()
  const empty = page.getByTestId('operations-empty')
  await expect(empty).toContainText('TRUNCATE TABLE [archive].[tags_kept]')
  await empty.getByTestId('empty-run').click()
  const question = page.locator('#functionConfirmModal')
  await expect(question).toContainText('TRUNCATE TABLE [archive].[tags_kept]')
  expect(await scalar(page, 'SELECT COUNT(*) FROM archive.tags_kept')).toBe('4')
  await question.getByRole('button', { name: 'OK' }).click()
  await expect.poll(() => scalar(page, 'SELECT COUNT(*) FROM archive.tags_kept')).toBe('0')
  expect(await scalar(page, "SELECT COUNT(*) FROM sys.tables WHERE name = N'tags_kept'")).toBe('1')
})

test('a database is copied under a new name through its dump', async ({ page }) => {
  await login(page)
  await page.goto(`/s/1/db/${DBS}/operations`)
  const copy = page.getByTestId('operations-copy')
  await expect(copy.getByTestId('copy-name')).toHaveValue(`${DBS}_copy`)
  await copy.getByTestId('copy-name').fill(COPIED)
  await expect(copy).toContainText(`CREATE DATABASE [${COPIED}]`)
  await copy.getByTestId('copy-run').click()
  await expect(page).toHaveURL(new RegExp(`/db/${COPIED}(/|$)`), { timeout: 60_000 })
  expect(await scalar(page, 'SELECT COUNT(*) FROM shop.customers', COPIED)).toBe('2')
  expect(
    await scalar(page, "SELECT COUNT(*) FROM sys.procedures WHERE name = N'rename_customer'", COPIED),
  ).toBe('1')
})

test('a foreign key is drawn in the Designer and runs after its statement is shown; it is dropped the same way', async ({
  page,
}) => {
  const fks = () =>
    scalar(
      page,
      "SELECT ISNULL(STRING_AGG(name, ','), '') FROM sys.foreign_keys WHERE parent_object_id = OBJECT_ID(N'shop.tags')",
    )
  await login(page)
  await page.goto(`${shop}/designer`)
  await expect(page.locator('[id="shop.tags"]')).toBeVisible()
  const menu = async (id: string) => {
    await page.locator(`#${id}`).click({ force: true })
    await page.mouse.move(1300, 850)
  }
  await menu('erdArrange')
  expect(await fks()).toBe('')
  await menu('rel_button')
  await page.locator('[id="shop.customers.id"]').click()
  await page.locator('[id="shop.tags.customer_id"]').click()
  await page.locator('#ok_new_rel_panel').click()
  const dialog = page.getByTestId('erd-relation-dialog')
  await expect(dialog).toContainText('ALTER TABLE [shop].[tags]')
  await expect(dialog).toContainText('FOREIGN KEY ([customer_id]) REFERENCES [shop].[customers] ([id])')
  expect(await fks()).toBe('')
  await page.getByTestId('erd-relation-go').click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(fks).toBe('FK_tags_customers_customer_id')

  const token = (await page.context().cookies()).find((c) => c.name === 'bma_token')?.value ?? ''
  const drop = (apply: boolean) =>
    page.request.post(`/api/servers/1/databases/${DBS}/designer/relation`, {
      headers: { 'X-BMA-Token': token },
      data: {
        action: 'drop',
        apply,
        owner: 'shop',
        table: 'tags',
        constraint: 'FK_tags_customers_customer_id',
      },
    })
  const preview = await drop(false)
  expect(preview.ok()).toBe(true)
  expect(JSON.stringify(await preview.json())).toContain('DROP CONSTRAINT [FK_tags_customers_customer_id]')
  expect(await fks()).toBe('FK_tags_customers_customer_id')
  expect((await drop(true)).ok()).toBe(true)
  expect(await fks()).toBe('')
})

test('find and replace previews the values it changes, then replaces them', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/t/tags/find-replace`)
  const form = page.getByTestId('engine-find-replace')
  await form.getByTestId('replace-column').selectOption('label')
  await form.getByTestId('replace-find').fill('Paris')
  await form.getByTestId('replace-with').fill('Rome')
  await page.getByTestId('replace-go').click()
  const preview = page.getByTestId('replace-preview')
  await expect(preview.locator('tbody tr')).toHaveCount(2)
  await expect(preview.locator('tbody tr').first().locator('td')).toHaveText(['2', 'Paris', 'Rome'])
  expect(await scalar(page, "SELECT COUNT(*) FROM shop.tags WHERE label LIKE N'Paris%'")).toBe('3')
  await page.getByTestId('replace-apply').click()
  await expect(page.getByTestId('replace-done')).toHaveAttribute('data-affected', '3')
  expect(await scalar(page, "SELECT STRING_AGG(label, ',') WITHIN GROUP (ORDER BY id) FROM shop.tags")).toBe(
    'Rome,Rome,Lyon,Romeville',
  )
  // a regular expression is offered where the server has them (SQL Server 2025)
  const major = Number(
    await scalar(page, "SELECT CONVERT(varchar(10), SERVERPROPERTY('ProductMajorVersion'))"),
  )
  await expect(form.getByTestId('replace-regex')).toHaveCount(major >= 17 ? 1 : 0)
})

test('the normalization wizard moves a repeating group, then what a part of the key decides', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${shop}/t/lines/operations`)
  await page.getByTestId('engine-normalize-link').click()
  await expect(page).toHaveURL(/t\/lines\/normalize$/)
  const wizard = page.getByTestId('engine-normalize')
  await expect(wizard.getByTestId('norm-key')).toContainText('order_id, product_id')
  const first = wizard.getByTestId('norm-1nf')
  await first.getByTestId('norm-group').getByLabel('tag1').check()
  await first.getByTestId('norm-group').getByLabel('tag2').check()
  await first.getByTestId('norm-group-table').fill('line_tags')
  await first.getByTestId('norm-group-field').fill('tag')
  await first.getByTestId('norm-group-run-preview').click()
  await expect(first.getByTestId('norm-group-run')).toContainText('INTO [shop].[line_tags]')
  await first.getByTestId('norm-group-run-apply').click()
  await expect(first.getByTestId('norm-group-run-done')).toBeVisible()
  expect(await scalar(page, 'SELECT COUNT(*) FROM shop.line_tags')).toBe('3')
  await expect(wizard.getByTestId('norm-table')).not.toContainText('tag1')
  const second = wizard.getByTestId('norm-2nf')
  await second.getByTestId('norm-find').click()
  const dep = second.locator('[data-dependency="product_id"]')
  await expect(dep).toContainText('product_name')
  await dep.getByTestId('norm-split-table').fill('products')
  await dep.getByTestId('norm-split-run-apply').click()
  await expect(dep.getByTestId('norm-split-run-done')).toBeVisible()
  expect(
    await scalar(
      page,
      "SELECT STRING_AGG(CONCAT(product_id, '=', product_name), ',') WITHIN GROUP (ORDER BY product_id) FROM shop.products",
    ),
  ).toBe('10=pen,20=ink')
})

test('a table without a key says that its rows come in no steady order, until a sort is chosen', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${shop}/t/events`)
  await expect(page.getByTestId('engine-grid-table')).toBeVisible()
  await expect(page.getByTestId('engine-unstable-order')).toBeVisible()
  await page.goto(`${shop}/t/events?sort=n`)
  await expect(page.getByTestId('engine-grid-table')).toBeVisible()
  await expect(page.getByTestId('engine-unstable-order')).toHaveCount(0)
  // a table with a key has no such notice
  await page.goto(`${shop}/t/customers`)
  await expect(page.getByTestId('engine-grid-table')).toBeVisible()
  await expect(page.getByTestId('engine-unstable-order')).toHaveCount(0)
})

test('a table is dropped from its page after its statement is shown', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/t/tags_empty/structure`)
  await page.getByTestId('designer-drop').click()
  await expect(page.getByTestId('drop-dialog')).toContainText('DROP TABLE [shop].[tags_empty]')
  expect(await scalar(page, "SELECT OBJECT_ID(N'shop.tags_empty')")).not.toBe('')
  await page.getByTestId('drop-go').click()
  await expect(page.getByTestId('drop-dialog')).toHaveCount(0)
  await expect.poll(() => scalar(page, "SELECT ISNULL(OBJECT_ID(N'shop.tags_empty'), 0)")).toBe('0')
})

test('zoom search plots two columns of the rows a condition selects', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/t/orders/search`)
  await page.getByTestId('engine-search-pills').getByRole('link', { name: 'Zoom search' }).click()
  await expect(page).toHaveURL(/t\/orders\/zoom-search$/)
  const form = page.getByTestId('engine-zoom-search')
  await form.getByTestId('zoom-x').selectOption('id')
  await form.getByTestId('zoom-y').selectOption('amount')
  await page.getByTestId('zoom-go').click()
  const result = page.getByTestId('zoom-result')
  await expect(result).toHaveAttribute('data-records', '2')
  await expect(result).toHaveAttribute('data-points', '2')
  await form.getByTestId('zoom-y-op').selectOption('gt')
  await form.getByTestId('zoom-y-value').fill('50')
  await page.getByTestId('zoom-go').click()
  await expect(result).toHaveAttribute('data-records', '1')
})

test('a database is created, renamed and dropped by its name', async ({ page }) => {
  const exists = (name: string) => scalar(page, `SELECT ISNULL(DB_ID(N'${name}'), 0)`)
  await login(page)
  await page.goto('/s/1/databases')
  await page.locator('[data-create="database"]').click()
  await expect(page.getByTestId('object-editor')).toHaveAttribute('data-kind', 'database')
  await setField(page, 'name', MADE)
  await page.getByTestId('object-submit').click()
  await confirmChange(page, `CREATE DATABASE [${MADE}]`)
  await expect.poll(() => exists(MADE)).not.toBe('0')

  await page.goto(`/s/1/db/${MADE}`)
  await page.locator('#topmenu [data-tab="operation"]').click()
  await page.getByTestId('operations-edit').click()
  await setField(page, 'name', `${MADE}_2`)
  await page.getByTestId('object-submit').click()
  await confirmChange(page, `ALTER DATABASE [${MADE}] MODIFY NAME = [${MADE}_2]`)
  await expect.poll(() => exists(`${MADE}_2`)).not.toBe('0')
  expect(await exists(MADE)).toBe('0')

  await page.goto(`/s/1/db/${MADE}_2`)
  await page.locator('#topmenu [data-tab="operation"]').click()
  await page.getByTestId('operations-drop').click()
  const drop = page.getByTestId('drop-dialog')
  await expect(drop).toContainText(`DROP DATABASE [${MADE}_2]`)
  await page.getByTestId('drop-go').click()
  await expect(page).toHaveURL(/\/s\/1\/?(databases)?$/)
  await expect.poll(() => exists(`${MADE}_2`)).toBe('0')
})
