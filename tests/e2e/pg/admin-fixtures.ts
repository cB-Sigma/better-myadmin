import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Browser, type Page, expect } from '@playwright/test'
import { DB, E2E_PORT, PG, login } from './fixtures.ts'

/** Names of one run of the administration specs: of this port and process, as the suite's database. */
export const SUFFIX = `${E2E_PORT}_${process.pid}`
export const dbName = (tag: string) => `${DB}_${tag}`

/** A page logged in as the superuser (or another account), outside a test: for set-up and clean-up. */
export async function adminPage(browser: Browser, user = PG.user, password = PG.password): Promise<Page> {
  const page = await browser.newPage({ baseURL: `http://127.0.0.1:${E2E_PORT}` })
  await login(page, user, password)
  return page
}

const token = async (page: Page) =>
  (await page.context().cookies()).find((c) => c.name === 'bma_token')?.value ?? ''

interface Executed {
  statements: { text: string; error: { message: string; sqlState?: string } | null; rows: unknown[][] }[]
}

/** Runs a script through the query API and answers what each statement gave. */
export async function execute(page: Page, text: string, database?: string): Promise<Executed> {
  const path = database === undefined ? '' : `/databases/${encodeURIComponent(database)}`
  const res = await page.request.post(`/api/servers/1${path}/execute`, {
    headers: { 'X-BMA-Token': await token(page) },
    data: { query: { language: 'sql:postgresql', text } },
    timeout: 90_000,
  })
  return (await res.json()) as Executed
}

/** The rows of one query, as text cells. */
export async function rows(page: Page, text: string, database?: string): Promise<string[][]> {
  const r = await execute(page, text, database)
  const last = r.statements.at(-1)
  if (last === undefined || last.error !== null) throw new Error(`${last?.error?.message}: ${text}`)
  return last.rows.map((row) => row.map((c) => (c === null ? 'NULL' : String(c))))
}

export async function scalar(page: Page, text: string, database?: string): Promise<string> {
  return (await rows(page, text, database))[0]?.[0] ?? ''
}

/** Confirms the change dialog after checking the statements it shows. */
export async function confirmChange(page: Page, ...expected: (string | RegExp)[]): Promise<void> {
  const dialog = page.getByTestId('change-dialog')
  await expect(dialog).toBeVisible()
  for (const e of expected) await expect(dialog).toContainText(e)
  await page.getByTestId('change-go').click()
  await expect(dialog).toHaveCount(0)
}

/** Fills a field of a described form (object properties, options) by its property name. */
export async function setField(page: Page, name: string, value: string | boolean): Promise<void> {
  const field = page.locator(`[data-field="${name}"]`).last()
  if (typeof value === 'boolean') await field.setChecked(value)
  else if ((await field.evaluate((e) => e.tagName)) === 'SELECT') await field.selectOption(value)
  else await field.fill(value)
}

/** Requests the server refused and errors of the page, for pages that must ask for nothing they lack. */
export function watchFailures(page: Page): string[] {
  const bad: string[] = []
  page.on('response', (r) => {
    if (r.status() >= 400) bad.push(`${r.status()} ${r.url()}`)
  })
  page.on('pageerror', (e) => bad.push(String(e)))
  return bad
}

interface OwnSession {
  query: (text: string) => Promise<unknown>
  end: () => Promise<void>
}

/**
 * A connection of the test process itself, as the plain role and named by `application`: the one
 * session the activity spec may cancel and end.
 */
export async function ownSession(database: string, application: string): Promise<OwnSession> {
  const here = dirname(fileURLToPath(import.meta.url))
  const require = createRequire(join(here, '../../../packages/engine-postgresql/package.json'))
  const { Client } = require('pg') as {
    Client: new (
      config: object,
    ) => OwnSession & { connect: () => Promise<void>; on: (e: string, f: () => void) => void }
  }
  const client = new Client({
    host: process.env.BMA_PG_HOST ?? '127.0.0.1',
    port: Number(process.env.BMA_PG_PORT ?? 5419),
    user: PG.plainUser,
    password: PG.plainPassword,
    database,
    application_name: application,
  })
  // the server ends this connection on purpose
  client.on('error', () => {})
  await client.connect()
  return { query: (text) => client.query(text), end: () => client.end().catch(() => undefined) }
}
