/**
 * A query with a row limit, another order, or as a count. The clauses are added to the query
 * itself where SQLite's grammar takes them, so the columns keep their names and their origin; a
 * query that already limits its rows is left alone.
 */
import { type StatementFacts, classifyStatement, statementTokens } from './classify.ts'
import { lexSqlite } from './lexer.ts'
import { quoteSqliteName } from './quote.ts'
import { splitStatements } from './split.ts'

/** The text of a statement that is one query and nothing else; null for anything else. */
function query(text: string): { body: string; facts: StatementFacts } | null {
  // an open string or comment would swallow whatever is written behind the query
  const open = (t: { kind: string; text: string; unterminated?: boolean }) =>
    t.unterminated === true || (t.kind === 'blockComment' && !(t.text.length >= 4 && t.text.endsWith('*/')))
  if (lexSqlite(text).some(open)) return null
  const statements = splitStatements(text)
  const only = statements[0]
  if (only === undefined || statements.length !== 1) return null
  const facts = classifyStatement(only.text)
  if (facts.kind !== 'select') return null
  return { body: only.text, facts }
}

/** A clause on a line of its own after the query: a line comment that ends the query ends before it. */
const append = (body: string, clause: string) => `${body}\n${clause}`

/**
 * The query returning at most `limit` rows after skipping `offset`. null when the text is not one
 * query or already has a LIMIT. A query that is a VALUES list takes no LIMIT of its own and is
 * read through a sub-query.
 */
export function withSqliteRowLimit(text: string, limit: number, offset = 0): string | null {
  if (!Number.isInteger(limit) || limit < 0 || !Number.isInteger(offset) || offset < 0) return null
  const q = query(text)
  if (q === null || q.facts.hasLimit) return null
  const clause = `LIMIT ${limit} OFFSET ${offset}`
  if (q.facts.verb === 'VALUES') return `SELECT * FROM (\n${q.body}\n)\n${clause}`
  return append(q.body, clause)
}

/**
 * The query in another order: its ORDER BY replaced, or added. null as `withSqliteRowLimit`, and for a
 * VALUES list. A column is named as the result names it.
 */
export function withSqliteOrder(
  text: string,
  order: readonly { column: string; dir: 'asc' | 'desc' }[],
): string | null {
  const q = query(text)
  if (q === null || q.facts.hasLimit || q.facts.verb === 'VALUES') return null
  if (order.length === 0) return q.body
  const clause = `ORDER BY ${order.map((o) => `${quoteSqliteName(o.column)} ${o.dir === 'desc' ? 'DESC' : 'ASC'}`).join(', ')}`
  let cut = q.body.length
  if (q.facts.hasOrderBy) {
    // the last ORDER BY at the top level is the statement's own
    const sig = statementTokens(q.body)
    for (let i = sig.length - 2; i >= 0; i--) {
      const s = sig[i]
      if (s !== undefined && s.depth === 0 && s.word === 'order' && sig[i + 1]?.word === 'by') {
        cut = s.token.start
        break
      }
    }
  }
  return append(q.body.slice(0, cut).trimEnd(), clause)
}

/** A query that answers one row with the number of rows `text` returns; null when it is not one query. */
export function sqliteCountQuery(text: string): string | null {
  const q = query(text)
  return q === null ? null : `SELECT count(*) FROM (\n${q.body}\n)`
}
