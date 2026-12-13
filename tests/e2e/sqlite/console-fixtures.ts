import { execFileSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Page, expect } from '@playwright/test'

/**
 * What the specs of the query page and the edit grid share. A spec has database files of its own,
 * written into the directory the server of bma-sqlite.config.ts offers: a database of a SQLite
 * server is a file there, listed as soon as it exists.
 */

/** The directory the server offers (`SQLITE_ROOT/data` of bma-sqlite.config.ts). */
const DATA = join(tmpdir(), `bma-e2e-sqlite-${process.env.BMA_E2E_SQLITE_PORT ?? 8171}`, 'data')

/** The name of a database of one spec file of one run. */
export const databaseOf = (what: string) => `c-${what}-${process.pid}.db`

const RUNNER = `
const { DatabaseSync } = require('node:sqlite')
const db = new DatabaseSync(process.argv[1])
try { db.exec(process.argv[2]) } finally { db.close() }
`

/**
 * Runs a script on a database file from a process of its own, as another program would: it makes
 * the database when there is none, and it is another connection to one the server has open.
 */
export function script(database: string, sql: string): void {
  execFileSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '-e', RUNNER, join(DATA, database), sql],
    { stdio: ['ignore', 'inherit', 'inherit'] },
  )
}

/** Removes a database of a spec with what SQLite keeps beside it. */
export function removeDatabase(database: string): void {
  for (const suffix of ['', '-journal', '-wal', '-shm'])
    rmSync(join(DATA, database + suffix), { force: true })
}

/** The server has no accounts: the first page is the server's. */
export async function open(page: Page) {
  await page.goto('/')
  await expect(page.getByTestId('engine-home')).toBeVisible()
}

export const sqlPage = (database: string) => `/s/1/db/${encodeURIComponent(database)}/sql`
export const tablePage = (database: string, table: string, schema = 'main') =>
  `/s/1/db/${encodeURIComponent(database)}/schema/${schema}/t/${encodeURIComponent(table)}`

interface Answer {
  statements?: { text: string; rows: unknown[][]; error: { message: string } | null }[]
  error?: { message: string }
}

/** Runs a script through the query API (a pooled connection of the server); throws on the first failure. */
export async function runSql(page: Page, database: string, text: string): Promise<unknown[][]> {
  const token = (await page.context().cookies()).find((c) => c.name === 'bma_token')?.value ?? ''
  const res = await page.request.post(`/api/servers/1/databases/${encodeURIComponent(database)}/execute`, {
    headers: { 'X-BMA-Token': token },
    data: { query: { language: 'sql:sqlite', text } },
  })
  const body = (await res.json()) as Answer
  if (!res.ok()) throw new Error(`execute: ${res.status()} ${body.error?.message ?? ''}`)
  const failed = body.statements?.find((s) => s.error !== null)
  if (failed !== undefined) throw new Error(`${failed.error?.message}: ${failed.text.slice(0, 200)}`)
  return body.statements?.at(-1)?.rows ?? []
}

/** Replaces what the query page's editor holds. */
export async function typeQuery(page: Page, text: string) {
  const editor = page.getByTestId('engine-console').locator('.cm-content')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  await page.keyboard.insertText(text)
}

/** Types a script and runs it, with the completion list that typing may have opened closed first. */
export async function run(page: Page, text: string) {
  await typeQuery(page, text)
  await page.waitForTimeout(250)
  await page.keyboard.press('Escape')
  await page.getByTestId('engine-run').click()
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
