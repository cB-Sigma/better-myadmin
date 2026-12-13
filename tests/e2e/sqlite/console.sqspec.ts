import { type Page, expect, test } from '@playwright/test'
import {
  databaseOf,
  open,
  removeDatabase,
  run,
  runSql,
  script,
  sqlPage,
  typeQuery,
  watchFailures,
} from './console-fixtures.ts'

/**
 * The query page on SQLite: a script is cut into statements as SQLite cuts it (a trigger with its
 * body is one), each with its result; what the engine refuses is said, not thrown; a lock another
 * connection holds can be waited out and tried again; and stopping a statement that cannot be
 * interrupted costs the page's session, which the page says before and after.
 */
const DB = databaseOf('console')
const OTHER = databaseOf('other')
const sql = sqlPage(DB)
const shots = process.env.BMA_E2E_SHOTS
const units = (page: Page) => page.getByTestId('engine-statement')
const rowsOf = (page: Page, unit: number) =>
  units(page).nth(unit).getByTestId('engine-result-grid-table').locator('tbody tr[data-row]')

test.describe.configure({ mode: 'serial' })

test.beforeAll(() => {
  script(
    DB,
    `CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, qty INTEGER NOT NULL DEFAULT 0);
     CREATE TABLE audit (item_id INTEGER, what TEXT);
     INSERT INTO items (name, qty) VALUES ('apple', 3), ('pear', 5), ('plum', 7);`,
  )
  script(
    OTHER,
    "CREATE TABLE elsewhere (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO elsewhere VALUES (1, 'attached');",
  )
})

test.afterAll(() => {
  removeDatabase(DB)
  removeDatabase(OTHER)
})

const SCRIPT = `CREATE TRIGGER items_audit AFTER UPDATE OF qty ON items
BEGIN
  INSERT INTO audit VALUES (new.id, 'qty; changed');
  SELECT CASE WHEN new.qty < 0 THEN RAISE(ABORT, 'no; negative stock') END;
END;
UPDATE items SET qty = qty + 1 WHERE name <> 'plum';
SELECT name, qty FROM items ORDER BY id; -- the rows after the update
SELECT count(*) AS changes FROM audit`

test('a script is run a statement at a time, a trigger with its body as one', async ({ page }) => {
  const bad = watchFailures(page)
  await open(page)
  await page.goto(sql)
  await run(page, SCRIPT)
  await expect(units(page)).toHaveCount(4)
  // the trigger is one statement, whatever semicolons its body and its strings hold
  await expect(units(page).nth(0)).toContainText("RAISE(ABORT, 'no; negative stock') END;")
  await expect(units(page).nth(0)).toContainText('END')
  await expect(units(page).nth(0).getByTestId('engine-message')).toBeVisible()
  await expect(units(page).nth(1).getByTestId('engine-message')).toContainText('2 rows affected')
  // each query has its rows
  await expect(rowsOf(page, 2)).toHaveCount(3)
  await expect(rowsOf(page, 2).nth(0)).toContainText('apple')
  await expect(rowsOf(page, 2).nth(0).locator('td[data-column="qty"]')).toHaveText('4')
  await expect(rowsOf(page, 3).nth(0).locator('td[data-column="changes"]')).toHaveText('2')
  await expect(page.locator('[data-error="true"]')).toHaveCount(0)
  if (shots) await page.screenshot({ path: `${shots}/sqlite-console-script.png`, fullPage: true })

  // a statement that fails says so in its place, is marked in the editor, and the rest is not run
  await run(page, "SELECT 1 AS a;\nUPDATE items SET qty = -5 WHERE name = 'apple';\nSELECT 2 AS b")
  await expect(units(page)).toHaveCount(2)
  await expect(units(page).nth(1)).toHaveAttribute('data-error', 'true')
  await expect(units(page).nth(1).getByTestId('engine-error')).toContainText('no; negative stock')
  await expect(page.getByTestId('engine-skipped')).toContainText('1 statement')
  await expect(page.locator('.cm-content .cm-lintRange-error')).toHaveCount(1)
  // only the two refusals above are failures of requests: none
  expect(bad).toEqual([])
})

test('what the engine refuses is said in words, and the script goes on', async ({ page }) => {
  const bad = watchFailures(page)
  await open(page)
  await page.goto(sql)
  await page.getByTestId('engine-continue').check()
  await run(
    page,
    `ATTACH DATABASE '/etc/passwd' AS pw;
ATTACH 'file:${OTHER}?mode=rwc' AS uri;
VACUUM INTO '/tmp/bma-copy.db';
PRAGMA temp_store_directory = '/tmp';
SELECT load_extension('/tmp/evil.so');
SELECT name FROM pragma_database_list ORDER BY seq`,
  )
  await expect(units(page)).toHaveCount(6)
  const error = (n: number) => units(page).nth(n).getByTestId('engine-error')
  for (const n of [0, 1, 2, 3, 4]) await expect(units(page).nth(n)).toHaveAttribute('data-error', 'true')
  await expect(error(0)).toContainText('ATTACH opens only the databases of this server, by their names')
  await expect(error(1)).toContainText('ATTACH opens only the databases of this server')
  await expect(error(2)).toContainText('VACUUM INTO writes a file: it is not allowed here')
  await expect(error(3)).toContainText('PRAGMA temp_store_directory names a directory: it cannot be set here')
  await expect(error(4)).toContainText('not authorized')
  await expect(error(4)).toContainText('Extensions cannot be loaded on this server')
  // nothing of it took place: the connection has its own database and no other
  await expect(rowsOf(page, 5)).toHaveCount(1)
  await expect(rowsOf(page, 5).nth(0)).toContainText('main')
  await expect(page.getByTestId('engine-session-lost')).toHaveCount(0)
  if (shots) await page.screenshot({ path: `${shots}/sqlite-console-refusals.png`, fullPage: true })

  // a database of the server is attached by its name, and is a schema of the session from then on
  await run(page, `ATTACH '${OTHER}' AS other;\nSELECT note FROM other.elsewhere`)
  await expect(units(page)).toHaveCount(2)
  await expect(page.locator('[data-error="true"]')).toHaveCount(0)
  await expect(rowsOf(page, 1).nth(0)).toContainText('attached')
  // the refusals are answers of statements, not failed requests
  expect(bad).toEqual([])
})

test('the editor knows SQLite: its words, PRAGMAs, and the objects of every schema of the session', async ({
  page,
}) => {
  await open(page)
  await page.goto(sql)
  const options = page.locator('.cm-tooltip-autocomplete li')
  const offered = async (text: string) => {
    await typeQuery(page, text)
    await page.keyboard.press('Control+Space')
    await expect(options.first()).toBeVisible()
    return options.allInnerTexts()
  }
  const colour = (text: string) =>
    page
      .getByTestId('engine-console')
      .locator('.cm-content span', { hasText: new RegExp(`^${text}$`) })
      .first()
      .evaluate((el) => getComputedStyle(el).color)

  await typeQuery(page, 'PRAGMA foreign_keys;\nSELECT typeof(qty) FROM items WHERE id = 1 RETURNING INTEGER')
  const keyword = await colour('SELECT')
  expect(await colour('PRAGMA')).toBe(keyword)
  expect(await colour('RETURNING')).toBe(keyword)
  expect(await colour('INTEGER')).not.toBe(keyword)

  // the names of PRAGMAs where one is expected
  // (first: what the letters match loosely among the other words comes after them)
  expect((await offered('PRAGMA jour')).slice(0, 2).map((o) => o.replace(/\s*PRAGMA$/, ''))).toEqual([
    'journal_mode',
    'journal_size_limit',
  ])
  // and behind a schema
  expect((await offered('PRAGMA main.user_'))[0]).toMatch(/^user_version/)
  // tables bare, and their columns
  expect(await offered('SELECT * FROM it')).toContain('items')
  expect(await offered('SELECT items.')).toEqual(['id', 'name', 'qty'])
  await page.keyboard.press('Escape')

  // what the session makes for itself is completed too: a temporary table, an attached database
  await run(page, `CREATE TEMP TABLE scratch (word TEXT, n INTEGER);\nATTACH '${OTHER}' AS other`)
  await expect(units(page)).toHaveCount(2)
  await expect(page.locator('[data-error="true"]')).toHaveCount(0)
  await expect.poll(async () => offered('SELECT * FROM temp.'), { timeout: 10_000 }).toEqual(['scratch'])
  expect(await offered('SELECT * FROM other.')).toEqual(['elsewhere'])
  expect(await offered('SELECT * FROM main.')).toEqual(['audit', 'items'])
  expect(await offered('SELECT scratch.')).toEqual(['n', 'word'])
  await page.keyboard.press('Escape')
  if (shots) {
    await offered('SELECT * FROM other.')
    await page.screenshot({ path: `${shots}/sqlite-console-completion.png` })
  }
})

test('a locked database is said to be busy, and the statement is tried again', async ({ page, browser }) => {
  test.setTimeout(90_000)
  await open(page)
  await page.goto(sql)
  // another page of the application holds the write lock in a transaction of its own
  const holder = await browser.newPage({ baseURL: new URL(page.url()).origin })
  await open(holder)
  await holder.goto(sql)
  await run(holder, "BEGIN IMMEDIATE;\nUPDATE items SET qty = 100 WHERE name = 'plum'")
  await expect(holder.getByTestId('engine-transaction')).toHaveAttribute('data-state', 'open')

  await run(
    page,
    "SELECT 1 AS before;\nUPDATE items SET qty = 50 WHERE name = 'pear';\nSELECT qty FROM items WHERE name = 'pear'",
  )
  // SQLite waits for the lock as long as the server's busy_timeout says, then gives up
  await expect(units(page)).toHaveCount(2, { timeout: 30_000 })
  const failed = units(page).nth(1)
  await expect(failed.getByTestId('engine-error')).toHaveAttribute('data-kind', 'busy')
  await expect(failed.getByTestId('engine-busy')).toHaveText(
    'The database is busy (locked by another connection); try again.',
  )
  // SQLite's own words stay beside it
  await expect(failed.getByTestId('engine-error')).toContainText('database is locked')
  await expect(page.getByTestId('engine-skipped')).toContainText('1 statement')
  await expect(page.getByTestId('engine-session-lost')).toHaveCount(0)
  if (shots) await page.screenshot({ path: `${shots}/sqlite-console-busy.png`, fullPage: true })

  // the other page lets go; the statement and what the script had after it are run again
  await holder.getByTestId('engine-rollback').click()
  await expect(holder.getByTestId('engine-transaction')).toHaveAttribute('data-state', 'idle')
  await failed.getByTestId('engine-retry').click()
  await expect(units(page)).toHaveCount(2)
  await expect(page.locator('[data-error="true"]')).toHaveCount(0)
  await expect(units(page).nth(0).getByTestId('engine-message')).toContainText('1 row affected')
  await expect(rowsOf(page, 1).nth(0).locator('td[data-column="qty"]')).toHaveText('50')
  await expect(page.getByTestId('engine-busy')).toHaveCount(0)
  await holder.close()
})

const ENDLESS = 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n'

test('stopping a statement resets the session, and the page says so before and after', async ({ page }) => {
  test.setTimeout(90_000)
  await open(page)
  await page.goto(sql)
  // the session holds a temporary table and an open transaction
  await run(page, "CREATE TEMP TABLE keepsake (x);\nBEGIN;\nUPDATE items SET qty = 999 WHERE name = 'apple'")
  await expect(units(page)).toHaveCount(3)
  await expect(page.getByTestId('engine-transaction')).toHaveAttribute('data-state', 'open')
  await expect(page.getByTestId('engine-cancel-warning')).toHaveCount(0)

  // a statement that counts forever inside one step: nothing but the end of its process stops it
  await run(page, ENDLESS)
  await expect(page.getByTestId('engine-running')).toBeVisible()
  // before: what Stop costs is said while the statement runs
  await expect(page.getByTestId('engine-cancel-warning')).toContainText(
    'the session of this page is ended with it',
  )
  await expect(page.getByTestId('engine-cancel-warning')).toContainText('an open transaction is rolled back')
  if (shots) await page.screenshot({ path: `${shots}/sqlite-console-cancel-before.png` })
  await page.getByTestId('engine-cancel').click()
  // with a transaction open the page asks first
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toContainText('Its open transaction would be rolled back')
  if (shots) await page.screenshot({ path: `${shots}/sqlite-console-cancel-confirm.png` })
  // not stopping leaves the statement running
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByTestId('engine-running')).toBeVisible()
  await page.getByTestId('engine-cancel').click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'OK' }).click()

  // after: the statement was stopped, and the session is said to be gone with what it held
  await expect(page.getByTestId('engine-running')).toHaveCount(0, { timeout: 20_000 })
  const lost = page.getByTestId('engine-session-lost')
  await expect(lost).toHaveAttribute('data-reason', 'cancel')
  await expect(lost).toHaveAttribute('data-transaction', 'lost')
  await expect(lost).toContainText('the session of this page was reset to stop it')
  await expect(lost).toContainText('The open transaction was rolled back')
  await expect(lost).toContainText('temporary tables, attached databases and session settings are gone')
  await expect(units(page).nth(0).getByTestId('engine-error')).toContainText('cancelled')
  await expect(page.getByTestId('engine-transaction')).toHaveAttribute('data-state', 'idle')
  if (shots) await page.screenshot({ path: `${shots}/sqlite-console-cancel-after.png`, fullPage: true })

  // the next run is a new session: the temporary table is gone, the update was rolled back
  await run(page, "SELECT qty FROM items WHERE name = 'apple';\nSELECT * FROM keepsake")
  await expect(units(page)).toHaveCount(2)
  await expect(page.getByTestId('engine-session-lost')).toHaveCount(0)
  await expect(rowsOf(page, 0).nth(0).locator('td[data-column="qty"]')).not.toHaveText('999')
  await expect(units(page).nth(1).getByTestId('engine-error')).toContainText('no such table: keepsake')
  expect(await runSql(page, DB, "SELECT qty FROM items WHERE name = 'apple'")).not.toEqual([['999']])
})

test('a statement that ends between its rows is stopped without costing the session', async ({ page }) => {
  await open(page)
  await page.goto(sql)
  await run(page, 'CREATE TEMP TABLE keepsake (x)')
  await expect(units(page)).toHaveCount(1)
  // nothing to lose that is known: Stop does not ask, and the note is there all the same
  await run(page, ENDLESS)
  await expect(page.getByTestId('engine-cancel-warning')).toBeVisible()
  await page.getByTestId('engine-cancel').click()
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await expect(page.getByTestId('engine-running')).toHaveCount(0, { timeout: 20_000 })
  // this one could not be interrupted either: said without a transaction to mourn
  const lost = page.getByTestId('engine-session-lost')
  await expect(lost).toHaveAttribute('data-reason', 'cancel')
  await expect(lost).not.toHaveAttribute('data-transaction', 'lost')
  await expect(lost).not.toContainText('rolled back')
})
