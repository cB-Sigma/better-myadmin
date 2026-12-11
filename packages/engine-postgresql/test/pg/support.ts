import { randomBytes } from 'node:crypto'
import type { EngineError, NativeQuery, ResultItem } from '@bettermyadmin/engine-api'
import type {
  Credentials,
  OpenRequest,
  Scope,
  ServerConfig,
  StatementLog,
} from '@bettermyadmin/engine-api/server'
import { quoteIdentAlways as quoteIdent, quoteLiteral } from '@bettermyadmin/pg-sql'
import pgDriver from 'pg'
import { PG_SQL } from '../../src/descriptor/index.ts'

/** Where the test server is: a throw-away PostgreSQL the suite may create databases and roles on. */
export const HOST = process.env.BMA_PG_HOST ?? '127.0.0.1'
export const PORT = Number(process.env.BMA_PG_PORT ?? 5432)
export const SUPER: Credentials = {
  user: process.env.BMA_PG_USER ?? 'postgres',
  password: process.env.BMA_PG_PASSWORD ?? 'postgres',
}
/**
 * What every database and role of the suite is named after. Two runs against one server (two
 * worktrees, two jobs) must not share it: set BMA_PG_PREFIX to tell them apart.
 */
export const PREFIX = process.env.BMA_PG_PREFIX ?? 'bma_core'
/**
 * A name of this test process alone. Two worktrees running the same file against one server
 * would otherwise drop and create each other's database, so the process id and a random token
 * are part of every name a file creates and drops.
 */
const RUN = `${process.pid}_${randomBytes(3).toString('hex')}`
export const named = (suffix: string): string => `${PREFIX}_${RUN}_${suffix}`
/** A name every run shares: for what is created once per server and never dropped. */
export const shared = (suffix: string): string => `${PREFIX}_${suffix}`
/** A role with no attributes: what catalogue and data tests connect as. */
export const PLAIN: Credentials = { user: shared('plain'), password: 'plain-secret' }

export const server = (extra: Record<string, unknown> = {}): ServerConfig => ({
  index: 1,
  engine: 'postgresql',
  host: HOST,
  port: PORT,
  ssl_mode: 'disable',
  ...extra,
})

export interface LogEntry {
  query: NativeQuery
  label?: string
  ms: number
  rows: number | null
  error?: EngineError
  redacted?: boolean
}
export function collector(): StatementLog & { entries: LogEntry[] } {
  const entries: LogEntry[] = []
  return { entries, record: (e) => void entries.push(e) }
}

let logins = 0
/** An open request; each call without `loginKey` is a login of its own. */
export function request(
  scope: Scope,
  opts: { creds?: Credentials; server?: ServerConfig; loginKey?: string; log?: StatementLog } = {},
): OpenRequest {
  return {
    loginKey: opts.loginKey ?? `login-${process.pid}-${++logins}`,
    server: opts.server ?? server(),
    creds: opts.creds ?? SUPER,
    scope,
    log: opts.log ?? { record: () => {} },
  }
}
export const dbScope = (database: string, schema?: string): Scope => ({
  level: 'namespace',
  path: [
    { kind: 'database', name: database },
    ...(schema !== undefined ? [{ kind: 'schema', name: schema }] : []),
  ],
})

/** Runs fixture SQL as the superuser, on the driver directly. */
export async function admin(database: string, sql: string): Promise<void> {
  const client = new pgDriver.Client({
    host: HOST,
    port: PORT,
    user: SUPER.user,
    password: SUPER.password,
    database,
  })
  await client.connect()
  try {
    await client.query(sql)
  } finally {
    await client.end()
  }
}

/** A fresh database for a test file, and the plain role (created once per server). */
export async function freshDatabase(name: string): Promise<void> {
  // test files run side by side: another one may create the role between the check and the CREATE
  await admin(
    'postgres',
    `DO $$ BEGIN
       IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = ${quoteLiteral(PLAIN.user)}) THEN
         CREATE ROLE ${quoteIdent(PLAIN.user)} LOGIN PASSWORD ${quoteLiteral(PLAIN.password)};
       END IF;
     EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
     END $$`,
  )
  await admin('postgres', `DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`)
  // the template is busy while another CREATE DATABASE copies it or a session is in it
  for (let attempt = 0; ; attempt++) {
    try {
      await admin('postgres', `CREATE DATABASE ${quoteIdent(name)}`)
      return
    } catch (e) {
      if ((e as { code?: string }).code !== '55006' || attempt >= 20) throw e
      await new Promise((done) => setTimeout(done, 250))
    }
  }
}
export async function dropDatabase(name: string): Promise<void> {
  await admin('postgres', `DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`)
}

export const sql = (text: string, params?: readonly (string | null)[]): NativeQuery => ({
  language: PG_SQL,
  text,
  ...(params ? { params } : {}),
})

export async function collect(items: AsyncIterable<ResultItem>): Promise<ResultItem[]> {
  const out: ResultItem[] = []
  for await (const item of items) out.push(item)
  return out
}
export const ofKind = <K extends ResultItem['kind']>(items: ResultItem[], kind: K) =>
  items.filter((i): i is Extract<ResultItem, { kind: K }> => i.kind === kind)
/** All rows of all results, flattened. */
export const rowsOf = (items: ResultItem[]) => ofKind(items, 'rows').flatMap((r) => r.rows)
