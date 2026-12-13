import { expect, test } from '@playwright/test'
import { oathTotp } from '../../../apps/server/src/preferences/totp.ts'
import { adminPage, dbName, watchFailures } from './admin-fixtures.ts'
import { PG, login, runSql } from './fixtures.ts'

/**
 * The shared shell on a PostgreSQL server: Settings (kept in the local store, there being no
 * configuration storage), two-factor authentication, the console drawer with its history and
 * options, the keyboard shortcuts and the command palette.
 */
const DBS = dbName('shell')

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const page = await adminPage(browser)
  await runSql(page, `CREATE DATABASE ${DBS}`)
  await runSql(
    page,
    `CREATE SCHEMA app;
     CREATE TABLE app.widgets (id integer PRIMARY KEY, label text);
     INSERT INTO app.widgets SELECT g, 'widget ' || g FROM generate_series(1, 40) g;
     CREATE SEQUENCE app.widget_seq;
     CREATE FUNCTION app.widget_count() RETURNS bigint LANGUAGE sql AS 'select count(*) from app.widgets';
     GRANT USAGE ON SCHEMA app TO ${PG.plainUser};
     GRANT SELECT ON app.widgets TO ${PG.plainUser};`,
    DBS,
  )
  await page.close()
})

test.afterAll(async ({ browser }) => {
  const page = await adminPage(browser)
  await runSql(page, `DROP DATABASE IF EXISTS ${DBS} WITH (FORCE)`)
  await page.close()
})

test('Settings: reached from the user menu, a form saves and stays saved, MySQL-only pages are not offered', async ({
  page,
}) => {
  const bad = watchFailures(page)
  await login(page)
  await page.locator('#userAccountDropdown button').click()
  await page.getByRole('menuitem', { name: 'Settings' }).click()
  await expect(page).toHaveURL(/\/s\/1\/preferences\/manage$/)
  const pills = page.locator('#user_prefs_tabs')
  await expect(pills).toBeVisible()
  await expect(pills.getByRole('link', { name: 'Features' })).toBeVisible()
  await expect(pills.getByRole('link', { name: 'Two-factor authentication' })).toBeVisible()
  // the dump and import formats of the MySQL pages: nothing to set here
  await expect(pills.getByRole('link', { name: 'Export' })).toHaveCount(0)
  await expect(pills.getByRole('link', { name: 'Import' })).toHaveCount(0)
  // the local store keeps them: no "current session only" notice
  await expect(page.getByText('saved for current session only')).toHaveCount(0)

  await pills.getByRole('link', { name: 'Main panel' }).click()
  await expect(page).toHaveURL(/\/preferences\/main-panel$/)
  await expect(page.getByText('only take effect on MySQL and MariaDB servers')).toBeVisible()
  await page.locator('#Browse-tab').click()
  const rows = page.locator('select#MaxRows')
  await expect(rows).toHaveValue('25')
  await rows.selectOption('50')
  await page.locator('#Browse input[name=submit_save]').click()
  await expect(page.getByText('Configuration has been saved.')).toBeVisible()
  await expect(page).toHaveURL(/saved=1/)
  await page.reload()
  await page.locator('#Browse-tab').click()
  await expect(page.locator('select#MaxRows')).toHaveValue('50')

  // the preference is the user's on this server: the browse page starts with that many rows
  await page.goto(`/s/1/db/${DBS}/schema/app/t/widgets/browse`)
  await expect(page.getByTestId('engine-grid').locator('tbody tr')).toHaveCount(40)
  await expect(page.getByTestId('engine-limit')).toHaveValue('50')

  // back to the default, so the other specs of the run start from it
  await page.goto('/s/1/preferences/main-panel')
  await page.locator('#Browse-tab').click()
  await page.locator('select#MaxRows').selectOption('25')
  await page.locator('#Browse input[name=submit_save]').click()
  await expect(page.getByText('Configuration has been saved.')).toBeVisible()

  // pages that are not offered are no pages
  await page.goto('/s/1/preferences/export')
  await expect(page.getByTestId('engine-not-available')).toBeVisible()
  expect(bad).toEqual([])
})

test('two-factor authentication: set up with an authentication application, asked at the next login, removed', async ({
  page,
}) => {
  await login(page, PG.plainUser, PG.plainPassword)
  await page.goto('/s/1/preferences/two-factor')
  await expect(
    page.getByText('Two-factor authentication is available, but not configured for this account.'),
  ).toBeVisible()
  await page.getByRole('radio', { name: /^Authentication Application/ }).check()
  await page.getByRole('button', { name: 'Configure two-factor authentication' }).click()
  const secret =
    (await page
      .locator('strong')
      .filter({ hasText: /^[A-Z2-7]{16}$/ })
      .textContent()) ?? ''
  expect(secret).toMatch(/^[A-Z2-7]{16}$/)
  await page.locator('input[name="2fa_code"]').fill(oathTotp(secret, Math.floor(Date.now() / 30000)))
  await page.getByRole('button', { name: 'Enable two-factor authentication' }).click()
  await expect(page.getByText('Two-factor authentication has been configured.')).toBeVisible()

  // leave the app first: a response still in flight would set the session cookie again
  await page.goto('about:blank')
  await page.context().clearCookies()
  await page.goto('/')
  await page.fill('#input_username', PG.plainUser)
  await page.fill('#input_password', PG.plainPassword)
  await page.click('#input_go')
  await expect(
    page.getByText('You have enabled two factor authentication, please confirm your login.'),
  ).toBeVisible()
  await page.locator('[id="2faCodeInput"]').fill(oathTotp(secret, Math.floor(Date.now() / 30000)))
  await page.getByRole('button', { name: 'Verify' }).click()
  await expect(page.getByTestId('engine-home')).toBeVisible()

  await page.goto('/s/1/preferences/two-factor')
  await page.getByRole('button', { name: 'Disable two-factor authentication' }).click()
  await expect(page.getByText('Confirm disabling two-factor authentication')).toBeVisible()
  await page.locator('[id="2faCodeInput"]').fill(oathTotp(secret, Math.floor(Date.now() / 30000)))
  await page.getByRole('button', { name: 'Disable two-factor authentication' }).click()
  await expect(page.getByText('Two-factor authentication has been removed.')).toBeVisible()
})

test('console drawer: runs a script on the query page of the place, keeps its history and its options', async ({
  page,
}) => {
  const bad = watchFailures(page)
  await login(page)
  await page.goto(`/s/1/db/${DBS}/schema/app/t/widgets/browse`)
  const drawer = page.locator('#pma_console')
  await expect(drawer).toBeVisible()
  // what the MySQL pages' configuration storage holds is not offered
  await drawer.locator('.console_switch').click()
  await expect(drawer.locator('.query_input .cm-content')).toBeVisible()
  await expect(drawer.locator('button.bookmarks')).toHaveCount(0)
  await expect(drawer.locator('button.debug')).toHaveCount(0)

  await drawer.locator('.query_input .cm-content').click()
  await page.keyboard.type('SELECT count(*) AS how_many FROM app.widgets')
  await page.keyboard.press('Control+Enter')
  // the script ran on the query page of the schema the table is in
  await expect(page).toHaveURL(new RegExp(`/s/1/db/${DBS}/schema/app/sql$`))
  await expect(
    page.getByTestId('engine-console').getByRole('cell', { name: '40', exact: true }),
  ).toBeVisible()
  const line = drawer.locator('.message[data-state="successed"]')
  await expect(line).toHaveCount(1)
  await expect(line).toContainText('how_many')

  // a second one on the page that is open: no navigation, the result is replaced
  await drawer.locator('.query_input .cm-content').click()
  await page.keyboard.type('SELECT nothing FROM app.no_such_table')
  await page.keyboard.press('Control+Enter')
  await expect(drawer.locator('.message[data-state="failed"]')).toHaveCount(1)
  await expect(page.getByTestId('engine-console')).toContainText('no_such_table')

  // the arrow keys bring back what was run
  await drawer.locator('.query_input .cm-content').click()
  await page.keyboard.press('ArrowUp')
  await expect(drawer.locator('.query_input .cm-content')).toContainText('no_such_table')
  await page.keyboard.press('ArrowUp')
  await expect(drawer.locator('.query_input .cm-content')).toContainText('how_many')
  await page.keyboard.press('Control+l')
  await expect(drawer.locator('.query_input .cm-content')).not.toContainText('how_many')

  // Clear hides the lines; History shows what is kept
  await drawer.locator('button.clear').click()
  await expect(drawer.locator('.message:not(.welcome)')).toHaveCount(0)
  await drawer.locator('button.history').click()
  await expect(drawer.locator('.message:not(.welcome)').first()).toContainText('how_many')

  // options: the one that needs the MySQL pages is not there, and a choice is kept
  await drawer.locator('button.options').click()
  const options = page.locator('#pma_console_options')
  await expect(options.locator('#consoleOptionsEnterExecutesCheckbox')).toBeVisible()
  await expect(options.locator('#consoleOptionsCurrentQueryCheckbox')).toHaveCount(0)
  const saved = page.waitForResponse(
    (r) => r.url().endsWith('/console/config') && r.request().method() === 'POST',
  )
  await options.locator('#consoleOptionsStartHistoryCheckbox').check()
  expect((await saved).ok()).toBe(true)
  await options.locator('.switch_button').click()

  // a reload: the drawer is open as it was left, with the history shown at start
  await page.reload()
  await expect(drawer.locator('.query_input .cm-content')).toBeVisible()
  await expect(drawer.locator('.message.history').first()).toContainText('how_many')
  // put the options back
  await drawer.locator('button.options').click()
  const back = page.waitForResponse(
    (r) => r.url().endsWith('/console/config') && r.request().method() === 'POST',
  )
  await page.locator('#consoleOptionsStartHistoryCheckbox').uncheck()
  expect((await back).ok()).toBe(true)
  await page.locator('#pma_console_options .switch_button').click()
  const closed = page.waitForResponse(
    (r) => r.url().endsWith('/console/config') && r.request().method() === 'POST',
  )
  await drawer.locator('.console_switch').click()
  expect((await closed).ok()).toBe(true)
  await expect(drawer.locator('.query_input')).toHaveCount(0)
  expect(bad.filter((b) => !b.includes('no_such_table'))).toEqual([])
})

test('keyboard shortcuts: the console, the tabs of the level, home and the list of keys', async ({
  page,
}) => {
  await login(page)
  await page.goto(`/s/1/db/${DBS}/schema/app/t/widgets/browse`)
  await expect(page.getByTestId('engine-grid')).toBeVisible()
  const drawer = page.locator('#pma_console')
  await expect(drawer).toBeVisible()
  // Ctrl+Alt+C toggles the console from anywhere
  await page.keyboard.press('Control+Alt+c')
  await expect(drawer.locator('.query_input .cm-content')).toBeVisible()
  await page.keyboard.press('Control+Alt+c')
  await expect(drawer.locator('.query_input')).toHaveCount(0)
  // T then S: the table's structure; T then F: its search
  await page.locator('#page_content').click({ position: { x: 5, y: 5 } })
  await page.keyboard.press('t')
  await page.keyboard.press('s')
  await expect(page).toHaveURL(/\/t\/widgets\/structure$/)
  await page.keyboard.press('t')
  await page.keyboard.press('f')
  await expect(page).toHaveURL(/\/t\/widgets\/search$/)
  // ? lists the keys, without the ones of the MySQL pages
  await page.locator('#page_content').click({ position: { x: 5, y: 5 } })
  await page.keyboard.press('Shift+?')
  const help = page.getByRole('dialog')
  await expect(help.getByText('Keyboard shortcuts')).toBeVisible()
  await expect(help.getByText('Toggle the console').first()).toBeVisible()
  await expect(help.getByText('New query tab')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(help).toBeHidden()
  // H: home
  await page.keyboard.press('h')
  await expect(page.getByTestId('engine-home')).toBeVisible()
})

test('command palette: the tabs of the level, the common commands and objects of every kind by name', async ({
  page,
}) => {
  const bad = watchFailures(page)
  await login(page)
  await page.goto(`/s/1/db/${DBS}/schema/app/t/widgets/browse`)
  await expect(page.getByTestId('engine-grid')).toBeVisible()
  await page.locator('#bma_command_palette').click()
  const palette = page.locator('#bma_command_palette_dialog')
  await expect(palette.getByRole('option', { name: 'Structure' })).toBeVisible()
  await expect(palette.getByRole('option', { name: 'Settings' })).toBeVisible()
  await expect(palette.getByRole('option', { name: 'Toggle console' })).toBeVisible()
  // the table that was just opened is among the recent ones
  await expect(palette.getByRole('option', { name: /widgets/ }).first()).toBeVisible()
  await palette.getByRole('combobox').fill('Structure')
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/t\/widgets\/structure$/)

  // the shortcut opens it; a name finds a sequence and a function, not only tables
  await page.keyboard.press('Control+Shift+P')
  await expect(palette.getByRole('combobox')).toBeVisible()
  await palette.getByRole('combobox').fill('widget_')
  await expect(palette.getByRole('option', { name: /widget_seq/ })).toBeVisible()
  await expect(palette.getByRole('option', { name: /widget_count/ })).toBeVisible()
  await palette.getByRole('option', { name: /widget_seq/ }).click()
  await expect(page).toHaveURL(/\/o\/sequence\/widget_seq/)

  // Settings from the palette
  await page.keyboard.press('Control+Shift+P')
  await palette.getByRole('combobox').fill('Settings')
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/preferences\/manage$/)
  await expect(page.locator('#user_prefs_tabs')).toBeVisible()
  expect(bad).toEqual([])
})

test('the object search offers the kinds the engine has: sequences and functions beside tables', async ({
  page,
}) => {
  await login(page)
  await page.goto(`/s/1/db/${DBS}/schema/app/search`)
  const form = page.getByTestId('engine-object-search')
  for (const kind of ['table', 'view', 'matview', 'sequence', 'function', 'type'])
    await expect(form.locator(`[data-kind-filter="${kind}"]`)).toBeVisible()
  // a kind of another engine is not offered
  await expect(form.locator('[data-kind-filter="synonym"]')).toHaveCount(0)
  await page.getByTestId('engine-object-search-text').fill('widget')
  const results = page.getByTestId('engine-object-search-results')
  await expect(results.locator('tbody tr')).toHaveCount(3)
  await form.locator('[data-kind-filter="sequence"]').check()
  await expect(page).toHaveURL(/kinds=sequence/)
  await expect(results.locator('tbody tr')).toHaveCount(1)
  await expect(results).toContainText('widget_seq')
})
