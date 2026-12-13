import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Page, expect, test } from '@playwright/test'
import { adminPage, dbName, scalar } from './admin-fixtures.ts'
import { login, runSql } from './fixtures.ts'

/**
 * The Designer of a database and of a schema: tables with their columns and keys, the references
 * between them as lines, a foreign key drawn from one column to another and shown as its statement
 * before it runs, pages saved and loaded again, the diagram as a file.
 */
const DBE = dbName('erd')
const db = `/s/1/db/${DBE}`
const shop = `${db}/schema/shop`
const SHOTS = process.env.BMA_SHOTS

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const page = await adminPage(browser)
  await runSql(page, `CREATE DATABASE ${DBE}`)
  await runSql(
    page,
    `CREATE SCHEMA shop; CREATE SCHEMA audit;
     CREATE TABLE shop.customers (id integer PRIMARY KEY, name text NOT NULL, email varchar(80) UNIQUE);
     CREATE TABLE shop.orders (id integer PRIMARY KEY, customer_id integer REFERENCES shop.customers, placed date);
     CREATE TABLE shop.items (order_id integer REFERENCES shop.orders, line integer, PRIMARY KEY (order_id, line));
     CREATE TABLE shop.item_notes (order_id integer, line integer, note text,
       FOREIGN KEY (order_id, line) REFERENCES shop.items);
     CREATE TABLE shop.tags (id integer PRIMARY KEY, customer_id integer, label text);
     CREATE TABLE audit.log (id integer PRIMARY KEY, order_id integer REFERENCES shop.orders, at timestamptz);`,
    DBE,
  )
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await adminPage(browser)
  await runSql(page, `DROP DATABASE IF EXISTS ${DBE} WITH (FORCE)`)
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

/** A button of the side menu; the menu opens under the pointer and lies over the canvas, so the pointer leaves it. */
async function menu(page: Page, id: string): Promise<void> {
  await page.locator(`#${id}`).click({ force: true })
  await page.mouse.move(1300, 850)
}

const fks = (page: Page, table: string) =>
  scalar(
    page,
    `SELECT coalesce(string_agg(conname, ',' ORDER BY conname), '') FROM pg_constraint
     WHERE conrelid = '${table}'::regclass AND contype = 'f'`,
    DBE,
  )

test('the Designer of a schema draws its tables, keys and references', async ({ page }) => {
  await login(page)
  await page.goto(shop)
  await page.getByRole('link', { name: 'Designer' }).click()
  await expect(page).toHaveURL(new RegExp(`${shop}/designer`))
  const customers = page.locator('[id="shop.customers"]')
  await expect(customers).toBeVisible()
  await expect(customers).toContainText('id : integer')
  await expect(customers).toContainText('email : character varying(80)')
  await expect(page.locator('[id="shop.orders"]')).toContainText('customer_id : integer')
  // one schema on the canvas: its name is not repeated on every table
  await expect(customers.locator('.owner')).toHaveText('')
  await expect(page.locator('[id^="id_tbody_"]')).toHaveCount(5)
  // the tables of another schema are not here
  await expect(page.locator('[id="audit.log"]')).toHaveCount(0)
  // orders→customers, items→orders, and both columns of item_notes→items
  await expect.poll(() => page.locator('#canvas line').count()).toBeGreaterThanOrEqual(4)
  await expect(page.locator('#page_name')).toHaveText('Untitled')
  // what belongs to the MySQL configuration storage is not offered
  await expect(page.locator('#exportPages')).toHaveCount(0)
  await expect(page.locator('#erdSvg')).toHaveCount(1)
  await shot(page, 'erd-schema')
})

test('the Designer of a database shows every schema, names qualified, references across schemas', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${db}/designer`)
  const log = page.locator('[id="audit.log"]')
  await expect(log).toBeVisible()
  await expect(log.locator('.owner')).toContainText('audit')
  await expect(page.locator('[id="shop.orders"] .owner')).toContainText('shop')
  await expect(page.locator('[id^="id_tbody_"]')).toHaveCount(6)
  await menu(page, 'erdArrange')
  await expect(page.locator('#saved_state')).toHaveText('*')
  // arranged by references: what is referred to stands left of what refers to it
  const x = async (id: string) => (await page.locator(`[id="${id}"]`).boundingBox())?.x ?? -1
  expect(await x('shop.customers')).toBeLessThan(await x('shop.orders'))
  expect(await x('shop.orders')).toBeLessThan(await x('audit.log'))
  await shot(page, 'erd-database-arranged')
})

test('a foreign key is drawn from column to column and runs after its statement is shown', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${shop}/designer`)
  await expect(page.locator('[id="shop.tags"]')).toBeVisible()
  await menu(page, 'erdArrange')
  expect(await fks(page, 'shop.tags')).toBe('')
  const lines = await page.locator('#canvas line').count()
  await menu(page, 'rel_button')
  await page.locator('[id="shop.customers.id"]').click()
  await page.locator('[id="shop.tags.customer_id"]').click()
  await page.locator('#ok_new_rel_panel').click()
  const dialog = page.getByTestId('erd-relation-dialog')
  await expect(dialog).toContainText('ALTER TABLE ONLY shop.tags')
  await expect(dialog).toContainText('FOREIGN KEY (customer_id) REFERENCES shop.customers (id)')
  // nothing ran yet
  expect(await fks(page, 'shop.tags')).toBe('')
  await shot(page, 'erd-relation-preview')
  await page.getByTestId('erd-relation-go').click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => fks(page, 'shop.tags')).toBe('tags_customer_id_fkey')
  await expect.poll(() => page.locator('#canvas line').count()).toBeGreaterThan(lines)
})

test('a foreign key is dropped through the same preview', async ({ page }) => {
  await login(page)
  const token = (await page.context().cookies()).find((c) => c.name === 'bma_token')?.value ?? ''
  const post = (apply: boolean) =>
    page.request.post(`/api/servers/1/databases/${DBE}/designer/relation`, {
      headers: { 'X-BMA-Token': token },
      data: { action: 'drop', apply, owner: 'shop', table: 'tags', constraint: 'tags_customer_id_fkey' },
    })
  const preview = await post(false)
  expect(preview.ok()).toBe(true)
  const body = (await preview.json()) as { statements: { text: string }[] }
  expect(body.statements.map((s) => s.text).join('\n')).toContain('DROP CONSTRAINT tags_customer_id_fkey')
  expect(await fks(page, 'shop.tags')).toBe('tags_customer_id_fkey')
  expect((await post(true)).ok()).toBe(true)
  expect(await fks(page, 'shop.tags')).toBe('')
})

test('a foreign key is dropped by clicking its line, after its statement is shown', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/designer`)
  await expect(page.locator('[id="shop.orders"]')).toBeVisible()
  expect(await fks(page, 'shop.orders')).toBe('orders_customer_id_fkey')
  await expect.poll(() => page.locator('#canvas line').count()).toBeGreaterThan(0)
  const lines = await page.locator('#canvas line').count()
  // a click near the start of a line (its circle, within 10px across) picks that relation; the
  // circle sits on its table's edge, so click beside the table where the canvas is uncovered
  const layer = page.locator('#layer_upd_relation')
  const dialog = page.getByTestId('erd-relation-dialog')
  // the tables settle once their columns are measured, and the canvas once the menu above it has
  // put the tabs that do not fit under "More"; read the line starts after both
  const circles = page.locator('#canvas circle')
  const at = () =>
    circles.evaluateAll((cs) =>
      cs
        .map((c) => {
          const r = c.getBoundingClientRect()
          return `${c.getAttribute('cx')},${c.getAttribute('cy')}@${Math.round(r.left)},${Math.round(r.top)}`
        })
        .join(' '),
    )
  let last = ''
  await expect
    .poll(async () => {
      const now = await at()
      const same = now === last
      last = now
      return same
    })
    .toBe(true)
  const starts = await circles.evaluateAll((cs) =>
    cs.flatMap((c) => {
      const r = c.getBoundingClientRect()
      const y = r.top + r.height / 2
      const x = [-8, 8, -6, 6, -4, 4]
        .map((d) => r.left + r.width / 2 + d)
        .find((at) => document.elementFromPoint(at, y)?.closest('#canvas') !== null)
      return x === undefined ? [] : [{ x, y }]
    }),
  )
  expect(starts.length).toBeGreaterThan(0)
  let found = false
  for (const p of starts) {
    await page.mouse.click(p.x, p.y)
    const shown = await layer.waitFor({ state: 'visible', timeout: 1500 }).then(
      () => true,
      () => false,
    )
    if (!shown) continue
    await expect(layer).toContainText('Delete relationship')
    await layer.locator('#del_button').dispatchEvent('click')
    await expect(dialog).toBeVisible()
    // the dialog opens before its statement has come from the server
    await expect(dialog).toContainText('DROP CONSTRAINT')
    if ((await dialog.textContent())?.includes('DROP CONSTRAINT orders_customer_id_fkey') === true) {
      found = true
      break
    }
    await page.getByTestId('erd-relation-cancel').click()
    await expect(dialog).toHaveCount(0)
  }
  expect(found).toBe(true)
  // nothing ran yet
  expect(await fks(page, 'shop.orders')).toBe('orders_customer_id_fkey')
  // a drop is destructive: Go waits for it to be acknowledged
  await expect(page.getByTestId('erd-relation-go')).toBeDisabled()
  await page.getByTestId('plan-understood').check()
  await page.getByTestId('erd-relation-go').click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => fks(page, 'shop.orders')).toBe('')
  await expect.poll(() => page.locator('#canvas line').count()).toBeLessThan(lines)
})

test('a page is saved with where its tables stand and is there after a reload', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/designer`)
  await expect(page.locator('[id="shop.customers"]')).toBeVisible()
  await menu(page, 'erdArrange')
  await expect(page.locator('#saved_state')).toHaveText('*')
  const before = await page.locator('[id="shop.orders"]').boundingBox()
  await menu(page, 'savePos')
  await page.locator('#designerGoModal input[name="selected_value"]').fill('shop overview')
  await page.locator('#designerModalGoButton').click()
  await expect(page.locator('#page_name')).toHaveText('shop overview')
  await expect(page.locator('#saved_state')).toHaveText('')
  await page.reload()
  await expect(page.locator('#page_name')).toHaveText('shop overview')
  const after = await page.locator('[id="shop.orders"]').boundingBox()
  expect(Math.round(after?.x ?? -1)).toBe(Math.round(before?.x ?? -2))
  expect(Math.round(after?.y ?? -1)).toBe(Math.round(before?.y ?? -2))
  // the page is this login's on this database: the database's Designer opens it too
  await page.goto(`${db}/designer`)
  await expect(page.locator('#page_name')).toHaveText('shop overview')
})

test('the diagram is exported as an SVG file', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/designer`)
  await expect(page.locator('[id="shop.customers"]')).toBeVisible()
  const download = page.waitForEvent('download')
  await page.locator('#erdSvg').click({ force: true })
  const file = await download
  expect(file.suggestedFilename()).toMatch(/\.svg$/)
  const svg = readFileSync(await file.path(), 'utf8')
  expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true)
  for (const name of ['customers', 'orders', 'items', 'item_notes', 'tags'])
    expect(svg).toContain(`>${name}</text>`)
  expect(svg).toContain('customer_id')
  expect(svg).toMatch(/<path d="M[\d. ]+L/)
  // the SQL definition of what is drawn is one click away
  await page.locator('#erdSql').click({ force: true })
  await expect(page).toHaveURL(new RegExp(`${shop}/definition`))
})

test('the diagram is exported as a PNG image', async ({ page }) => {
  await login(page)
  await page.goto(`${shop}/designer`)
  await expect(page.locator('[id="shop.customers"]')).toBeVisible()
  const download = page.waitForEvent('download')
  await page.locator('#erdPng').click({ force: true })
  const file = await download
  expect(file.suggestedFilename()).toMatch(/\.png$/)
  const png = readFileSync(await file.path())
  // the PNG signature, and more than an empty picture
  expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  expect(png.length).toBeGreaterThan(2000)
})
