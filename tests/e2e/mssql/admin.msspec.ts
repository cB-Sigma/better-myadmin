import { expect, test } from '@playwright/test'
import { DB, DROP, E2E_PORT, login, runSql } from './fixtures.ts'

/**
 * The administration pages of a SQL Server: status, activity, settings, plans, logins and
 * privileges with DENY; and an address of a page the server does not have, which says so without
 * showing that page first.
 */
const ADB = `${DB}_adm`
const LOGIN = `bmas_e2e_login_${E2E_PORT}_${process.pid}`

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage({ baseURL: `http://127.0.0.1:${E2E_PORT}` })
  await login(page)
  await runSql(page, [
    DROP(ADB),
    `CREATE DATABASE [${ADB}]`,
    `IF SUSER_ID(N'${LOGIN}') IS NOT NULL DROP LOGIN [${LOGIN}]`,
    `CREATE LOGIN [${LOGIN}] WITH PASSWORD = N'E2e-Pass-2026!x', CHECK_POLICY = ON`,
  ])
  await runSql(
    page,
    [
      'CREATE TABLE dbo.orders (id int PRIMARY KEY, total decimal(10,2))',
      'INSERT INTO dbo.orders VALUES (1, 10), (2, 20)',
      `CREATE USER [${LOGIN}] FOR LOGIN [${LOGIN}]`,
      `GRANT SELECT ON dbo.orders TO [${LOGIN}]`,
      `DENY DELETE ON dbo.orders TO [${LOGIN}]`,
    ],
    ADB,
  )
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await browser.newPage({ baseURL: `http://127.0.0.1:${E2E_PORT}` })
  await login(page)
  await runSql(page, [DROP(ADB), `IF SUSER_ID(N'${LOGIN}') IS NOT NULL DROP LOGIN [${LOGIN}]`])
  await page.close()
})

test('a server page the engine does not have says so, and the ones it has show', async ({ page }) => {
  await login(page)
  for (const path of ['/s/1/export', '/s/1/replication', '/s/1/jobs']) {
    await page.goto(path)
    await expect(page.getByTestId('engine-not-available')).toBeVisible()
    await expect(page.getByTestId('engine-status')).toHaveCount(0)
  }
  await page.goto('/s/1/status')
  await expect(page.getByTestId('status-tiles')).toBeVisible()
  await expect(page.getByTestId('engine-not-available')).toHaveCount(0)
  await page.goto('/s/1/activity')
  await expect(page.getByTestId('activity-sessions')).toBeVisible()
  await expect(page.getByTestId('activity-sessions')).toContainText('sa')
  await page.goto('/s/1/configuration')
  await expect(page.getByTestId('settings-table')).toContainText('max server memory')
})

test('the estimated and the actual plan of a statement', async ({ page }) => {
  await login(page)
  await page.goto(`/s/1/db/${ADB}/explain`)
  const explain = page.getByTestId('engine-explain-page')
  await explain.locator('.cm-content').click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.insertText('SELECT * FROM dbo.orders WHERE id = 2')
  await explain.getByTestId('explain-run').click()
  const nodes = page.getByTestId('explain-nodes')
  await expect(nodes).toContainText('Clustered Index Seek')
  await expect(nodes).not.toContainText('Actual rows')
  await explain.getByTestId('explain-analyze').check()
  await explain.getByTestId('explain-run').click()
  await expect(nodes).toContainText('Actual rows')
})

test('logins with what SQL Server has, and a DENY in the privileges of a table', async ({ page }) => {
  await login(page)
  await page.goto('/s/1/privileges')
  const table = page.getByTestId('accounts-table')
  await expect(table.locator(`tr[data-account="${LOGIN}"]`)).toBeVisible()
  await page.getByTestId('accounts-create').click()
  const editor = page.getByTestId('role-editor')
  await expect(editor.locator('[data-flag="checkPolicy"]')).toBeChecked()
  await expect(editor.locator('[data-flag="replication"]')).toHaveCount(0)
  await expect(editor.getByTestId('role-limit')).toHaveCount(0)
  await expect(editor.getByTestId('role-default-database')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(editor).toHaveCount(0)

  await page.goto(`/s/1/db/${ADB}/schema/dbo/t/orders/privileges`)
  const row = page.locator(`tr[data-grantee="${LOGIN}"]`)
  await expect(row.locator('td[data-privilege="SELECT"]')).toHaveAttribute('data-held', 'true')
  await expect(row.locator('td[data-privilege="DELETE"]')).toHaveAttribute('data-denied', 'true')
})
