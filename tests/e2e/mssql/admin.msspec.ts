import { type Page, expect, test } from '@playwright/test'
import { DB, DROP, E2E_PORT, login, runSql } from './fixtures.ts'

/**
 * The administration pages of a SQL Server: status, activity, settings, plans, logins and
 * privileges with DENY, server privileges, database users, Agent jobs; and an address of a page the server does not have, which says so without
 * showing that page first.
 */
const ADB = `${DB}_adm`
const LOGIN = `bmas_e2e_login_${E2E_PORT}_${process.pid}`
const JOB = `bmas_e2e_job_${E2E_PORT}_${process.pid}`
const DROP_JOB = `IF EXISTS (SELECT 1 FROM msdb.dbo.sysjobs WHERE name = N'${JOB}') EXEC msdb.dbo.sp_delete_job @job_name = N'${JOB}'`

/** Asks for a change, checks the statements it shows and runs it. */
async function confirmChange(page: Page, ...expected: (string | RegExp)[]): Promise<void> {
  const dialog = page.getByTestId('change-dialog')
  await expect(dialog).toBeVisible()
  for (const e of expected) await expect(dialog).toContainText(e)
  await page.getByTestId('change-go').click()
  await expect(dialog).toHaveCount(0)
}

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage({ baseURL: `http://127.0.0.1:${E2E_PORT}` })
  await login(page)
  await runSql(page, [
    DROP(ADB),
    DROP_JOB,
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
  await runSql(page, [DROP_JOB, DROP(ADB), `IF SUSER_ID(N'${LOGIN}') IS NOT NULL DROP LOGIN [${LOGIN}]`])
  await page.close()
})

test('a server page the engine does not have says so, and the ones it has show, Export among them', async ({
  page,
}) => {
  await login(page)
  await page.goto('/s/1/replication')
  await expect(page.getByTestId('engine-not-available')).toBeVisible()
  await expect(page.getByTestId('engine-status')).toHaveCount(0)
  // the Export of the server is the script of its logins, roles and permissions
  await page.goto('/s/1/export')
  const globals = page.getByTestId('engine-globals-export')
  await expect(globals).toBeVisible()
  await globals.getByTestId('globals-show').click()
  await expect(page.getByTestId('globals-result')).toContainText('CREATE LOGIN')
  await expect(page.getByTestId('engine-not-available')).toHaveCount(0)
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

test('server privileges with DENY, and the default schema of a database user', async ({ page }) => {
  await login(page)
  await page.goto('/s/1/privileges')
  await page.getByTestId('accounts-server-privileges').click()
  await expect(page).toHaveURL(/\/s\/1\/privileges\/server$/)
  // every login holds CONNECT SQL: it has a row of its own already
  const row = page.locator(`tr[data-grantee="${LOGIN}"]`)
  await expect(row.locator('td[data-privilege="CONNECT SQL"]')).toHaveAttribute('data-held', 'true')
  await row.locator('[data-action="edit"]').click()
  const editor = page.getByTestId('grantee-editor')
  await editor.locator('tr[data-privilege="VIEW SERVER STATE"] [data-grant]').check()
  await editor.locator('tr[data-privilege="VIEW ANY DEFINITION"] [data-deny]').check()
  await page.getByTestId('grantee-submit').click()
  await confirmChange(page, `DENY VIEW ANY DEFINITION TO [${LOGIN}]`, `GRANT VIEW SERVER STATE TO [${LOGIN}]`)
  await expect(row.locator('td[data-privilege="VIEW SERVER STATE"]')).toHaveAttribute('data-held', 'true')
  await expect(row.locator('td[data-privilege="VIEW ANY DEFINITION"]')).toHaveAttribute('data-denied', 'true')

  // the user of the login in a database: its default schema changes from the page of the login
  await page.goto(`/s/1/privileges/account/${LOGIN}`)
  const user = page.getByTestId('database-users').locator(`tr[data-database="${ADB}"]`)
  await expect(user.getByTestId('database-user-schema')).toHaveValue('dbo')
  await user.getByTestId('database-user-schema').fill('guest')
  await user.getByTestId('database-user-schema-set').click()
  await confirmChange(page, `ALTER USER [${LOGIN}] WITH DEFAULT_SCHEMA = [guest]`)
  await expect(user.getByTestId('database-user-schema')).toHaveValue('guest')
})

test('a job of SQL Server Agent: made, given steps and a schedule, disabled, run, dropped', async ({
  page,
}) => {
  await login(page)
  await page.goto('/s/1/jobs')
  await expect(page.getByTestId('engine-jobs')).toBeVisible()
  const agentOff = (await page.getByTestId('jobs-notice').count()) > 0
  await page.getByTestId('jobs-create').click()
  const editor = page.getByTestId('job-editor')
  await editor.getByTestId('job-name').fill(JOB)
  await editor.getByTestId('job-description').fill('Counts orders')
  await editor.getByTestId('job-step-name').fill('count')
  await editor.getByTestId('job-step-database').fill(ADB)
  await editor.getByTestId('job-step-command').fill('SELECT COUNT(*) FROM dbo.orders')
  await editor.getByTestId('job-schedule-every').selectOption('day')
  await editor.getByTestId('job-schedule-name').fill('nightly')
  await editor.getByTestId('job-schedule-at').fill('03:15')
  await page.getByTestId('job-submit').click()
  await confirmChange(page, `sp_add_job @job_name = N'${JOB}'`, 'sp_add_jobstep', 'sp_add_jobschedule')
  const row = page.getByTestId('jobs-table').locator(`tr[data-job="${JOB}"]`)
  await expect(row).toContainText('Every day at 03:15')

  await row.locator('[data-action="open"]').click()
  const detail = page.getByTestId('job-detail')
  await expect(detail.getByTestId('job-steps').locator('tr[data-step="count"]')).toBeVisible()
  await detail.getByTestId('job-add-step').click()
  const step = page.getByTestId('job-step-editor')
  await step.getByTestId('job-step-name').fill('again')
  await step.getByTestId('job-step-command').fill('SELECT 1')
  await page.getByTestId('job-step-submit').click()
  await confirmChange(page, 'sp_add_jobstep', 'sp_update_jobstep')
  await expect(detail.getByTestId('job-steps').locator('tr[data-step="again"]')).toBeVisible()
  await detail.getByTestId('job-add-schedule').click()
  const schedule = page.getByTestId('job-schedule-editor')
  await schedule.getByTestId('job-schedule-every').selectOption('week')
  await schedule.getByTestId('job-schedule-name').fill('weekly')
  await schedule.locator('[data-weekday="fri"]').check()
  await page.getByTestId('job-schedule-submit').click()
  await confirmChange(page, 'sp_add_jobschedule')
  await expect(detail.getByTestId('job-schedules').locator('tr[data-schedule="weekly"]')).toContainText(
    'Friday',
  )

  await row.locator('[data-action="toggle"]').click()
  await confirmChange(page, '@enabled = 0')
  await expect(row.locator('td[data-active]')).toHaveAttribute('data-active', 'false')

  // run now: with the Agent off the page says why it cannot, with what turns it on
  await row.locator('[data-action="start"]').click()
  const dialog = page.getByTestId('change-dialog')
  await expect(dialog).toContainText('sp_start_job')
  if (agentOff) {
    await expect(page.getByTestId('jobs-notice')).toContainText('SQL Server Agent')
    await page.getByTestId('change-go').click()
    await expect(dialog).toContainText('MSSQL_AGENT_ENABLED')
    await page.getByTestId('change-cancel').click()
  } else {
    await page.getByTestId('change-go').click()
    await expect(dialog).toHaveCount(0)
  }

  await row.locator('[data-action="delete"]').click()
  await confirmChange(page, 'sp_delete_job')
  await expect(row).toHaveCount(0)
})
