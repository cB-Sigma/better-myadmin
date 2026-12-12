import { expect, test } from '@playwright/test'
import { SUFFIX, adminPage, confirmChange, execute, scalar } from './admin-fixtures.ts'
import { login } from './fixtures.ts'

/**
 * The Jobs page of pg_cron at the server level: schedule, edit, run history, unschedule. It needs a
 * server that preloads pg_cron with its jobs in the postgres database (docker/dev.compose.yml,
 * profile pgcron: BMA_PG_PORT=5421); elsewhere it is skipped.
 */
const JOB = `bmae2e_job_${SUFFIX}`
let cron = false

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const page = await adminPage(browser)
  const where = await scalar(page, "SELECT coalesce(current_setting('cron.database_name', true), '')")
  const available = await scalar(
    page,
    "SELECT count(*)::text FROM pg_available_extensions WHERE name = 'pg_cron'",
  )
  cron = where === 'postgres' && available === '1'
  if (cron) await execute(page, 'CREATE EXTENSION IF NOT EXISTS pg_cron')
  await page.close()
})

test.afterAll(async ({ browser }) => {
  if (!cron) return
  const page = await adminPage(browser)
  await execute(page, `SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname = '${JOB}'`)
  await execute(page, `DELETE FROM cron.job_run_details WHERE command = 'SELECT 1 -- ${JOB}'`)
  await page.close()
})

test('a job is scheduled, edited, its runs read page by page, then unscheduled', async ({ page }) => {
  test.skip(!cron, 'pg_cron is not preloaded on this server')
  await login(page)
  await page.goto('/s/1/jobs')
  await expect(page.getByTestId('engine-jobs')).toBeVisible()

  await page.getByTestId('jobs-schedule').click()
  await page.getByTestId('job-name').fill(JOB)
  await page.getByTestId('job-schedule').fill('0 4 * * *')
  await page.getByTestId('job-command').fill("SELECT 'host=h password=hunter2'")
  await page.getByTestId('job-active').uncheck()
  await page.getByTestId('job-submit').click()
  await confirmChange(page, 'cron.schedule_in_database', `'${JOB}'`, 'active := false')
  const row = page.getByTestId('jobs-table').locator(`tr[data-job="${JOB}"]`)
  await expect(row).toContainText('0 4 * * *')
  await expect(row).toContainText('password=********')
  await expect(row).not.toContainText('hunter2')
  await expect(row.locator('[data-active]')).toHaveAttribute('data-active', 'false')

  // the command holds a password: left as it is unless typed again
  await row.locator('[data-action="edit"]').click()
  await expect(page.getByTestId('job-command')).toHaveValue('')
  await page.getByTestId('job-schedule').fill('*/15 * * * *')
  await page.getByTestId('job-active').check()
  await page.getByTestId('job-submit').click()
  await confirmChange(page, 'cron.alter_job', "schedule := '*/15 * * * *'", 'active := true')
  await expect(row).toContainText('*/15 * * * *')
  expect(await scalar(page, `SELECT command FROM cron.job WHERE jobname = '${JOB}'`)).toContain('hunter2')

  // the run history of the job, 25 to a page
  const id = await scalar(page, `SELECT jobid::text FROM cron.job WHERE jobname = '${JOB}'`)
  await execute(
    page,
    `INSERT INTO cron.job_run_details (jobid, runid, database, username, command, status, return_message, start_time, end_time)
     SELECT ${id}, nextval('cron.runid_seq'), 'postgres', 'postgres', 'SELECT 1 -- ${JOB}',
            CASE WHEN i = 30 THEN 'failed' ELSE 'succeeded' END, 'SELECT 1',
            now() - make_interval(mins => 100 - i), now() - make_interval(mins => 100 - i)
       FROM generate_series(1, 30) i`,
  )
  await row.locator('[data-action="runs"]').click()
  const runs = page.getByTestId('jobs-runs-table')
  await expect(runs).toHaveAttribute('data-total', '30')
  await expect(runs.locator('tbody tr[data-run]')).toHaveCount(25)
  await expect(runs.locator('tbody tr[data-run]').first()).toHaveAttribute('data-status', 'failed')
  await page.getByTestId('jobs-runs-older').click()
  await expect(runs.locator('tbody tr[data-run]')).toHaveCount(5)
  await expect(page.getByTestId('jobs-runs-older')).toBeDisabled()

  await row.locator('[data-action="unschedule"]').click()
  await expect(page.getByTestId('change-dialog')).toContainText('cron.unschedule')
  await confirmChange(page, 'make it inactive instead')
  await expect(row).toHaveCount(0)
})
