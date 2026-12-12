import type { Cell } from '@bettermyadmin/engine-api'
import type { Credentials, OpenRequest, Scope, ServerConfig } from '@bettermyadmin/engine-api/server'
import { quoteName } from '@bettermyadmin/mssql-sql'
import { MssqlConn, type MssqlSession, createMssqlEngine } from '../../src/server/index.ts'

/** The server the tests run against (vitest.db.config.ts). */
export const SERVER: ServerConfig = {
  index: 1,
  engine: 'mssql',
  host: process.env.BMA_MSSQL_HOST ?? '127.0.0.1',
  port: Number(process.env.BMA_MSSQL_PORT ?? 14322),
  default_database: 'master',
  encrypt: 'mandatory',
  // the test servers present a certificate they signed themselves
  trust_server_certificate: true,
}
export const CREDS: Credentials = {
  user: process.env.BMA_MSSQL_USER ?? 'sa',
  password: process.env.BMA_MSSQL_PASSWORD ?? 'Bma-Dev-Pass-2026!',
}

/** A name of this run: files run one at a time, so the process id keeps two runs apart. */
export const named = (what: string) => `bma_eng_${what}_${process.pid}`

export const request = (
  scope: Scope,
  loginKey = `tests-${process.pid}`,
  log?: OpenRequest['log'],
): OpenRequest => ({
  loginKey,
  server: SERVER,
  creds: CREDS,
  scope,
  log: log ?? { record: () => {} },
})

export const inDatabase = (database: string): Scope => ({
  level: 'namespace',
  path: [{ kind: 'database', name: database }],
})

/** Runs batches as the administrator in a database; each string is one batch. */
export async function admin(database: string, ...batches: string[]): Promise<void> {
  const conn = await MssqlConn.open(SERVER, CREDS, database)
  try {
    for (const b of batches) await conn.exec(b)
  } finally {
    conn.close()
  }
}

/** The rows of a query as the administrator. */
export async function adminRows(database: string, text: string): Promise<Cell[][]> {
  const conn = await MssqlConn.open(SERVER, CREDS, database)
  try {
    return await conn.rows(text)
  } finally {
    conn.close()
  }
}

export async function dropDatabase(name: string): Promise<void> {
  const lit = name.replace(/'/g, "''")
  await admin(
    'master',
    `IF DB_ID(N'${lit}') IS NOT NULL BEGIN ALTER DATABASE ${quoteName(name)} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${quoteName(name)} END`,
  )
}

export async function freshDatabase(name: string): Promise<void> {
  await dropDatabase(name)
  await admin('master', `CREATE DATABASE ${quoteName(name)}`)
}

/** The major version of the server under test: 14 (2017), 15 (2019), 16 (2022), 17 (2025). */
export async function serverMajor(): Promise<number> {
  const [r] = await adminRows('master', "SELECT CONVERT(nvarchar(20), SERVERPROPERTY('ProductMajorVersion'))")
  return Number(r?.[0])
}

/** An engine and a way to borrow sessions of it in a database; `close` ends its pools. */
export function harness(database: string) {
  const engine = createMssqlEngine()
  const loginKey = `${named('login')}-${Math.random().toString(36).slice(2)}`
  return {
    engine,
    loginKey,
    async using<T>(fn: (s: MssqlSession) => Promise<T>, scope: Scope = inDatabase(database)): Promise<T> {
      const s = (await engine.connector.open(request(scope, loginKey))) as MssqlSession
      try {
        return await fn(s)
      } finally {
        s.release()
      }
    },
    dedicated: async (scope: Scope = inDatabase(database)) =>
      (await engine.connector.openDedicated(request(scope, loginKey))) as MssqlSession,
    close: () => engine.connector.closeAll(),
  }
}
