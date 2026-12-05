import { existsSync } from 'node:fs'
import { devices, expect, test } from '@playwright/test'
import mysql from 'mysql2/promise'
import { MYSQL, login } from '../fixtures'

/**
 * Suggested relations (X66) on a phone (iPhone 13, 390×844): the panel of the Knowledge graph tab
 * and of the Relation view fits the screen, its rows stack, and its buttons can be tapped.
 */
const chromium =
  process.env.PW_CHROMIUM ?? process.env.BMA_CHROMIUM ?? '/opt/pw-browsers/chromium-1194/chrome-linux/chrome'
test.use({
  ...devices['iPhone 13'],
  defaultBrowserType: 'chromium',
  ...(existsSync(chromium) ? { launchOptions: { executablePath: chromium } } : {}),
})

const DB = `m_sr_e2e${process.env.BMA_E2E_PORT ?? '8099'}`

test.beforeAll(async () => {
  const c = await mysql.createConnection({ ...MYSQL, multipleStatements: true })
  await c.query(`DROP DATABASE IF EXISTS ${DB}; CREATE DATABASE ${DB}; USE ${DB};
    CREATE TABLE customer_accounts (id INT NOT NULL PRIMARY KEY) ENGINE=InnoDB;
    CREATE TABLE purchase_order_lines (id INT NOT NULL PRIMARY KEY, billing_customer_account_id INT NOT NULL) ENGINE=InnoDB;
    INSERT INTO customer_accounts VALUES (1), (2);
    INSERT INTO purchase_order_lines VALUES (1, 1), (2, 2);`)
  await c.end()
})
test.afterAll(async () => {
  const c = await mysql.createConnection({ ...MYSQL, multipleStatements: true })
  await c.query(`DROP DATABASE IF EXISTS ${DB}`)
  await c.end()
})

test('the panel fits a phone on the Knowledge graph tab and on the Relation view', async ({ page }) => {
  await login(page)
  await page.goto(`/s/1/db/${DB}/knowledge-graph`)
  const panel = page.locator('#suggested_relations')
  await panel.locator('#sr_check_now').tap()
  const row = panel.locator('li', {
    hasText: 'purchase_order_lines.billing_customer_account_id → customer_accounts.id',
  })
  await expect(row).toBeVisible()
  await expect(row.getByRole('checkbox')).toBeChecked()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  const box = await panel.boundingBox()
  expect(box?.width).toBeLessThanOrEqual(390)
  // the buttons are large enough to tap
  expect((await panel.locator('#sr_use_selected').boundingBox())?.height).toBeGreaterThanOrEqual(32)

  await page.goto(`/s/1/db/${DB}/t/purchase_order_lines/relation`)
  await expect(row).toBeVisible()
  await expect(row.getByRole('button', { name: 'Create foreign key' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})
