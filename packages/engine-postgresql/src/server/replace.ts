/**
 * Find and replace in one text column of a relation (capability `edit.findReplace`).
 *
 * pma: src/Controllers/Table/FindReplaceController.php — MySQL's REPLACE and REGEXP become
 * PostgreSQL's replace() and regexp_replace(); the match is strpos() (no LIKE wildcards to escape)
 * or the `~` operator, case-sensitive as phpMyAdmin's `_bin` collation is.
 */
import type { NativeQuery } from '@bettermyadmin/engine-api'
import type {
  Session,
  TextReplace,
  TextReplaceResult,
  TextReplacement,
} from '@bettermyadmin/engine-api/server'
import { quoteIdentAlways } from '@bettermyadmin/pg-sql'
import { PG_SQL } from '../descriptor/index.ts'
import { planRelation } from './data.ts'
import { PgEngineError } from './errors.ts'
import { type PgSession, pg } from './session.ts'

interface Plan {
  qualified: string
  column: string
  value: string
  match: string
  replaced: string
}

async function planOf(s: PgSession, req: TextReplace): Promise<Plan> {
  if (req.find === '') throw new PgEngineError('other', 'Nothing to find')
  const rel = await planRelation(s, req.container)
  const c = req.field.length === 1 ? rel.byName.get(req.field[0] as string) : undefined
  if (c === undefined) throw new PgEngineError('not-found', `No column ${req.field.join('.')}`)
  if (!c.textual) throw new PgEngineError('other', `Column ${c.name} does not hold text`)
  if (c.generated !== '' || c.meta.readOnly !== undefined) {
    throw new PgEngineError('other', `Column ${c.name} is not written to`)
  }
  const column = quoteIdentAlways(c.name)
  // The text as it is written, under the database's (deterministic) collation: a nondeterministic
  // collation of the column (case-insensitive ICU) takes no regular expression or substring search,
  // and would make 'AB1' and 'Ab1' one value of the preview (phpMyAdmin 07ee973535, #20599).
  const value = `${column}::pg_catalog.text COLLATE pg_catalog."default"`
  return {
    qualified: rel.qualified,
    column,
    value,
    match: req.regex ? `${value} OPERATOR(pg_catalog.~) $1` : `pg_catalog.strpos(${value}, $1) > 0`,
    replaced: req.regex
      ? `pg_catalog.regexp_replace(${value}, $1, $2, 'g')`
      : `pg_catalog.replace(${value}, $1, $2)`,
  }
}

export async function replacePreview(session: Session, req: TextReplace): Promise<TextReplacement[]> {
  const s = pg(session)
  const p = await planOf(s, req)
  const rows = await s.rows(
    `SELECT ${p.value}, ${p.replaced}, pg_catalog.count(*)::pg_catalog.text
       FROM ${p.qualified} WHERE ${p.match} GROUP BY 1, 2 ORDER BY 1`,
    [req.find, req.replaceWith],
    'find and replace preview',
  )
  return rows.map((r) => ({ original: r[0] ?? '', replaced: r[1] ?? '', count: Number(r[2]) }))
}

export async function replaceText(session: Session, req: TextReplace): Promise<TextReplaceResult> {
  const s = pg(session)
  const p = await planOf(s, req)
  const q: NativeQuery = {
    language: PG_SQL,
    text: `UPDATE ${p.qualified} SET ${p.column} = ${p.replaced} WHERE ${p.match}`,
    params: [req.find, req.replaceWith],
  }
  const res = await s.q(q.text, q.params as string[], 'find and replace')
  return { affected: res.rowCount ?? 0, executed: [q] }
}
