import { type Page, expect, test } from '@playwright/test'
import { databaseOf, open, removeDatabase, script, tablePage, watchFailures } from './console-fixtures.ts'

/**
 * The edit grid and the insert form on SQLite: a column's declared type is advice, so a value that
 * is stored as another class than the column's says so, and the editor can store a value as a
 * chosen class; a STRICT table keeps its types; 64-bit integers go through whole; and a row is
 * changed as it was read (its key, or its rowid with a fingerprint of its values), so a row another
 * connection changed first is not written over. Views and virtual tables are only read.
 */
const DB = databaseOf('grid')
const shots = process.env.BMA_E2E_SHOTS
const grid = (page: Page) => page.getByTestId('engine-grid-table')
const cell = (page: Page, row: number, column: string) =>
  grid(page).locator(`tr[data-row="${row}"] td[data-column="${column}"]`)
const badge = (page: Page, row: number, column: string) =>
  cell(page, row, column).getByTestId('engine-cell-kind')
const editor = (page: Page) => page.getByTestId('engine-cell-editor')
const valueBox = (page: Page) => editor(page).locator('textarea, input:not([type="checkbox"])').first()

/** Types a value into a cell, stored as the chosen class when one is given. */
async function edit(page: Page, row: number, column: string, value: string, kind?: string) {
  await cell(page, row, column).dblclick()
  if (kind !== undefined)
    await editor(page).getByTestId('engine-cell-kind-choice').selectOption({ label: kind })
  await valueBox(page).fill(value)
  await valueBox(page).press('Enter')
  await expect(cell(page, row, column)).toHaveAttribute('data-pending', 'true')
}

async function save(page: Page) {
  await page.getByTestId('engine-save').click()
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
}

test.describe.configure({ mode: 'serial' })

test.beforeAll(() => {
  script(
    DB,
    `CREATE TABLE loose (id INTEGER PRIMARY KEY, n INTEGER, r REAL, t TEXT, b BLOB, x);
     INSERT INTO loose VALUES
       (1, 10, 1.5, 'plain', x'0102', 'any'),
       (2, 'ten', 'one and a half', 42, 'not bytes', 7),
       (3, 3.25, 2, x'beef', 4.5, NULL),
       (4, NULL, NULL, NULL, NULL, NULL);
     CREATE TABLE tight (id INTEGER PRIMARY KEY, n INTEGER, t TEXT, a ANY) STRICT;
     INSERT INTO tight VALUES (1, 1, 'one', 'anything'), (2, 2, 'two', 2.5);
     CREATE TABLE big (id INTEGER PRIMARY KEY, v INTEGER, note TEXT);
     INSERT INTO big VALUES (9223372036854775807, 9007199254740993, 'largest'), (-9223372036854775808, -9223372036854775808, 'smallest');
     CREATE TABLE keyless (name TEXT, qty INTEGER);
     INSERT INTO keyless VALUES ('apple', 3), ('pear', 5), ('plum', 7);
     CREATE TABLE keyed (code TEXT PRIMARY KEY, qty INTEGER) WITHOUT ROWID;
     INSERT INTO keyed VALUES ('a', 1), ('b', 2), ('c', 3);
     CREATE VIEW loose_view AS SELECT id, n FROM loose;
     CREATE VIRTUAL TABLE notes USING fts5(body);
     INSERT INTO notes VALUES ('a note to find');`,
  )
})

test.afterAll(() => removeDatabase(DB))

test('a value stored as another class than its column says so', async ({ page }) => {
  const bad = watchFailures(page)
  await open(page)
  await page.goto(`${tablePage(DB, 'loose')}?sort=id`)
  await expect(cell(page, 0, 'n')).toHaveText('10')
  // what the declared type makes of a value is not marked
  await expect(grid(page).locator('tr[data-row="0"]').getByTestId('engine-cell-kind')).toHaveCount(0)
  await expect(grid(page).locator('tr[data-row="3"]').getByTestId('engine-cell-kind')).toHaveCount(0)
  // text in number columns; a number in a text column is text, the column made it so
  await expect(badge(page, 1, 'n')).toHaveText('text')
  await expect(badge(page, 1, 'r')).toHaveText('text')
  await expect(badge(page, 1, 't')).toHaveCount(0)
  // a BLOB column prefers no class: text in it is as good as bytes, and is shown as text
  await expect(badge(page, 1, 'b')).toHaveCount(0)
  await expect(cell(page, 1, 'b')).toHaveText('not bytes')
  // a real in an integer column, bytes in a text column, a real in a blob column
  await expect(badge(page, 2, 'n')).toHaveText('real')
  await expect(badge(page, 2, 't')).toHaveText('blob')
  await expect(badge(page, 2, 'b')).toHaveText('real')
  if (shots) await page.screenshot({ path: `${shots}/sqlite-grid-classes.png`, fullPage: true })
  expect(bad).toEqual([])
})

test('the editor stores a value as the class that was chosen', async ({ page }) => {
  const bad = watchFailures(page)
  await open(page)
  await page.goto(`${tablePage(DB, 'loose')}?sort=id`)

  // the editor opens on the class the value has
  await cell(page, 1, 'n').dblclick()
  const choice = editor(page).getByTestId('engine-cell-kind-choice')
  await expect(choice.locator('option')).toHaveText(['automatic', 'integer', 'real', 'text', 'blob (hex)'])
  await expect(choice.locator('option:checked')).toHaveText('text')
  await expect(valueBox(page)).toHaveValue('ten')
  if (shots) await page.screenshot({ path: `${shots}/sqlite-grid-store-as.png`, fullPage: true })
  await valueBox(page).press('Escape')
  await expect(editor(page)).toHaveCount(0)

  // text into an integer column, a number kept as text, an integer into a text column
  await edit(page, 0, 'n', 'eleven', 'text')
  await edit(page, 0, 'x', '0012', 'text')
  await edit(page, 0, 't', '12', 'integer')
  // bytes as hexadecimal digits: what is not hexadecimal is refused in the editor
  await cell(page, 0, 'r').dblclick()
  await choice.selectOption({ label: 'blob (hex)' })
  await valueBox(page).fill('not hex')
  await valueBox(page).press('Enter')
  await expect(editor(page).getByTestId('engine-cell-invalid')).toBeVisible()
  await valueBox(page).fill('cafe01')
  await valueBox(page).press('Enter')
  await expect(cell(page, 0, 'r')).toHaveAttribute('data-pending', 'true')
  // automatic: the column's type decides, so a number typed into an integer column is an integer
  await edit(page, 1, 'n', '10', 'automatic')
  // NULL
  await cell(page, 1, 'b').dblclick()
  await editor(page).getByTestId('engine-cell-null').check()
  await editor(page).getByTestId('engine-cell-null').press('Enter')
  await save(page)

  await expect(cell(page, 0, 'n')).toContainText('eleven')
  await expect(badge(page, 0, 'n')).toHaveText('text')
  await expect(cell(page, 0, 'x')).toContainText('0012')
  await expect(cell(page, 0, 't')).toContainText('12')
  // a TEXT column makes text of a number, whatever was asked: that is SQLite's rule, and no mark
  await expect(badge(page, 0, 't')).toHaveCount(0)
  await expect(cell(page, 0, 'r')).toContainText(/cafe01/i)
  await expect(badge(page, 0, 'r')).toHaveText('blob')
  await expect(cell(page, 1, 'n')).toHaveText('10')
  await expect(cell(page, 1, 'b')).toHaveText('NULL')
  if (shots) await page.screenshot({ path: `${shots}/sqlite-grid-stored.png`, fullPage: true })
  expect(bad).toEqual([])
})

test('a STRICT table keeps its types', async ({ page }) => {
  await open(page)
  await page.goto(`${tablePage(DB, 'tight')}?sort=id`)
  await expect(cell(page, 0, 't')).toHaveText('one')
  // no class to choose where the type is enforced
  await cell(page, 0, 'n').dblclick()
  await expect(editor(page)).toBeVisible()
  await expect(editor(page).getByTestId('engine-cell-kind-choice')).toHaveCount(0)
  await valueBox(page).fill('not a number')
  await valueBox(page).press('Enter')
  await page.getByTestId('engine-save').click()
  // the engine refuses, and the row says so
  await expect(page.getByTestId('engine-row-error')).toContainText(
    /cannot store TEXT value in INTEGER column/i,
  )
  await expect(page.getByTestId('engine-pending')).toBeVisible()
  if (shots) await page.screenshot({ path: `${shots}/sqlite-grid-strict.png`, fullPage: true })
  await page.reload()
  await expect(cell(page, 0, 'n')).toHaveText('1')
  // a column declared ANY takes any class, in a STRICT table too
  await cell(page, 0, 'a').dblclick()
  await expect(editor(page).getByTestId('engine-cell-kind-choice')).toBeVisible()
  await valueBox(page).press('Escape')
  await edit(page, 0, 'a', '15', 'integer')
  await edit(page, 0, 'n', '100')
  await save(page)
  // a column that takes anything says what it holds when that is not text
  await expect(cell(page, 0, 'a')).toContainText('15')
  await expect(badge(page, 0, 'a')).toHaveText('integer')
  await expect(cell(page, 0, 'n')).toHaveText('100')
})

test('64-bit integers are whole in the grid and in the insert form', async ({ page }) => {
  const bad = watchFailures(page)
  await open(page)
  await page.goto(`${tablePage(DB, 'big')}?sort=id`)
  await expect(cell(page, 0, 'id')).toHaveText('-9223372036854775808')
  await expect(cell(page, 0, 'v')).toHaveText('-9223372036854775808')
  await expect(cell(page, 1, 'id')).toHaveText('9223372036854775807')
  await expect(cell(page, 1, 'v')).toHaveText('9007199254740993')
  // the row is found by its whole key, and the typed number is stored whole
  await edit(page, 1, 'v', '9223372036854775806')
  await edit(page, 0, 'v', '-9223372036854775807')
  await save(page)
  await expect(cell(page, 1, 'v')).toHaveText('9223372036854775806')
  await expect(cell(page, 0, 'v')).toHaveText('-9223372036854775807')
  await expect(cell(page, 1, 'note')).toHaveText('largest')
  await expect(page.getByTestId('engine-cell-kind')).toHaveCount(0)

  await page.goto(`${tablePage(DB, 'big')}/insert`)
  const form = page.getByTestId('engine-insert')
  const field = (name: string) =>
    form.locator(`tr[data-field="${name}"]`).locator('input:not([type="checkbox"]), textarea').first()
  await field('id').fill('4611686018427387905')
  await field('v').fill('-4611686018427387907')
  await field('note').fill('typed')
  await page.getByTestId('engine-insert-go').click()
  await expect(page).toHaveURL(/t\/big/)
  await page.goto(`${tablePage(DB, 'big')}?sort=id`)
  await expect(cell(page, 1, 'id')).toHaveText('4611686018427387905')
  await expect(cell(page, 1, 'v')).toHaveText('-4611686018427387907')
  expect(bad).toEqual([])
})

test('the insert form stores a value as the class that was chosen', async ({ page }) => {
  await open(page)
  await page.goto(`${tablePage(DB, 'loose')}/insert`)
  const form = page.getByTestId('engine-insert')
  const row = (name: string) => form.locator(`tr[data-field="${name}"]`)
  const field = (name: string) => row(name).locator('input:not([type="checkbox"]), textarea').first()
  const kind = (name: string) => row(name).getByTestId('engine-insert-kind')
  // the rowid alias is an integer and nothing else
  await expect(kind('id')).toHaveCount(0)
  await expect(kind('n').locator('option')).toHaveText(['automatic', 'integer', 'real', 'text', 'blob (hex)'])
  await field('id').fill('50')
  await kind('n').selectOption({ label: 'text' })
  await field('n').fill('fifty')
  await kind('x').selectOption({ label: 'blob (hex)' })
  await field('x').fill('zz')
  if (shots) await page.screenshot({ path: `${shots}/sqlite-insert-store-as.png`, fullPage: true })
  // bytes that are not hexadecimal digits are not sent
  await page.getByTestId('engine-insert-go').click()
  await expect(page.getByTestId('engine-error')).toContainText(/hexadecimal/)
  await field('x').fill('00ff')
  await field('t').fill('7')
  await page.getByTestId('engine-insert-go').click()
  await expect(page).toHaveURL(/t\/loose/)

  await page.goto(`${tablePage(DB, 'loose')}?sort=-id`)
  await expect(cell(page, 0, 'id')).toHaveText('50')
  await expect(cell(page, 0, 'n')).toContainText('fifty')
  await expect(badge(page, 0, 'n')).toHaveText('text')
  await expect(cell(page, 0, 'x')).toContainText(/00ff/i)
  await expect(cell(page, 0, 't')).toHaveText('7')

  // a STRICT table has nothing to choose but in its ANY column
  await page.goto(`${tablePage(DB, 'tight')}/insert`)
  await expect(row('n')).toBeVisible()
  await expect(kind('n')).toHaveCount(0)
  await expect(kind('t')).toHaveCount(0)
  await expect(kind('a')).toHaveCount(1)
})

for (const [table, where, first] of [
  ['keyless', "name = 'pear'", 'name'],
  ['keyed', "code = 'b'", 'code'],
] as const) {
  test(`a row another connection changed is not written over (${table})`, async ({ page }) => {
    await open(page)
    await page.goto(`${tablePage(DB, table)}?sort=${first}`)
    await expect(grid(page).locator('tbody tr[data-row]')).toHaveCount(3)
    await edit(page, 1, 'qty', '50')
    await edit(page, 2, 'qty', '70')
    // another program changes (keyless) or removes and puts back (keyed) the row meanwhile
    script(
      DB,
      table === 'keyless'
        ? `UPDATE keyless SET qty = 6 WHERE ${where}`
        : `DELETE FROM keyed WHERE ${where}; INSERT INTO keyed VALUES ('bb', 20)`,
    )
    await page.getByTestId('engine-save').click()
    const conflict = page.getByTestId('engine-row-conflict')
    await expect(conflict).toHaveCount(1)
    await expect(conflict).toContainText('since you opened it')
    await expect(grid(page).locator('tr[data-row="1"] + tr')).toHaveAttribute(
      'data-testid',
      'engine-row-conflict',
    )
    // the row as it was read is gone: there is nothing to write over, only the rows to read again
    await expect(conflict.getByTestId('engine-conflict-overwrite')).toHaveCount(0)
    await expect(page.getByTestId('engine-pending')).toBeVisible()
    if (shots) await page.screenshot({ path: `${shots}/sqlite-grid-conflict-${table}.png`, fullPage: true })

    await conflict.getByTestId('engine-conflict-reload').click()
    await expect(conflict).toHaveCount(0)
    await expect(page.getByTestId('engine-pending')).toHaveCount(0)
    await expect(cell(page, 1, 'qty')).toHaveText(table === 'keyless' ? '6' : '20')
    // nothing of the set was stored
    await expect(cell(page, 2, 'qty')).toHaveText(table === 'keyless' ? '7' : '3')
    // on the rows as they are now the edit is stored
    await edit(page, 1, 'qty', '51')
    await save(page)
    await expect(cell(page, 1, 'qty')).toHaveText('51')
  })
}

test('views and virtual tables are only read', async ({ page }) => {
  const bad = watchFailures(page)
  await open(page)
  for (const [name, column, text] of [
    ['loose_view', 'n', /eleven/],
    ['notes', 'body', /a note to find/],
  ] as const) {
    await page.goto(tablePage(DB, name))
    await expect(grid(page).locator('tbody tr[data-row]').first()).toBeVisible()
    await expect(grid(page)).toContainText(text)
    await expect(page.getByTestId('engine-add-row')).toHaveCount(0)
    await expect(page.getByTestId('engine-delete-rows')).toHaveCount(0)
    await cell(page, 0, column).dblclick()
    await expect(editor(page)).toHaveCount(0)
  }
  if (shots) await page.screenshot({ path: `${shots}/sqlite-grid-browse-only.png`, fullPage: true })
  expect(bad).toEqual([])
})
