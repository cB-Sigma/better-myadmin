import { randomBytes } from 'node:crypto'
import { type ConfigInput, type ServerInput, resolveConfig } from '@bettermyadmin/config'
import { connect, rawQuery } from '../../../../tests/pg/support/client.ts'
import { PG_ROLES, type PgRole, pgTarget } from '../../../../tests/pg/support/target.ts'
import type { AppConfig } from '../../src/config.ts'
import { testApp } from '../support/app.ts'

/**
 * The in-process application with one PostgreSQL server (the `pg` project's target,
 * tests/pg/support/target.ts), for tests of the engine-neutral API.
 */
export const SECRET = 'test-secret-test-secret-test-secret!'
export const PG = pgTarget()
export const SQL = 'sql:postgresql'

/** A name no other run uses: roles and application names are shared by the whole server. */
export const unique = (label: string) => `bmah_${label}_${process.pid}_${randomBytes(4).toString('hex')}`

export function pgConfig(server: ServerInput = {}, o: ConfigInput = {}): AppConfig {
  return resolveConfig(
    {
      blowfish_secret: SECRET,
      DataDir: '',
      Servers: [{ host: PG.host, port: PG.port, engine: 'postgresql', ...server }],
    },
    o,
  )
}

/** A JSON answer, read by path. */
// biome-ignore lint/suspicious/noExplicitAny: the tests assert on what they read
export type Json = Record<string, any>

export function pgApp(cfg: AppConfig = pgConfig()) {
  const t = testApp(cfg)
  const req = async (method: string, path: string, body?: unknown, headers?: Record<string, string>) => {
    const r = await t.req(method, path, body, headers)
    return { ...r, json: r.json as Json }
  }
  return {
    ...t,
    req,
    /** Cookie login as a role of docker/seed/pg/10-roles.sql. */
    async loginAs(role: PgRole = 'super', server = 1) {
      await req('GET', '/api/auth/state')
      return req('POST', '/api/auth/login', {
        server,
        username: PG_ROLES[role].user,
        password: PG_ROLES[role].password,
      })
    },
    get: (path: string, headers?: Record<string, string>) => req('GET', path, undefined, headers),
    post: (path: string, body: unknown = {}) => req('POST', path, body),
    async close() {
      await t.deps.engines.closeAll()
      await t.close()
    },
  }
}
export type PgApp = ReturnType<typeof pgApp>

/** `?name=<json>` for the reference parameters of the neutral API. */
export const q = (params: Record<string, unknown>) =>
  `?${Object.entries(params)
    .map(([k, v]) => `${k}=${encodeURIComponent(typeof v === 'string' ? v : JSON.stringify(v))}`)
    .join('&')}`

/** One statement as the superuser, outside the application; rows as the server's text. */
export async function admin(
  text: string,
  values?: Array<string | null>,
  database?: string,
): Promise<Array<Array<string | null>>> {
  const client = await connect(database !== undefined ? { database } : {})
  try {
    return (await rawQuery(client, text, values)).rows
  } finally {
    await client.end()
  }
}

/** The connections of an application name that are open right now. */
export async function connectionsOf(applicationName: string): Promise<number> {
  const rows = await admin('SELECT count(*)::text FROM pg_stat_activity WHERE application_name = $1', [
    applicationName,
  ])
  return Number(rows[0]?.[0] ?? 0)
}

export async function until(check: () => Promise<boolean>, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return check()
}
