/**
 * Runs the statements of a change (table.ts) as the unit they are written as: what stands between
 * BEGIN and COMMIT takes effect together or not at all, and the settings changed around it
 * (`foreign_keys`, `legacy_alter_table`) are put back whatever happens.
 *
 * Two things are checked before COMMIT that no statement of the script can check by itself:
 *
 * - `PRAGMA foreign_key_check` answers with rows, not with an error. A row that was not there
 *   before the change is a reference the change broke.
 * - A view, and a trigger of any table, names tables and columns that SQLite looks up only when it
 *   is used. Each is compiled (EXPLAIN, which runs nothing) before the change and after it: one
 *   that compiled before and does not any more was broken by the change.
 *
 * Either rolls the transaction back, and the error says what would have broken.
 */
import { quoteSqliteName } from '@bettermyadmin/sqlite-sql'
import { SqliteEngineError } from '../errors.ts'
import type { SqliteSession } from '../session.ts'

const q = quoteSqliteName

/** What of a schema does not compile: each view, and each table's triggers by the statement that fires them. */
async function broken(s: SqliteSession, schema: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const sch = q(schema)
  const attempt = async (key: string, sql: string) => {
    try {
      await s.conn.query(sql)
    } catch (e) {
      out.set(key, e instanceof Error ? e.message : String(e))
    }
  }
  const rows = await s.rows(
    `SELECT DISTINCT 'view', name FROM ${sch}.sqlite_schema WHERE type = 'view'
     UNION ALL SELECT DISTINCT 'trigger', tbl_name FROM ${sch}.sqlite_schema WHERE type = 'trigger'`,
    [],
    'ddl',
  )
  for (const row of rows) {
    const name = String(row[1])
    const at = `${sch}.${q(name)}`
    if (row[0] === 'view') {
      await attempt(`view "${name}"`, `EXPLAIN SELECT * FROM ${at}`)
      continue
    }
    const columns = await s.rows(
      'SELECT name FROM pragma_table_xinfo(?1, ?2) WHERE hidden = 0',
      [name, schema],
      'ddl',
    )
    const first = columns.map((c) => q(String(c[0])))
    await attempt(`a trigger on "${name}" (INSERT)`, `EXPLAIN INSERT INTO ${at} DEFAULT VALUES`)
    await attempt(`a trigger on "${name}" (DELETE)`, `EXPLAIN DELETE FROM ${at}`)
    if (first.length > 0)
      await attempt(
        `a trigger on "${name}" (UPDATE)`,
        `EXPLAIN UPDATE ${at} SET ${first.map((c) => `${c} = ${c}`).join(', ')}`,
      )
  }
  return out
}

const violations = async (s: SqliteSession, pragma: string): Promise<Map<string, string>> =>
  new Map(
    (await s.rows(pragma, [], 'ddl')).map((r) => [
      `${String(r[0])}\u0000${String(r[1])}\u0000${String(r[2])}`,
      `a record of "${String(r[0])}" refers to "${String(r[2])}"`,
    ]),
  )

const isCheck = (sql: string) => /^PRAGMA .*foreign_key_check$/.test(sql)

/** Runs the statements; `schema` is the schema they change. */
export async function runScript(
  s: SqliteSession,
  statements: readonly string[],
  schema: string,
): Promise<void> {
  const begin = statements.indexOf('BEGIN')
  const commit = statements.lastIndexOf('COMMIT')
  if (begin === -1 || commit === -1) {
    for (const sql of statements) await s.query(sql, [], 'ddl')
    return
  }
  if (s.conn.inTransaction)
    throw new SqliteEngineError(
      'other',
      'This change is a transaction of its own and cannot run inside the one that is open: commit or roll back first',
    )
  const check = statements.find(isCheck)
  const before = await broken(s, schema)
  const violated = check === undefined ? null : await violations(s, check)
  try {
    for (const sql of statements.slice(0, begin)) await s.query(sql, [], 'ddl')
    try {
      for (const sql of statements.slice(begin, commit)) {
        if (!isCheck(sql)) {
          await s.query(sql, [], 'ddl')
          continue
        }
        const now = [...(await violations(s, sql))].filter(([key]) => violated?.has(key) !== true)
        if (now.length > 0)
          throw new SqliteEngineError(
            'constraint',
            `The change would break a foreign key: ${now[0]?.[1]}${now.length > 1 ? `, and ${now.length - 1} more` : ''}. Nothing was changed.`,
          )
      }
      const now = [...(await broken(s, schema))].filter(([key]) => !before.has(key))
      if (now.length > 0)
        throw new SqliteEngineError(
          'other',
          `The change would break ${now.map(([key, message]) => `${key}: ${message}`).join('; ')}. Nothing was changed.`,
        )
      await s.query('COMMIT', [], 'ddl')
    } catch (e) {
      if (s.conn.inTransaction) await s.conn.query('ROLLBACK').catch(() => {})
      throw e
    }
  } finally {
    if (!s.conn.closed) {
      if (statements.includes('PRAGMA legacy_alter_table = ON'))
        await s.conn.query('PRAGMA legacy_alter_table = OFF').catch(() => {})
      for (const sql of statements.slice(commit + 1)) await s.conn.query(sql).catch(() => {})
    }
  }
}
