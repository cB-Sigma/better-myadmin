/**
 * Find and replace in one text column of a table (capability `edit.findReplace`).
 *
 * pma: src/Controllers/Table/FindReplaceController.php — MySQL's REPLACE and REGEXP become
 * SQLite's replace() and two functions the connection process registers (worker.ts), since SQLite
 * has no regular expressions of its own: `bma_regexp(pattern, text)` and
 * `bma_regexp_replace(text, pattern, replacement)`. The expressions are JavaScript's, matched
 * everywhere in the value and case-sensitive; `$1` in the replacement is the first group. The
 * literal match is instr(): no wildcard to escape. Only values stored as text are matched: a
 * column of SQLite holds any storage class, and a number is not text to replace in.
 */
import type { NativeQuery } from '@bettermyadmin/engine-api'
import type {
  Session,
  TextReplace,
  TextReplaceResult,
  TextReplacement,
} from '@bettermyadmin/engine-api/server'
import { quoteSqliteName } from '@bettermyadmin/sqlite-sql'
import { SQLITE_SQL } from '../descriptor/index.ts'
import { sqliteTablePlan } from './catalog.ts'
import { writable } from './ddl/place.ts'
import { SqliteEngineError } from './errors.ts'
import { sq } from './session.ts'

interface ReplacePlan {
  qualified: string
  column: string
  match: string
  replaced: string
}

async function planOf(session: Session, req: TextReplace): Promise<ReplacePlan> {
  if (req.find === '') throw new SqliteEngineError('other', 'Nothing to find')
  const p = await sqliteTablePlan(session, req.container)
  const c = req.field.length === 1 ? p.byName.get(req.field[0] as string) : undefined
  if (c === undefined) throw new SqliteEngineError('not-found', `No column ${req.field.join('.')}`)
  if (p.kind !== 'table' || p.virtual || c.generated !== null)
    throw new SqliteEngineError('other', `Column ${c.name} is not written to`)
  const column = quoteSqliteName(c.name)
  const text = `typeof(${column}) = 'text'`
  return {
    qualified: p.qualified,
    column,
    match: req.regex ? `${text} AND bma_regexp(?1, ${column})` : `${text} AND instr(${column}, ?1) > 0`,
    replaced: req.regex ? `bma_regexp_replace(${column}, ?1, ?2)` : `replace(${column}, ?1, ?2)`,
  }
}

// The preview groups by the bytes of the value too: under COLLATE NOCASE 'AB1' and 'Ab1' would be
// one group, and the update replaces each on its own (phpMyAdmin 07ee973535, #20599).
export async function sqliteReplacePreview(session: Session, req: TextReplace): Promise<TextReplacement[]> {
  const p = await planOf(session, req)
  const rows = await sq(session).rows(
    `SELECT ${p.column}, ${p.replaced}, count(*) FROM ${p.qualified} WHERE ${p.match} GROUP BY 1, 2, ${p.column} COLLATE BINARY ORDER BY 1, ${p.column} COLLATE BINARY`,
    [req.find, req.replaceWith],
    'find and replace preview',
  )
  return rows.map((r) => ({
    original: String(r[0] ?? ''),
    replaced: String(r[1] ?? ''),
    count: Number(r[2]),
  }))
}

export async function sqliteReplaceText(session: Session, req: TextReplace): Promise<TextReplaceResult> {
  const s = writable(session)
  const p = await planOf(session, req)
  const query: NativeQuery = {
    language: SQLITE_SQL,
    text: `UPDATE ${p.qualified} SET ${p.column} = ${p.replaced} WHERE ${p.match}`,
    params: [req.find, req.replaceWith],
  }
  const res = await s.query(query.text, [req.find, req.replaceWith], 'find and replace')
  return { affected: res.changes ?? 0, executed: [query] }
}
