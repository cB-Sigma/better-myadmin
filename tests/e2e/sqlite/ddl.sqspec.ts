import { type Locator, type Page, expect, test } from '@playwright/test'
import { ONE, PEOPLE, execute, signOn, watchFailures } from './fixtures.ts'

/**
 * The forms of a SQLite file a person may change: a table created and altered with its statements
 * shown first (by ALTER TABLE, or written again where SQLite has no ALTER for the change), a
 * relation drawn in the Designer, a copy within the file and into another, Empty, find and
 * replace and the zoom search. A file the person may only read has none of the forms, and the
 * server refuses what they would send.
 */
const shop = `/s/${ONE}/db/shop.db/schema/main`
const archive = `/s/${ONE}/db/archive/schema/main`

test.describe.configure({ mode: 'serial' })

const run = async (page: Page, text: string, database = 'shop.db') => {
  const r = await execute(page, ONE, database, text)
  if (r.error !== null) throw new Error(`${text}: ${r.error}`)
  return r.body.statements?.[0]?.rows ?? []
}
const scalar = async (page: Page, text: string, database = 'shop.db') =>
  String((await run(page, text, database))[0]?.[0] ?? '')

// what refers to the cities goes before them
const OWN = [
  'DROP VIEW IF EXISTS ddl_named',
  'DROP TABLE IF EXISTS ddl_people_kept',
  'DROP TABLE IF EXISTS ddl_people',
  'DROP TABLE IF EXISTS ddl_cities',
  'DROP TABLE IF EXISTS ddl_made',
]

test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage()
  await page.goto(`/s/${ONE}`)
  await expect(page.getByTestId('engine-home')).toBeVisible()
  for (const text of [
    ...OWN,
    'CREATE TABLE ddl_cities (name TEXT PRIMARY KEY)',
    "INSERT INTO ddl_cities VALUES ('Ulm'), ('Bonn')",
    'CREATE TABLE ddl_people (id INTEGER PRIMARY KEY, name TEXT NOT NULL, city TEXT, age INTEGER, height REAL)',
    'CREATE INDEX ddl_people_city ON ddl_people (city)',
    'CREATE TRIGGER ddl_people_named AFTER UPDATE OF name ON ddl_people BEGIN SELECT 1; END',
    'CREATE VIEW ddl_named AS SELECT id, name FROM ddl_people',
    "INSERT INTO ddl_people VALUES (1, 'Ann Lee', 'Ulm', 31, 1.7), (2, 'Bob Lee', 'Ulm', 45, 1.8), (9, 'Cy Poe', 'Bonn', 28, 1.6)",
  ])
    await run(page, text)
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await browser.newPage()
  await page.goto(`/s/${ONE}`)
  await expect(page.getByTestId('engine-home')).toBeVisible()
  for (const text of OWN) await run(page, text)
  await run(page, 'DROP TABLE IF EXISTS ddl_people_there', 'wal.db')
  await page.close()
})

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

/** Confirms the change dialog after checking the statements it shows. */
async function confirmChange(page: Page, ...expected: (string | RegExp)[]): Promise<void> {
  const dialog = page.getByTestId('change-dialog')
  await expect(dialog).toBeVisible()
  for (const e of expected) await expect(dialog).toContainText(e)
  await page.getByTestId('change-go').click()
  await expect(dialog).toHaveCount(0)
}

test('a table is created from the form, its statement shown first', async ({ page }) => {
  await page.goto(shop)
  await page.locator('[data-create="table"]').click()
  await expect(page.getByTestId('object-editor')).toHaveAttribute('data-kind', 'table')
  await page.locator('[data-field="name"]').last().fill('ddl_made')
  for (let i = 0; i < 2; i++) await page.getByTestId('list-columns-add').click()
  await fillRow(page, 'columns', 0, { name: 'id', type: 'INTEGER', primaryKey: true })
  await fillRow(page, 'columns', 1, { name: 'label', type: 'TEXT', notNull: true })
  await page.locator('[data-field="strict"]').last().setChecked(true)
  await page.getByTestId('object-submit').click()
  await expect(page.getByTestId('change-dialog')).toContainText('CREATE TABLE "main"."ddl_made"')
  // nothing ran yet
  expect(await scalar(page, "SELECT count(*) FROM sqlite_schema WHERE name = 'ddl_made'")).toBe('0')
  await confirmChange(page, 'STRICT')
  await expect
    .poll(() => scalar(page, "SELECT sql FROM sqlite_schema WHERE name = 'ddl_made'"))
    .toMatch(/"id" INTEGER PRIMARY KEY,\s+"label" TEXT NOT NULL\s*\) STRICT/)
})

test('a column gets another type: the table is written again, and what belongs to it stays', async ({
  page,
}) => {
  await page.goto(`${shop}/t/ddl_people/structure`)
  await page.getByTestId('designer-edit').click()
  await expect(page.getByTestId('object-editor')).toHaveAttribute('data-kind', 'table')
  await expect(row(page, 'columns', 2).locator('[data-field="name"]')).toHaveValue('city')
  await fillRow(page, 'columns', 2, { type: 'VARCHAR(40)' })
  await page.getByTestId('object-submit').click()
  // SQLite has no ALTER for a column's type: the statements of the whole rebuild are shown
  await confirmChange(
    page,
    'BEGIN',
    'CREATE TABLE "main"."bma_new_ddl_people"',
    'INSERT INTO "main"."bma_new_ddl_people"',
    'DROP TABLE "main"."ddl_people"',
    'CREATE INDEX "main".ddl_people_city',
    'CREATE TRIGGER "main".ddl_people_named',
    'foreign_key_check',
    'COMMIT',
  )
  await expect(page.locator('tr[data-column="city"]')).toContainText('VARCHAR(40)')
  expect(await scalar(page, "SELECT group_concat(id || ':' || name, ',') FROM ddl_people")).toBe(
    '1:Ann Lee,2:Bob Lee,9:Cy Poe',
  )
  expect(
    await scalar(
      page,
      "SELECT group_concat(name, ',') FROM (SELECT name FROM sqlite_schema WHERE name LIKE 'ddl\\_people\\_%' ESCAPE '\\' OR name = 'ddl_named' ORDER BY name)",
    ),
  ).toBe('ddl_named,ddl_people_city,ddl_people_named')
  expect(await scalar(page, 'SELECT count(*) FROM ddl_named')).toBe('3')
})

test('a column is added by ALTER TABLE', async ({ page }) => {
  await page.goto(`${shop}/t/ddl_people/structure`)
  await page.getByTestId('designer-edit').click()
  await expect(row(page, 'columns', 4).locator('[data-field="name"]')).toHaveValue('height')
  await page.getByTestId('list-columns-add').click()
  await fillRow(page, 'columns', 5, { name: 'note', type: 'TEXT' })
  await page.getByTestId('object-submit').click()
  const dialog = page.getByTestId('change-dialog')
  await expect(dialog).toContainText('ALTER TABLE "main"."ddl_people" ADD COLUMN "note" TEXT')
  await expect(dialog).not.toContainText('bma_new_')
  await confirmChange(page, 'ADD COLUMN')
  await expect(page.locator('tr[data-column="note"]')).toBeVisible()
})

/** A button of the Designer's side menu; the menu lies over the canvas, so the pointer leaves it. */
async function menu(page: Page, id: string): Promise<void> {
  await page.locator(`#${id}`).click({ force: true })
  await page.mouse.move(1300, 850)
}
const references = (page: Page) =>
  scalar(
    page,
    `SELECT coalesce(group_concat("from" || '>' || "table" || '.' || "to", ','), '') FROM pragma_foreign_key_list('ddl_people')`,
  )

test('a relation is drawn in the Designer and runs after its statements are shown', async ({ page }) => {
  await page.goto(`${shop}/designer`)
  await expect(page.locator('[id="main.ddl_people"]')).toBeVisible()
  await menu(page, 'erdArrange')
  expect(await references(page)).toBe('')
  await menu(page, 'rel_button')
  await page.locator('[id="main.ddl_cities.name"]').click()
  await page.locator('[id="main.ddl_people.city"]').click()
  await page.locator('#ok_new_rel_panel').click()
  const dialog = page.getByTestId('erd-relation-dialog')
  await expect(dialog).toContainText('REFERENCES "ddl_cities" ("name")')
  // SQLite adds a foreign key by writing the table again
  await expect(dialog).toContainText('CREATE TABLE "main"."bma_new_ddl_people"')
  expect(await references(page)).toBe('')
  await page.getByTestId('erd-relation-go').click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => references(page)).toBe('city>ddl_cities.name')
  expect(await scalar(page, 'SELECT count(*) FROM ddl_people')).toBe('3')
})

test('a table is copied within its file and into another file, then emptied', async ({ page }) => {
  await page.goto(`${shop}/t/ddl_people`)
  await page.locator('#topmenu [data-tab="operation"]').click()
  const copy = page.getByTestId('operations-copy')
  await expect(copy.getByTestId('copy-name')).toHaveValue('ddl_people_copy')
  await copy.getByTestId('copy-name').fill('ddl_people_kept')
  await expect(copy).toContainText('CREATE TABLE "main"."ddl_people_kept"')
  await expect(copy).toContainText('INSERT INTO "main"."ddl_people_kept"')
  await copy.getByTestId('copy-run').click()
  await expect(page).toHaveURL(/\/t\/ddl_people_kept/)
  expect(await scalar(page, 'SELECT count(*) FROM ddl_people_kept')).toBe('3')

  // into another file of the server: it is attached for the copy
  await page.goto(`${shop}/t/ddl_people`)
  await page.locator('#topmenu [data-tab="operation"]').click()
  const other = page.getByTestId('operations-copy')
  await expect(other.getByTestId('copy-name')).toHaveValue('ddl_people_copy')
  await other.getByTestId('copy-database').fill('wal.db')
  await other.getByTestId('copy-name').fill('ddl_people_there')
  await expect(other).toContainText(`ATTACH 'wal.db' AS "bma_copy_target"`)
  // its records refer to cities the other file does not have: refused, and nothing is written there
  await expect(other).toContainText('foreign_key_check')
  await other.getByTestId('copy-run').click()
  await expect(other.getByRole('alert')).toContainText('Nothing was changed')
  expect(
    await scalar(page, "SELECT count(*) FROM sqlite_schema WHERE name = 'ddl_people_there'", 'wal.db'),
  ).toBe('0')
  // without its foreign keys it goes
  await other.locator('[data-field="foreignKeys"]').uncheck()
  await expect(other).not.toContainText('foreign_key_check')
  await other.getByTestId('copy-run').click()
  await expect(page).toHaveURL(/\/db\/wal\.db\/schema\/main\/t\/ddl_people_there/)
  expect(await scalar(page, 'SELECT count(*) FROM ddl_people_there', 'wal.db')).toBe('3')

  // a file the person may not change: refused, in the preview already
  await page.goto(`${shop}/t/ddl_people`)
  await page.locator('#topmenu [data-tab="operation"]').click()
  const refused = page.getByTestId('operations-copy')
  await expect(refused.getByTestId('copy-name')).toHaveValue('ddl_people_copy')
  await refused.getByTestId('copy-database').fill('archive')
  await expect(refused.getByRole('alert')).toContainText('read-only')
  await expect(refused.getByTestId('copy-run')).toBeDisabled()

  // Empty: the statement, a question, and then no record
  await page.goto(`${shop}/t/ddl_people_kept`)
  await page.locator('#topmenu [data-tab="operation"]').click()
  const empty = page.getByTestId('operations-empty')
  await expect(empty).toContainText('DELETE FROM "main"."ddl_people_kept"')
  await empty.getByTestId('empty-run').click()
  const question = page.locator('#functionConfirmModal')
  await expect(question).toContainText('DELETE FROM "main"."ddl_people_kept"')
  expect(await scalar(page, 'SELECT count(*) FROM ddl_people_kept')).toBe('3')
  await question.getByRole('button', { name: 'OK' }).click()
  await expect.poll(() => scalar(page, 'SELECT count(*) FROM ddl_people_kept')).toBe('0')
  expect(await scalar(page, "SELECT count(*) FROM sqlite_schema WHERE name = 'ddl_people_kept'")).toBe('1')
})

test('find and replace previews the values it changes, then replaces them', async ({ page }) => {
  await page.goto(`${shop}/t/ddl_people/search`)
  await page.getByTestId('engine-search-pills').getByRole('link', { name: 'Find and replace' }).click()
  await expect(page).toHaveURL(/t\/ddl_people\/find-replace$/)
  const form = page.getByTestId('engine-find-replace')
  await form.getByTestId('replace-column').selectOption('name')
  await form.getByTestId('replace-find').fill('Lee')
  await form.getByTestId('replace-with').fill('Lea')
  await page.getByTestId('replace-go').click()
  const preview = page.getByTestId('replace-preview')
  await expect(preview.locator('tbody tr')).toHaveCount(2)
  await expect(preview.locator('tbody tr').first().locator('td')).toHaveText(['1', 'Ann Lee', 'Ann Lea'])
  expect(await scalar(page, "SELECT count(*) FROM ddl_people WHERE name LIKE '% Lee'")).toBe('2')
  await page.getByTestId('replace-apply').click()
  await expect(page.getByTestId('replace-done')).toHaveAttribute('data-affected', '2')
  // a regular expression with a group
  await form.getByTestId('replace-find').fill('^(\\w+) Lea$')
  await form.getByTestId('replace-with').fill('Lea, $1')
  await form.getByTestId('replace-regex').check()
  await page.getByTestId('replace-go').click()
  await expect(preview.locator('tbody tr')).toHaveCount(2)
  await page.getByTestId('replace-apply').click()
  await expect(page.getByTestId('replace-done')).toHaveAttribute('data-affected', '2')
  expect(await scalar(page, "SELECT group_concat(name, ';') FROM ddl_people")).toBe(
    'Lea, Ann;Lea, Bob;Cy Poe',
  )
})

test('zoom search plots two columns of the rows a condition selects', async ({ page }) => {
  await page.goto(`${shop}/t/ddl_people/search`)
  await page.getByTestId('engine-search-pills').getByRole('link', { name: 'Zoom search' }).click()
  await expect(page).toHaveURL(/t\/ddl_people\/zoom-search$/)
  const form = page.getByTestId('engine-zoom-search')
  await form.getByTestId('zoom-x').selectOption('age')
  await form.getByTestId('zoom-y').selectOption('height')
  await page.getByTestId('zoom-label').selectOption('name')
  await page.getByTestId('zoom-go').click()
  const result = page.getByTestId('zoom-result')
  await expect(result).toHaveAttribute('data-records', '3')
  await expect(result).toHaveAttribute('data-points', '3')
  await form.getByTestId('zoom-x-op').selectOption('gt')
  await form.getByTestId('zoom-x-value').fill('30')
  await page.getByTestId('zoom-go').click()
  await expect(result).toHaveAttribute('data-records', '2')
  await expect(result).toHaveAttribute('data-points', '2')
})

/** Posts to the engine-neutral API as the page's person. */
async function post(page: Page, path: string, data: unknown) {
  const token = (await page.context().cookies()).find((c) => c.name === 'bma_token')?.value ?? ''
  const res = await page.request.post(path, { headers: { 'X-BMA-Token': token }, data })
  return { status: res.status(), body: (await res.json()) as { error?: { code?: string } } }
}
const refOf = (database: string, table: string) => [
  { kind: 'database', name: database },
  { kind: 'schema', name: 'main' },
  { kind: 'table', name: table },
]
/** The answer that says what the connection of a database may do: the pages below it wait for it. */
const scopeOf = (page: Page, database: string) =>
  page.waitForResponse(
    (r) =>
      r.url().includes('/scope?ref=') &&
      decodeURIComponent(r.url()).endsWith(`[{"kind":"database","name":"${database}"}]`) &&
      r.ok(),
  )

test('a file the person may only read has none of the forms, and the server refuses them', async ({
  page,
}) => {
  // the structure: no Change, nothing to create or drop
  let scope = scopeOf(page, 'archive')
  await page.goto(`${archive}/t/archived/structure`)
  await scope
  await expect(page.getByTestId('engine-structure')).toBeVisible()
  await expect(page.getByTestId('engine-columns').locator('tr[data-column="what"]')).toBeVisible()
  await expect(page.getByTestId('designer-edit')).toHaveCount(0)
  await expect(page.locator('[data-create]')).toHaveCount(0)
  await expect(page.locator('[data-action="drop"]')).toHaveCount(0)
  // the operations: no copy, no Empty, no normalization, no Edit or Drop
  await page.locator('#topmenu [data-tab="operation"]').click()
  await expect(page.getByTestId('engine-operations')).toBeVisible()
  for (const id of [
    'operations-copy',
    'operations-empty',
    'engine-normalize-link',
    'operations-edit',
    'operations-drop',
  ])
    await expect(page.getByTestId(id), id).toHaveCount(0)
  // the search: no Find and replace
  await page.goto(`${archive}/t/archived/search`)
  const pills = page.getByTestId('engine-search-pills')
  await expect(pills.getByRole('link', { name: 'Zoom search' })).toBeVisible()
  await expect(pills.getByRole('link', { name: 'Find and replace' })).toHaveCount(0)
  // the schema page: nothing to create, once the kinds of object have answered
  const kinds = page.waitForResponse((r) => r.url().includes('/databases/archive/objects/kinds') && r.ok())
  await page.goto(archive)
  await kinds
  await expect(page.locator('[data-kind="table"][data-name="archived"]').first()).toBeVisible()
  await expect(page.locator('[data-create]')).toHaveCount(0)

  // and the same pages of a file she may change do have them
  scope = scopeOf(page, 'shop.db')
  await page.goto(`${shop}/t/ddl_people/structure`)
  await scope
  await expect(page.getByTestId('designer-edit')).toBeVisible()

  // what the forms would send is refused
  const api = `/api/servers/${ONE}/databases/archive`
  const ref = refOf('archive', 'archived')
  const create = {
    ref: refOf('archive', 'made'),
    before: null,
    after: {
      kind: 'table',
      values: { name: 'made', columns: { list: [{ map: { name: 'a', type: 'TEXT' } }] } },
    },
  }
  for (const [path, data] of [
    ['objects/changes/preview', create],
    ['objects/changes', create],
    ['objects/empty', { ref }],
    ['objects/copy', { source: ref, target: refOf('archive', 'copied'), content: 'structure_and_data' }],
    ['objects/normalize/facts', { ref }],
    ['schemas/main/tables/archived/replace', { field: ['what'], find: 'kept', replaceWith: 'gone' }],
  ] as const) {
    const got = await post(page, `${api}/${path}`, data)
    expect(got.status, path).toBe(404)
    expect(got.body.error?.code, path).toBe('UNSUPPORTED')
  }
  // a copy out of a file she may change into the one she may not
  const into = await post(page, `/api/servers/${ONE}/databases/shop.db/objects/copy`, {
    source: refOf('shop.db', 'ddl_people'),
    target: refOf('archive', 'copied'),
    content: 'structure_and_data',
  })
  expect(into.status).toBe(403)
  expect(await scalar(page, 'SELECT group_concat(what) FROM archived', 'archive')).toBe('kept')
  expect(await scalar(page, "SELECT count(*) FROM sqlite_schema WHERE type = 'table'", 'archive')).toBe('1')
})

test('who may change a file is the person: a reader has no form where a writer has them', async ({
  page,
}) => {
  const structure = `/s/${PEOPLE}/db/shop/schema/main/t/customers/structure`
  await signOn(page, { user: 'ann' })
  let scope = scopeOf(page, 'shop')
  await page.goto(structure)
  await scope
  await expect(page.getByTestId('engine-columns').locator('tr[data-column="name"]')).toBeVisible()
  await expect(page.getByTestId('designer-edit')).toHaveCount(0)
  const refused = await post(page, `/api/servers/${PEOPLE}/databases/shop/objects/empty`, {
    ref: refOf('shop', 'customers'),
  })
  expect(refused.status).toBe(404)

  await signOn(page, { user: 'wes', groups: ['writers'] })
  scope = scopeOf(page, 'shop')
  await page.goto(structure)
  await scope
  await expect(page.getByTestId('designer-edit')).toBeVisible()
  const bad = watchFailures(page)
  const shown = await post(page, `/api/servers/${PEOPLE}/databases/shop/objects/empty/preview`, {
    ref: refOf('shop', 'customers'),
  })
  expect(shown.status).toBe(200)
  expect(bad).toEqual([])
})
