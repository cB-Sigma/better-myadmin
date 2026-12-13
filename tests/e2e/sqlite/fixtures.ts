import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Page, expect } from '@playwright/test'
import { SecretBox } from '../../../apps/server/src/session/crypto.ts'

export const E2E_PORT = Number(process.env.BMA_E2E_SQLITE_PORT ?? 8171)
/** Where bma-sqlite.config.ts had make-fixture.mjs write the files (not imported: it writes them). */
export const SQLITE_ROOT = join(tmpdir(), `bma-e2e-sqlite-${E2E_PORT}`)
/** The blowfish_secret of bma-sqlite.config.ts: the specs write the sign-on cookie with it. */
const SECRET = 'e2e-secret-e2e-secret-e2e-secret-0123'

/** Server 1: config, one person (e2e). */
export const ONE = 1
/** Server 2: signon, per-person rules. */
export const PEOPLE = 2
/** Server 3: signon (the same cookie), an open directory with narrower entries inside it. */
export const NESTED = 3

/** Requests the server refused, by status, and errors of the page. */
export function watchFailures(page: Page): string[] {
  const bad: string[] = []
  page.on('response', (r) => {
    if (r.status() >= 400) bad.push(`${r.status()} ${r.url()}`)
  })
  page.on('pageerror', (e) => bad.push(String(e)))
  return bad
}

export interface Person {
  user: string
  email?: string
  groups?: string[]
}

/**
 * Signs `person` on to server 2 as the sign-on application would: the SignonPeople cookie with
 * the login, and the e-mail address and groups the identity source vouched for.
 */
export async function signOn(page: Page, person: Person): Promise<void> {
  const data = {
    PMA_single_signon_user: person.user,
    PMA_single_signon_password: '',
    ...(person.email !== undefined ? { BMA_signon_email: person.email } : {}),
    BMA_signon_groups: person.groups ?? [],
  }
  const value = new SecretBox(SECRET, 'signon').encrypt(JSON.stringify(data))
  // leave the page first: its requests still in flight would answer "signed out" without the
  // cookies, and its redirect to the sign-on URL would abort the navigation below
  await page.goto('about:blank')
  await page.context().clearCookies()
  await page.context().addCookies([{ name: 'SignonPeople', value, url: `http://127.0.0.1:${E2E_PORT}/` }])
  await page.goto(`/s/${PEOPLE}`)
  await expect(page.getByTestId('engine-home')).toBeVisible()
}

/** The labels of the databases a server lists for the signed-in person. */
export async function databases(page: Page, server: number): Promise<string[]> {
  const res = await page.request.get(`/api/servers/${server}/tree`)
  if (!res.ok()) throw new Error(`tree: ${res.status()}`)
  const body = (await res.json()) as { nodes: { label: string }[] }
  return body.nodes.map((n) => n.label).sort()
}

/** Runs one statement in a database through the query API: the error message, or null. */
export async function execute(page: Page, server: number, database: string, text: string) {
  const token = (await page.context().cookies()).find((c) => c.name === 'bma_token')?.value ?? ''
  const res = await page.request.post(
    `/api/servers/${server}/databases/${encodeURIComponent(database)}/execute`,
    { headers: { 'X-BMA-Token': token }, data: { query: { language: 'sql:sqlite', text } } },
  )
  const body = (await res.json()) as {
    statements?: { error: { message: string; kind?: string } | null; rows?: unknown[][] }[]
    error?: { message: string }
  }
  return {
    status: res.status(),
    body,
    error: body.error?.message ?? body.statements?.[0]?.error?.message ?? null,
  }
}
