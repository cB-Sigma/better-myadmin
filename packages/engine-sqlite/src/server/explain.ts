/**
 * Query plans (`engine.feature('explain')`): `EXPLAIN QUERY PLAN`, which is all SQLite says of a
 * plan through SQL. Each row is one step, in SQLite's own words ('SCAN orders', 'SEARCH t USING
 * INDEX i (a=?)'), under the step it belongs to. There are no costs, no row estimates and no
 * timings in it, so the tree carries none; and there is no plan of a statement that ran (the
 * counters SQLite keeps for that are not reachable from SQL), so `analyze` is refused and the
 * connection does not have `query.explain.analyze`.
 *
 * Nothing of the statement runs: SQLite compiles it and answers with the plan. That holds for the
 * statements that have a plan (SELECT, VALUES, INSERT, REPLACE, UPDATE, DELETE, with or without a
 * WITH clause), and only those are taken: a PRAGMA is acted on while it is compiled, explained or
 * not, and the others have no plan at all. So a plan can be taken on a database file the person
 * may only read, of a statement that would change it.
 */
import type { NativeQuery } from '@bettermyadmin/engine-api'
import type { ExplainPort, ExplainRequest, PlanNode, Session } from '@bettermyadmin/engine-api/server'
import { classifyStatement, splitStatements } from '@bettermyadmin/sqlite-sql'
import { SQLITE_SQL } from '../descriptor/index.ts'
import { SqliteEngineError } from './errors.ts'
import type { SqlValue } from './protocol.ts'
import { sq } from './session.ts'
import { bindOf } from './values.ts'

/** The first words of the statements SQLite plans. */
const PLANNED = new Set(['SELECT', 'VALUES', 'INSERT', 'REPLACE', 'UPDATE', 'DELETE'])

/** The one statement of the text, when it is one SQLite has a plan of. */
function planned(text: string): string {
  const statements = splitStatements(text)
  if (statements.length === 0) throw new SqliteEngineError('invalid-value', 'No SQL query given')
  if (statements.length > 1) throw new SqliteEngineError('invalid-value', 'A plan is taken of one statement')
  const statement = (statements[0] as { text: string }).text
  const facts = classifyStatement(statement)
  // text that starts no statement of SQLite's: its parser says what is wrong with it, and where
  if (facts.kind === 'unknown') return statement
  if (facts.explain || !PLANNED.has(facts.verb))
    throw new SqliteEngineError(
      'invalid-value',
      'SQLite has a plan of a SELECT, VALUES, INSERT, REPLACE, UPDATE or DELETE statement only',
    )
  return statement
}

const sent = (statement: string): string => `EXPLAIN QUERY PLAN ${statement}`

const step = (type: string, id: number | null): PlanNode => ({
  type,
  relation: null,
  alias: null,
  index: null,
  cost: null,
  rows: null,
  actual: null,
  exclusiveMs: null,
  conditions: {},
  details: id === null ? {} : { id },
  children: [],
})

/** The rows of EXPLAIN QUERY PLAN (id, parent, an unused number, the step) as the tree they describe. */
export function sqlitePlanTree(rows: readonly (readonly SqlValue[])[]): PlanNode {
  // what the sqlite3 shell prints above the steps
  const root = step('QUERY PLAN', null)
  const byId = new Map<number, PlanNode>()
  for (const row of rows) {
    const id = Number(row[0])
    const node = step(String(row[3] ?? ''), id)
    byId.set(id, node)
    // a step comes after the one it belongs to; 0 is the statement itself
    ;(byId.get(Number(row[1])) ?? root).children.push(node)
  }
  return root
}

/** The tree as the sqlite3 shell draws it. */
export function sqlitePlanText(root: PlanNode): string {
  const lines = [root.type]
  const walk = (node: PlanNode, indent: string) => {
    node.children.forEach((child, i) => {
      const last = i === node.children.length - 1
      lines.push(`${indent}${last ? '`--' : '|--'}${child.type}`)
      walk(child, `${indent}${last ? '   ' : '|  '}`)
    })
  }
  walk(root, '')
  return lines.join('\n')
}

export interface SqliteExplainPort extends ExplainPort {
  statement(s: Session, q: NativeQuery, opts: ExplainRequest): NativeQuery
}

export function createSqliteExplainPort(): SqliteExplainPort {
  const check = (q: NativeQuery, opts: ExplainRequest): string => {
    if (q.language !== SQLITE_SQL)
      throw new SqliteEngineError('other', `The SQLite engine does not plan "${q.language}" queries`)
    if (opts.analyze)
      throw new SqliteEngineError(
        'other',
        'SQLite has no plan of a statement that ran: it plans a statement without running it',
      )
    if (opts.options !== undefined && Object.keys(opts.options).length > 0)
      throw new SqliteEngineError('invalid-value', 'A SQLite plan takes no options')
    return planned(q.text)
  }
  return {
    options: () => [],
    statement: (_s, q, opts) => ({ language: SQLITE_SQL, text: sent(check(q, opts)) }),
    async explain(session, q, opts) {
      const text = sent(check(q, opts))
      const s = sq(session)
      // a placeholder without a value is planned as it is: the plan does not depend on the value
      const rows = await s.rows(
        text,
        (q.params ?? []).map((c) => bindOf(c)),
        'explain',
      )
      const root = sqlitePlanTree(rows)
      return {
        format: 'tree',
        plan: {
          root,
          planningMs: null,
          executionMs: null,
          statement: text,
          details: {},
          raw: sqlitePlanText(root),
        },
      }
    },
  }
}
