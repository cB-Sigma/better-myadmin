import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Page, expect, test } from '@playwright/test'
import { adminPage, dbName, scalar } from './admin-fixtures.ts'
import { login, runSql } from './fixtures.ts'

/**
 * The tools of the PostgreSQL pages: copies of a table and of a database from the Operations page,
 * the monitor and the advisor, date pickers and bytea files, Zoom search, and Find and replace.
 */
const DBT = dbName('tools')
const COPIES = [dbName('tools_copy')]
const shop = `/s/1/db/${DBT}/schema/shop`

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const page = await adminPage(browser)
  await runSql(page, `CREATE DATABASE ${DBT}`)
  await runSql(
    page,
    `CREATE SCHEMA shop;
     CREATE SCHEMA archive;
     CREATE TABLE shop.items (id serial PRIMARY KEY, name text NOT NULL);
     INSERT INTO shop.items (name) SELECT 'item ' || g FROM generate_series(1, 25) g;
     CREATE TABLE shop.files (id integer PRIMARY KEY, body bytea, day date, at timestamp, span interval);
     INSERT INTO shop.files VALUES (1, '\\x00ff41'::bytea, NULL, NULL, NULL);
     CREATE TABLE shop.points (id integer PRIMARY KEY, price numeric, day date, city text);
     INSERT INTO shop.points VALUES (1, 5, '2026-01-01', 'Paris'), (2, 15, '2026-02-01', 'Paris'),
       (3, 25, '2026-03-01', 'Lyon'), (4, NULL, '2026-04-01', 'Parisville');`,
    DBT,
  )
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await adminPage(browser)
  for (const d of [DBT, ...COPIES]) await runSql(page, `DROP DATABASE IF EXISTS ${d} WITH (FORCE)`)
  await page.close()
})

test('a table is copied into another schema with its rows, from the Operations page', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/t/items`)
  await page.locator('#topmenu [data-tab="operation"]').click()
  const copy = page.getByTestId('operations-copy')
  await expect(copy.getByTestId('copy-name')).toHaveValue('items_copy')
  await copy.getByTestId('copy-schema').fill('archive')
  await copy.getByTestId('copy-name').fill('items_kept')
  // the statements are shown before anything runs
  await expect(copy).toContainText('CREATE TABLE "archive"."items_kept" (LIKE "shop"."items" INCLUDING ALL)')
  await expect(copy).toContainText('INSERT INTO "archive"."items_kept"')
  await copy.locator('[data-field="foreignKeys"]').uncheck()
  await copy.getByTestId('copy-run').click()
  await expect(page).toHaveURL(/\/schema\/archive\/t\/items_kept/)
  expect(await scalar(page, 'SELECT count(*) FROM archive.items_kept', DBT)).toBe('25')

  // the structure alone
  await page.goto(`${shop}/t/items`)
  await page.locator('#topmenu [data-tab="operation"]').click()
  const again = page.getByTestId('operations-copy')
  await again.getByTestId('copy-name').fill('items_empty')
  await again.getByTestId('copy-content').getByLabel('Structure only').check()
  await expect(again).not.toContainText('INSERT INTO')
  await again.getByTestId('copy-run').click()
  await expect(page).toHaveURL(/\/t\/items_empty/)
  expect(await scalar(page, 'SELECT count(*) FROM shop.items_empty', DBT)).toBe('0')

  // a name that is taken: the server's refusal, nothing changed
  await page.goto(`${shop}/t/items`)
  await page.locator('#topmenu [data-tab="operation"]').click()
  const taken = page.getByTestId('operations-copy')
  await taken.getByTestId('copy-name').fill('items_empty')
  await taken.getByTestId('copy-run').click()
  await expect(taken).toContainText('already exists')
})

test('a database is copied under a new name', async ({ page }) => {
  const [target = ''] = COPIES
  await login(page)
  await page.goto(`/s/1/db/${DBT}/operations`)
  const copy = page.getByTestId('operations-copy')
  await expect(copy.getByTestId('copy-name')).toHaveValue(`${DBT}_copy`)
  await copy.getByTestId('copy-name').fill(target)
  await expect(copy).toContainText(`CREATE DATABASE "${target}" TEMPLATE "${DBT}"`)
  await copy.getByTestId('copy-run').click()
  await expect(page).toHaveURL(new RegExp(`/db/${target}(/|$)`), { timeout: 60_000 })
  expect(await scalar(page, 'SELECT count(*) FROM shop.items', target)).toBe('25')
})

test('the monitor draws the charts from successive readings, and the advisor lists what holds', async ({
  page,
}) => {
  await login(page)
  await page.locator('#topmenu [data-tab="status"]').click()
  const status = page.getByTestId('engine-status')
  await status.locator('[data-pill="monitor"]').click()
  const monitor = page.getByTestId('status-monitor')
  await monitor.getByTestId('monitor-every').selectOption('2')
  for (const id of ['connections', 'transactions', 'cache-hit', 'locks', 'replication']) {
    await expect(monitor.locator(`[data-chart="${id}"] canvas`)).toHaveCount(1)
  }
  // a rate needs two readings
  await expect(monitor).toHaveAttribute('data-readings', /^([3-9]|\d\d)$/, { timeout: 15_000 })
  await expect(monitor.locator('[data-chart="transactions"] [data-testid="monitor-last"]')).not.toContainText(
    '–',
  )
  await expect(monitor.locator('[data-chart="connections"] [data-testid="monitor-last"]')).toContainText(
    /^\d+ · /,
  )

  await status.locator('[data-pill="advisor"]').click()
  const advisor = page.getByTestId('status-advisor')
  // the test server runs with fsync off: the advisor puts that first
  const fsync = await scalar(page, 'SHOW fsync')
  if (fsync === 'off') {
    await expect(advisor.locator('tbody tr').first()).toHaveAttribute('data-rule', 'fsync-off')
    await expect(advisor.locator('[data-rule="fsync-off"]')).toHaveAttribute('data-severity', 'critical')
  } else {
    await expect(advisor.locator('[data-rule="fsync-off"]')).toHaveCount(0)
  }
})

const cell = (page: Page, row: number, column: string) =>
  page.getByTestId('engine-grid-table').locator(`tr[data-row="${row}"] td[data-column="${column}"]`)

test('the insert form picks dates, builds an interval and reads a file into a bytea value', async ({
  page,
}) => {
  const path = join(tmpdir(), `bma-e2e-${process.pid}.bin`)
  writeFileSync(path, Buffer.from([1, 2, 3, 250, 0, 65]))
  await login(page)
  await page.goto(`${shop}/t/files/insert`)
  const form = page.getByTestId('engine-insert')
  await form.locator('#engine_field_id').fill('2')
  await form.locator('tr[data-field="day"] [data-testid="value-picker"]').fill('2026-05-17')
  await expect(form.locator('#engine_field_day')).toHaveValue('2026-05-17')
  await form.locator('tr[data-field="at"] [data-testid="value-picker"]').fill('2026-05-17T08:30:15')
  await expect(form.locator('#engine_field_at')).toHaveValue('2026-05-17 08:30:15')
  const span = form.locator('tr[data-field="span"] [data-testid="value-interval"]')
  await span.locator('summary').click()
  await span.locator('[data-unit="days"]').fill('3')
  await span.locator('[data-unit="hours"]').fill('4')
  await span.getByTestId('value-interval-apply').click()
  await expect(form.locator('#engine_field_span')).toHaveValue('3 days 04:00:00')
  await form.locator('tr[data-field="body"] [data-testid="value-upload"]').setInputFiles(path)
  await expect(form.locator('#engine_field_body')).toHaveValue('010203fa0041')
  await page.getByTestId('engine-insert-go').click()
  await expect(page).toHaveURL(/t\/files\/browse/)
  expect(
    await scalar(
      page,
      "SELECT encode(body, 'hex') || ' ' || day || ' ' || at || ' ' || span FROM shop.files WHERE id = 2",
      DBT,
    ),
  ).toBe('010203fa0041 2026-05-17 2026-05-17 08:30:15 3 days 04:00:00')
})

test('the grid replaces a bytea value from a file and saves a value to a file', async ({ page }) => {
  const path = join(tmpdir(), `bma-e2e-grid-${process.pid}.bin`)
  writeFileSync(path, Buffer.alloc(6000, 7))
  await login(page)
  await page.goto(`${shop}/t/files?sort=id`)
  await expect(cell(page, 0, 'body')).toHaveCount(1)
  // the value is saved as a file from its editor
  await cell(page, 0, 'body').dblclick()
  const editor = page.getByTestId('engine-cell-editor')
  const saving = page.waitForEvent('download')
  await editor.getByTestId('value-download').click()
  const saved = await saving
  expect(saved.suggestedFilename()).toBe('body.bin')
  const { readFileSync } = await import('node:fs')
  expect([...readFileSync(await saved.path())]).toEqual([0, 255, 65])
  // a file longer than the grid types as hexadecimal digits is stored as it is
  await editor.getByTestId('value-upload').setInputFiles(path)
  await expect(cell(page, 0, 'body')).toHaveAttribute('data-pending', 'true')
  await page.getByTestId('engine-save').click()
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  expect(
    await scalar(
      page,
      "SELECT length(body) || ' ' || get_byte(body, 5999) FROM shop.files WHERE id = 1",
      DBT,
    ),
  ).toBe('6000 7')
  // a date of the grid from the picker
  await cell(page, 0, 'day').dblclick()
  await page.getByTestId('engine-cell-editor').getByTestId('value-picker').fill('2027-01-31')
  await page.getByTestId('engine-cell-editor').locator('input[aria-label="day"]').press('Enter')
  await page.getByTestId('engine-save').click()
  await expect(page.getByTestId('engine-pending')).toHaveCount(0)
  expect(await scalar(page, 'SELECT day::text FROM shop.files WHERE id = 1', DBT)).toBe('2027-01-31')
})

test('the table search picks a date for a condition', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/t/files/search`)
  await expect(page.getByTestId('engine-search-pills').locator('[aria-current="page"]')).toHaveText(
    'Table search',
  )
  const row = page.getByTestId('engine-table-search').locator('tr[data-field="day"]')
  await row.getByTestId('value-picker').first().fill('2026-05-17')
  await expect(row.getByTestId('engine-search-value').first()).toHaveValue('2026-05-17')
  await page.getByTestId('engine-search-go').click()
  await expect(page).toHaveURL(/t\/files\/browse\?.*2026-05-17/)
  await expect(page.getByTestId('engine-grid-table').locator('tr[data-row]')).toHaveCount(1)
})

test('zoom search plots two columns of the rows a condition selects, and shows the row of a point', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${shop}/t/points/search`)
  await page.getByTestId('engine-search-pills').getByRole('link', { name: 'Zoom search' }).click()
  await expect(page).toHaveURL(/t\/points\/zoom-search$/)
  const form = page.getByTestId('engine-zoom-search')
  await form.getByTestId('zoom-x').selectOption('day')
  await form.getByTestId('zoom-y').selectOption('price')
  await page.getByTestId('zoom-label').selectOption('city')
  await page.getByTestId('zoom-go').click()
  const result = page.getByTestId('zoom-result')
  // the record without a price has no place on the plot
  await expect(result).toHaveAttribute('data-records', '4')
  await expect(result).toHaveAttribute('data-points', '3')
  // a condition on the vertical axis
  await form.getByTestId('zoom-y-op').selectOption('gt')
  await form.getByTestId('zoom-y-value').fill('10')
  await page.getByTestId('zoom-go').click()
  await expect(result).toHaveAttribute('data-records', '2')
  await expect(result).toHaveAttribute('data-points', '2')
  const canvas = page.getByTestId('zoom-canvas')
  await expect(canvas).toHaveAttribute('data-first-point', /^\d+,\d+$/)
  const [px, py] = ((await canvas.getAttribute('data-first-point')) ?? '').split(',').map(Number)
  await canvas.click({ position: { x: px as number, y: py as number } })
  const record = page.getByTestId('zoom-record')
  await expect(record.locator('tr[data-field="city"] td')).toHaveText('Paris')
  await expect(record.locator('tr[data-field="price"] td')).toHaveText('15')
  await page.getByTestId('zoom-reset').click()
  await expect(result).toHaveAttribute('data-points', '2')
})

test('find and replace previews the values it changes, then replaces them', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/t/points/find-replace`)
  await expect(page.getByTestId('engine-search-pills').locator('[aria-current="page"]')).toHaveText(
    'Find and replace',
  )
  const form = page.getByTestId('engine-find-replace')
  await expect(form.getByTestId('replace-column')).toHaveValue('city')
  await form.getByTestId('replace-find').fill('Paris')
  await form.getByTestId('replace-with').fill('Rome')
  await page.getByTestId('replace-go').click()
  const preview = page.getByTestId('replace-preview')
  await expect(preview.locator('tbody tr')).toHaveCount(2)
  await expect(preview.locator('tbody tr').first().locator('td')).toHaveText(['2', 'Paris', 'Rome'])
  await expect(preview.locator('tbody tr').nth(1).locator('td')).toHaveText(['1', 'Parisville', 'Romeville'])
  // nothing is changed by the preview
  expect(await scalar(page, "SELECT count(*) FROM shop.points WHERE city LIKE 'Paris%'", DBT)).toBe('3')
  await page.getByTestId('replace-apply').click()
  await expect(page.getByTestId('replace-done')).toHaveAttribute('data-affected', '3')
  expect(await scalar(page, "SELECT string_agg(city, ',' ORDER BY id) FROM shop.points", DBT)).toBe(
    'Rome,Rome,Lyon,Romeville',
  )
  // a regular expression with a back reference
  await form.getByTestId('replace-find').fill('^R(o)me$')
  await form.getByTestId('replace-with').fill('P\\1rt')
  await form.getByTestId('replace-regex').check()
  await page.getByTestId('replace-go').click()
  await expect(preview.locator('tbody tr')).toHaveCount(1)
  await expect(preview.locator('tbody tr').first().locator('td')).toHaveText(['2', 'Rome', 'Port'])
  await page.getByTestId('replace-apply').click()
  await expect(page.getByTestId('replace-done')).toHaveAttribute('data-affected', '2')
  expect(await scalar(page, "SELECT string_agg(city, ',' ORDER BY id) FROM shop.points", DBT)).toBe(
    'Port,Port,Lyon,Romeville',
  )
})

test('the normalization wizard moves a repeating group, then the fields a part of the key decides', async ({
  page,
}) => {
  await login(page)
  await runSql(
    page,
    `CREATE TABLE shop.lines (order_id integer, product_id integer, product_name text, tag1 text, tag2 text,
       PRIMARY KEY (order_id, product_id));
     INSERT INTO shop.lines VALUES (1, 10, 'pen', 'a', 'b'), (1, 20, 'ink', 'c', NULL), (2, 10, 'pen', NULL, NULL);`,
    DBT,
  )
  await page.goto(`${shop}/t/lines/operations`)
  await page.getByTestId('engine-normalize-link').click()
  await expect(page).toHaveURL(/t\/lines\/normalize$/)
  const wizard = page.getByTestId('engine-normalize')
  await expect(wizard.getByTestId('norm-key')).toHaveText('PRIMARY KEY (order_id, product_id)')
  // 1NF
  const first = wizard.getByTestId('norm-1nf')
  await first.getByTestId('norm-group').getByLabel('tag1').check()
  await first.getByTestId('norm-group').getByLabel('tag2').check()
  await first.getByTestId('norm-group-table').fill('line_tags')
  await first.getByTestId('norm-group-field').fill('tag')
  await first.getByTestId('norm-group-run-preview').click()
  await expect(first.getByTestId('norm-group-run')).toContainText('CREATE TABLE "shop"."line_tags" AS')
  await first.getByTestId('norm-group-run-apply').click()
  await expect(first.getByTestId('norm-group-run-done')).toBeVisible()
  expect(await scalar(page, 'SELECT count(*) FROM shop.line_tags', DBT)).toBe('3')
  await expect(wizard.getByTestId('norm-table')).not.toContainText('tag1')
  // 2NF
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
      "SELECT string_agg(product_id || '=' || product_name, ',' ORDER BY 1) FROM shop.products",
      DBT,
    ),
  ).toBe('10=pen,20=ink')
  await expect(wizard.getByTestId('norm-table')).not.toContainText('product_name')
})

test('a MediaWiki table and phpMyAdmin XML are imported into a table from the Import page', async ({
  page,
}) => {
  await login(page)
  await runSql(page, 'CREATE TABLE shop.wiki_in (id integer PRIMARY KEY, word text)', DBT)
  const wiki = join(tmpdir(), `bma-e2e-${process.pid}.mediawiki`)
  writeFileSync(wiki, '{| class="wikitable"\n|-\n | 1\n | alpha\n|-\n | 2\n | NULL\n|}\n')
  await page.goto(`${shop}/t/wiki_in/import`)
  const form = page.getByTestId('engine-import')
  await form.getByTestId('import-format-select').selectOption('mediawiki')
  await form.getByTestId('import-file').setInputFiles(wiki)
  await form.getByTestId('import-go').click()
  await expect(form.getByTestId('import-done')).toHaveAttribute('data-records', '2')
  expect(
    await scalar(
      page,
      "SELECT string_agg(id || '=' || coalesce(word, '∅'), ',' ORDER BY id) FROM shop.wiki_in",
      DBT,
    ),
  ).toBe('1=alpha,2=∅')
  const xml = join(tmpdir(), `bma-e2e-${process.pid}.xml`)
  writeFileSync(
    xml,
    '<?xml version="1.0" encoding="utf-8"?>\n<pma_xml_export version="1.0">\n<database name="x">\n<table name="wiki_in">\n<column name="id">3</column>\n<column name="word">gamma</column>\n</table>\n</database>\n</pma_xml_export>\n',
  )
  await form.getByTestId('import-format-select').selectOption('xml')
  await form.getByTestId('import-file').setInputFiles(xml)
  await form.getByTestId('import-go').click()
  await expect(form.getByTestId('import-done')).toHaveAttribute('data-records', '1')
  expect(await scalar(page, 'SELECT word FROM shop.wiki_in WHERE id = 3', DBT)).toBe('gamma')
})
