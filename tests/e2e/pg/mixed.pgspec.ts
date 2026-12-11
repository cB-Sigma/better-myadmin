import { expect, test } from '@playwright/test'
import { MIXED_URL, PG } from './fixtures.ts'

/** A configuration with a MySQL server and a PostgreSQL server: each entry names its engine. */
test('the server choice names the engines and leads to the PostgreSQL pages', async ({ page }) => {
  await page.goto(`${MIXED_URL}/`)
  const choice = page.locator('#select_server')
  await expect(choice.locator('option')).toHaveText(['My one (MySQL)', 'PG two (PostgreSQL)'])
  await choice.selectOption({ label: 'PG two (PostgreSQL)' })
  await page.fill('#input_username', PG.user)
  await page.fill('#input_password', PG.password)
  await page.click('#input_go')
  await expect(page.getByTestId('engine-home')).toContainText('PostgreSQL')
  await expect(page).toHaveURL(/\/s\/2/)
  // the switcher of the navigation panel carries the same names
  const switcher = page.locator('#pma_navigation #select_server')
  await expect(switcher.locator('option')).toContainText(['My one (MySQL)', 'PG two (PostgreSQL)'])
  await expect(switcher).toHaveValue('2')
})
