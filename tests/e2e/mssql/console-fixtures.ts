import { type Browser, type Page, expect } from '@playwright/test'

export const MSSQL = {
  user: process.env.BMA_MSSQL_USER ?? 'sa',
  password: process.env.BMA_MSSQL_PASSWORD ?? 'Bma-Dev-Pass-2026!',
}

/** The database of one spec file of one run: of this process, so runs side by side do not meet. */
export const databaseOf = (what: string) => `bmac_e2e_${what}_${process.pid}`

export async function login(page: Page) {
  await page.goto('/')
  await page.fill('#input_username', MSSQL.user)
  await page.fill('#input_password', MSSQL.password)
  await page.click('#input_go')
  await expect(page.getByTestId('engine-home')).toBeVisible()
}

/** Runs a script as the logged-in user through the query API; throws on the first failing batch. */
export async function runSql(page: Page, text: string, database?: string): Promise<void> {
  const token = (await page.context().cookies()).find((c) => c.name === 'bma_token')?.value ?? ''
  const path = database === undefined ? '' : `/databases/${encodeURIComponent(database)}`
  const res = await page.request.post(`/api/servers/1${path}/execute`, {
    headers: { 'X-BMA-Token': token },
    data: { query: { language: 'sql:mssql', text } },
  })
  const body = (await res.json()) as {
    statements?: { text: string; error: { message: string } | null }[]
    error?: { message: string }
  }
  if (!res.ok()) throw new Error(`execute: ${res.status()} ${body.error?.message ?? ''}`)
  const failed = body.statements?.find((s) => s.error !== null)
  if (failed !== undefined) throw new Error(`${failed.error?.message}: ${failed.text.slice(0, 200)}`)
}

/** A page of its own, signed in: for what a spec does before and after its tests. */
export async function withAdmin(browser: Browser, baseURL: string, work: (page: Page) => Promise<void>) {
  const page = await browser.newPage({ baseURL })
  try {
    await login(page)
    await work(page)
  } finally {
    await page.close()
  }
}

export const dropDatabase = (name: string) => `
IF DB_ID('${name}') IS NOT NULL
BEGIN
  ALTER DATABASE [${name}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE
  DROP DATABASE [${name}]
END`

/** Replaces what the query page's editor holds. */
export async function typeQuery(page: Page, text: string) {
  const editor = page.getByTestId('engine-console').locator('.cm-content')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  await page.keyboard.insertText(text)
}

/** Requests the server refused and errors of the page. */
export function watchFailures(page: Page): string[] {
  const bad: string[] = []
  page.on('response', (r) => {
    if (r.status() >= 400) bad.push(`${r.status()} ${r.url()}`)
  })
  page.on('pageerror', (e) => bad.push(String(e)))
  return bad
}
