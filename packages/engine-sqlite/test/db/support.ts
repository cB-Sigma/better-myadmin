import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Cell, ResultItem } from '@bettermyadmin/engine-api'
import type { OpenRequest, Person, Scope, ServerConfig, Session } from '@bettermyadmin/engine-api/server'
import { SQLITE_SQL } from '../../src/server/index.ts'

/**
 * A directory of this test file under the system's temporary directory: the databases of a test
 * server live in it, and `cleanup` removes it.
 */
export function workspace(what: string): { root: string; path(...parts: string[]): string; cleanup(): void } {
  const root = mkdtempSync(join(tmpdir(), `bma-sqlite-${what}-`))
  return {
    root,
    path: (...parts) => join(root, ...parts),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

/** A server over one directory of database files, which everyone may change. */
export const serverOf = (directory: string, more: Record<string, unknown> = {}): ServerConfig => ({
  index: 1,
  engine: 'sqlite',
  sqlite_directories: [{ path: directory, read_only: false, allow: { write: '*' } }],
  ...more,
})

/** The person the tests' requests are for, unless a test names another. */
export const TESTER: Person = { user: 'tester', groups: [] }

export const request = (
  server: ServerConfig,
  scope: Scope,
  loginKey = `tests-${process.pid}`,
  log?: OpenRequest['log'],
  person: Person | null = TESTER,
): OpenRequest => ({
  loginKey,
  server,
  // an engine without accounts reads none
  creds: { user: person?.user ?? '', password: '' },
  ...(person === null ? {} : { person }),
  scope,
  log: log ?? { record: () => {} },
})

export const inDatabase = (database: string, schema?: string): Scope => ({
  level: 'namespace',
  path: [
    { kind: 'database', name: database },
    ...(schema === undefined ? [] : [{ kind: 'schema', name: schema }]),
  ],
})

/** Makes or changes a database file from the test process itself, as another program would. */
export function script(file: string, ...statements: string[]): void {
  mkdirSync(join(file, '..'), { recursive: true })
  const db = new DatabaseSync(file)
  try {
    for (const sql of statements) db.exec(sql)
  } finally {
    db.close()
  }
}

export async function collect(items: AsyncIterable<ResultItem>): Promise<ResultItem[]> {
  const out: ResultItem[] = []
  for await (const item of items) out.push(item)
  return out
}

/** Runs text in a session; the rows of its last result, and the error it ended with if it did. */
export async function run(
  s: Session,
  text: string,
  params?: Cell[],
): Promise<{ rows: Cell[][]; error: (ResultItem & { kind: 'error' })['error'] | null; items: ResultItem[] }> {
  const items = await collect(
    s.execute({ language: SQLITE_SQL, text, ...(params !== undefined ? { params } : {}) }),
  )
  let rows: Cell[][] = []
  for (const i of items) {
    if (i.kind === 'columns') rows = []
    if (i.kind === 'rows') rows.push(...i.rows)
  }
  const last = items[items.length - 1]
  return { rows, error: last?.kind === 'error' ? last.error : null, items }
}
