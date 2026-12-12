import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Page, expect, test } from '@playwright/test'
import { DB as BASE_DB, E2E_PORT, login, runSql } from './fixtures.ts'

/**
 * PostGIS values on the PostgreSQL pages against a real server: a browse page reads them as text,
 * draws them (a value in another reference system is converted for display only), edits one as
 * text, filters by a spatial operator, and the insert form writes what the geometry editor drew in
 * the reference system of the column. Skipped where the server has no PostGIS (the `postgis`
 * profile of docker/dev.compose.yml has it: BMA_PG_PORT=5420).
 */
const DB = `${BASE_DB}_gis`
const base = `/s/1/db/${DB}/schema/public`
const SHOTS = process.env.BMA_SHOTS ?? ''
const grid = (page: Page) => page.getByTestId('engine-grid-table')
const cell = (page: Page, row: number, column: string) =>
  grid(page).locator(`tr[data-row="${row}"] td[data-column="${column}"]`)

let postgis = false
let raster = false

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage({ baseURL: `http://127.0.0.1:${E2E_PORT}` })
  await login(page)
  await runSql(page, `CREATE DATABASE ${DB}`)
  try {
    await runSql(page, 'CREATE EXTENSION postgis', DB)
    postgis = true
  } catch {
    postgis = false
  }
  if (postgis)
    await runSql(
      page,
      `CREATE TABLE places (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text, geom geometry(Point,4326), area geometry(Polygon,27700), any_shape geometry);
CREATE INDEX places_geom ON places USING gist (geom);
INSERT INTO places (name, geom, area, any_shape) VALUES
  ('London', 'SRID=4326;POINT(-0.1276 51.5072)', 'SRID=27700;POLYGON((529000 179000,531000 179000,531000 181000,529000 181000,529000 179000))', 'CIRCULARSTRING(0 0,1 1,2 0)'),
  ('Paris', 'SRID=4326;POINT(2.3522 48.8566)', NULL, 'POINT Z (1 2 3)'),
  ('Berlin', 'SRID=4326;POINT(13.405 52.52)', NULL, 'LINESTRING(0 0,3 4)');`,
      DB,
    )
  if (postgis) {
    await runSql(page, 'CREATE TABLE empty_points (id integer PRIMARY KEY, at geometry(Point,4326))', DB)
    try {
      await runSql(page, 'CREATE EXTENSION postgis_raster', DB)
      await runSql(
        page,
        'CREATE TABLE tiles (id integer PRIMARY KEY, tile raster); INSERT INTO tiles VALUES (1, ST_MakeEmptyRaster(2, 2, 0, 0, 1))',
        DB,
      )
      raster = true
    } catch {
      raster = false
    }
  }
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await browser.newPage({ baseURL: `http://127.0.0.1:${E2E_PORT}` })
  await login(page)
  await runSql(page, `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
  await page.close()
})

test.beforeEach(() => {
  test.skip(!postgis, 'the server has no PostGIS')
})

async function shots(page: Page, name: string) {
  if (SHOTS === '') return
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

test('browse reads spatial values as text and draws them', async ({ page }) => {
  await login(page)
  await page.goto(`${base}/t/places/browse?sort=id`)
  await expect(cell(page, 0, 'geom')).toHaveText('SRID=4326;POINT(-0.1276 51.5072)')
  await expect(cell(page, 0, 'any_shape')).toHaveText('CIRCULARSTRING(0 0,1 1,2 0)')
  await expect(cell(page, 1, 'any_shape')).toHaveText('POINT(1 2 3)')
  await expect(cell(page, 1, 'area')).toHaveText('NULL')
  await shots(page, 'spatial-browse')

  await page.getByTestId('engine-spatial-map').click()
  const dialog = page.getByTestId('engine-spatial-dialog')
  await expect(dialog).toBeVisible()
  const notes = page.getByTestId('engine-spatial-notes')
  await expect(notes).toContainText('3 value(s) of the rows shown are drawn')
  // values in EPSG:4326: on the base map, nothing converted
  await expect(page.getByTestId('engine-spatial-base')).toBeChecked()
  await expect(notes.locator('[data-note="reprojected"]')).toHaveCount(0)
  await expect(dialog.locator('.visualization-target-ol .ol-viewport').first()).toBeVisible()
  await dialog.locator('#engine-spatial-label').selectOption({ label: 'name' })
  await shots(page, 'spatial-map-osm')

  // the British National Grid polygon is converted for the map; what is stored stays
  await dialog.locator('#engine-spatial-column').selectOption({ label: 'area' })
  await expect(notes).toContainText('1 value(s) of the rows shown are drawn')
  await expect(notes.locator('[data-note="reprojected"]')).toContainText('1 value(s) converted to WGS 84')
  await expect(page.getByTestId('engine-spatial-base')).toBeChecked()

  // no reference system: plain coordinates, the curve approximated, Z dropped, no base map
  await dialog.locator('#engine-spatial-column').selectOption({ label: 'any_shape' })
  await expect(notes.locator('[data-note="curves-approximated"]')).toBeVisible()
  await expect(notes.locator('[data-note="dimensions-dropped"]')).toBeVisible()
  await expect(notes.locator('[data-note="no-base-map"]')).toBeVisible()
  await expect(page.getByTestId('engine-spatial-base')).toBeDisabled()
  await expect(dialog.locator('.visualization-target-svg svg g > *')).toHaveCount(3)
  await shots(page, 'spatial-map-svg')
  await page.keyboard.press('Escape')

  await page.goto(`${base}/t/places/browse?sort=id`)
  await expect(cell(page, 0, 'area')).toHaveText(/^SRID=27700;POLYGON\(\(529000 179000,/)
})

test('browse edits a spatial value as text; the server refuses another reference system', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${base}/t/places/browse?sort=id`)
  await cell(page, 2, 'geom').dblclick()
  const editor = page.getByTestId('engine-cell-editor').locator('textarea, input').first()
  await expect(editor).toHaveValue('SRID=4326;POINT(13.405 52.52)')
  await editor.fill('SRID=4326;POINT(13.4 52.5)')
  await page.keyboard.press('Enter')
  await page.getByTestId('engine-save').click()
  await expect(cell(page, 2, 'geom')).toHaveText('SRID=4326;POINT(13.4 52.5)')

  await cell(page, 2, 'geom').dblclick()
  await editor.fill('SRID=3857;POINT(1 2)')
  await page.keyboard.press('Enter')
  await page.getByTestId('engine-save').click()
  await expect(page.getByTestId('engine-row-error')).toContainText('SRID')
  await page.reload()
  await expect(cell(page, 2, 'geom')).toHaveText('SRID=4326;POINT(13.4 52.5)')
})

test('a result of the query page is drawn too', async ({ page }) => {
  await login(page)
  await page.goto(`${base}/sql`)
  const cm = page.getByTestId('engine-console').locator('.cm-content')
  await cm.click()
  await page.keyboard.insertText(
    'SELECT name, ST_Buffer(geom::geography, 50000)::geometry AS around FROM places ORDER BY id',
  )
  await page.getByTestId('engine-run').click()
  await page.getByTestId('engine-spatial-map').click()
  await expect(page.getByTestId('engine-spatial-notes')).toContainText(
    '3 value(s) of the rows shown are drawn',
  )
  await expect(page.getByTestId('engine-spatial-plot')).toBeVisible()
})

test('the insert form writes what the geometry editor drew in the reference system of the column', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${base}/t/places/insert`)
  const form = page.getByTestId('engine-insert')
  await form.locator('tr[data-field="name"] textarea').fill('Madrid')
  // a column with Z, a curve or a surface is typed; this one is a two-dimensional point
  await page.getByTestId('engine_field_geom-geometry').click()
  const modal = page.locator('#gisEditorModal')
  await expect(modal).toBeVisible()
  await expect(modal.locator('input[name="gis_data[srid]"]')).toHaveValue('4326')
  await modal.getByLabel('X', { exact: true }).first().fill('-3.7038')
  await modal.getByLabel('Y', { exact: true }).first().fill('40.4168')
  await shots(page, 'spatial-editor')
  await modal.locator('.gis-copy-data').click()
  await expect(form.locator('#engine_field_geom')).toHaveValue('SRID=4326;POINT(-3.7038 40.4168)')
  await page.getByTestId('engine-insert-go').click()
  await expect(page).toHaveURL(/t\/places\/browse/)
  await page.goto(`${base}/t/places/browse?sort=-id`)
  await expect(cell(page, 0, 'name')).toHaveText('Madrid')
  await expect(cell(page, 0, 'geom')).toHaveText('SRID=4326;POINT(-3.7038 40.4168)')
})

test('the filter offers the spatial operators of the type', async ({ page }) => {
  await login(page)
  await page.goto(`${base}/t/places/browse?sort=id`)
  await page.getByTestId('engine-filter-toggle').click()
  const row = page.getByTestId('engine-filter').locator('[data-filter-row="0"]')
  await row.getByLabel('Column').selectOption('geom')
  const operator = row.getByLabel('Operator')
  for (const op of ['stIntersects', 'stWithin', 'stContains', 'stDWithin', 'stBbox'])
    await expect(operator.locator(`option[value="${op}"]`)).toBeAttached()
  // within four degrees of Paris: London and Paris; the value and the distance travel as parameters
  await operator.selectOption('stDWithin')
  await row.getByLabel('Value').nth(0).fill('SRID=4326;POINT(2.3522 48.8566)')
  await row.getByLabel('Value').nth(1).fill('4')
  await page.getByTestId('engine-filter-go').click()
  await expect(grid(page).locator('tbody tr[data-row]')).toHaveCount(2)
  await expect(cell(page, 0, 'name')).toHaveText('London')
  await expect(cell(page, 1, 'name')).toHaveText('Paris')
})

test('a grid cell opens the geometry editor, which writes in the reference system of the column', async ({
  page,
}) => {
  await login(page)
  await page.goto(`${base}/t/places/browse?sort=id`)
  await cell(page, 1, 'geom').dblclick()
  const editor = page.getByTestId('engine-cell-editor')
  await editor.getByTestId('engine-cell-geometry').click()
  const modal = page.locator('#gisEditorModal')
  await expect(modal).toBeVisible()
  await expect(modal.locator('input[name="gis_data[srid]"]')).toHaveValue('4326')
  await expect(modal.getByLabel('X', { exact: true }).first()).toHaveValue('2.3522')
  await modal.getByLabel('X', { exact: true }).first().fill('2.35')
  await modal.locator('.gis-copy-data').click()
  await expect(modal).toBeHidden()
  // the editor is still open with the drawn value: nothing was stored on the way
  await expect(editor.locator('textarea, input').first()).toHaveValue('SRID=4326;POINT(2.35 48.8566)')
  await page.keyboard.press('Enter')
  await page.getByTestId('engine-save').click()
  await expect(cell(page, 1, 'geom')).toHaveText('SRID=4326;POINT(2.35 48.8566)')
  // a value with Z is typed, not drawn
  await cell(page, 1, 'any_shape').dblclick()
  await expect(page.getByTestId('engine-cell-geometry')).toBeDisabled()
  await page.keyboard.press('Escape')
})

test('a spatial column of an empty table is typed in the grid', async ({ page }) => {
  await login(page)
  await page.goto(`${base}/t/empty_points/browse`)
  await page.getByTestId('engine-add-row').click()
  const fresh = grid(page).locator('tr[data-new-row="0"]')
  await fresh.locator('td[data-column="id"]').dblclick()
  await page.getByTestId('engine-cell-editor').locator('input, textarea').first().fill('1')
  await page.keyboard.press('Enter')
  await fresh.locator('td[data-column="at"]').dblclick()
  await page.getByTestId('engine-cell-editor').locator('input, textarea').first().fill('SRID=4326;POINT(5 6)')
  await page.keyboard.press('Enter')
  await page.getByTestId('engine-save').click()
  await expect(cell(page, 0, 'at')).toHaveText('SRID=4326;POINT(5 6)')
})

test('a raster is shown without an editor, and says why', async ({ page }) => {
  test.skip(!raster, 'the server has no postgis_raster')
  await login(page)
  await page.goto(`${base}/t/tiles/browse`)
  const head = grid(page).locator('th[data-column="tile"]')
  await expect(head.getByTestId('engine-grid-readonly')).toHaveAttribute('title', /raster functions/)
  await cell(page, 0, 'tile').dblclick()
  await expect(page.getByTestId('engine-cell-editor')).toHaveCount(0)
  await page.goto(`${base}/t/tiles/insert`)
  await expect(page.getByTestId('engine-insert').locator('tr[data-field="tile"]')).toContainText(
    'made by database functions, not typed',
  )
})

test('a table and a query result are exported as GeoJSON in WGS 84', async ({ page }) => {
  await login(page)
  await page.goto(`${base}/sql`)
  const cm = page.getByTestId('engine-console').locator('.cm-content')
  await cm.click()
  await page.keyboard.insertText("SELECT name, area FROM places WHERE name = 'London'")
  await page.getByTestId('engine-run').click()
  const download = page.waitForEvent('download')
  await page.getByTestId('engine-result-export').selectOption('geojson:server')
  const file = await download
  expect(file.suggestedFilename()).toMatch(/\.geojson$/)
  const collection = JSON.parse(readFileSync(await file.path(), 'utf8'))
  expect(collection.type).toBe('FeatureCollection')
  expect(collection.features[0].properties).toEqual({ name: 'London' })
  // British National Grid metres became longitude and latitude
  const [lon, lat] = collection.features[0].geometry.coordinates[0][0]
  expect(lon).toBeGreaterThan(-1)
  expect(lon).toBeLessThan(1)
  expect(lat).toBeGreaterThan(51)
  expect(lat).toBeLessThan(52)
})
