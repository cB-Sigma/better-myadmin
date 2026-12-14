import type { ObjectRef } from '@bettermyadmin/engine-api'
import type { Session, SqlLanguagePort, StatementInfo } from '@bettermyadmin/engine-api/server'
import {
  classifyStatement,
  lexSqlite,
  quoteBlob,
  quoteSqliteName,
  quoteSqliteQualifiedName,
  quoteSqliteString,
  splitStatements,
  sqliteCountQuery,
  withSqliteOrder,
  withSqliteRowLimit,
} from '@bettermyadmin/sqlite-sql'
import { SQLITE_SQL } from '../descriptor/index.ts'
import { sqliteTablePlan } from './catalog.ts'
import { sqliteChanges } from './changes.ts'
import { SqliteParams, compileSqliteFilter } from './filter.ts'
import type { SqlValue } from './protocol.ts'
import { sq } from './session.ts'

/** A bound value as a constant of the same storage class. */
function constant(v: SqlValue): string {
  if (v === null) return 'NULL'
  if (typeof v === 'bigint') return String(v)
  if (typeof v === 'number') {
    // no constant is infinite: one too large to be finite is
    if (!Number.isFinite(v)) return v > 0 ? '9e999' : '-9e999'
    const s = String(v)
    return /^-?\d+$/.test(s) ? `${s}.0` : s
  }
  return typeof v === 'string' ? quoteSqliteString(v) : quoteBlob(v)
}

/** The compiled condition with every `?N` written as a constant. */
function inline(text: string, values: readonly SqlValue[]): string {
  let out = ''
  for (const t of lexSqlite(text)) {
    const m = t.kind === 'variable' ? /^\?(\d+)$/.exec(t.text) : null
    out += m === null ? t.text : constant(values[Number(m[1]) - 1] ?? null)
  }
  return out
}

/**
 * The `sqlLanguage` port over packages/sqlite-sql. The unit of execution is the statement; a
 * trigger with its body is one. `format` and `lint` are absent: there is no SQLite formatter or
 * linter in this build.
 */
export function createSqliteLanguagePort(): SqlLanguagePort {
  return {
    language: SQLITE_SQL,
    quoteIdentifier: (name) => quoteSqliteName(name),
    quoteLiteral: (value) => quoteSqliteString(value),

    // the database is the file the connection has open and is no part of a name
    qualify: (ref: ObjectRef) =>
      quoteSqliteQualifiedName(
        ...ref.path.filter((segment) => segment.kind !== 'database').map((segment) => segment.name),
      ),

    split: (text) => splitStatements(text).map((st) => ({ text: st.text, start: st.start, end: st.end })),

    classify(statement, _s: Session): StatementInfo {
      const info = classifyStatement(statement)
      return {
        type: info.keyword,
        // null (a PRAGMA that sets a value): rows are shown when they come
        returnsRows: info.returnsRows === true,
        pageable: withSqliteRowLimit(statement, 1, 0) !== null,
        effect: info.effect,
        standalone: info.noTransaction,
        single: true,
        switchesTo: null,
        // an attached database is a schema of the tree
        reloads: info.effect === 'structure' || info.kind === 'attach' || info.kind === 'detach',
        target: null,
        native: { ...info },
      }
    },

    rewrite(statement, opts) {
      const order = opts.orderBy ?? []
      // an offset goes with a limit
      if (opts.limit === undefined && opts.offset !== undefined && opts.offset !== 0) return null
      if (order.length === 0 && opts.limit === undefined) return statement
      const sorted = withSqliteOrder(statement, order)
      if (sorted === null || opts.limit === undefined) return sorted
      return withSqliteRowLimit(sorted, opts.limit, opts.offset ?? 0)
    },

    countQuery: (statement) => sqliteCountQuery(statement),

    /**
     * Null: a result's columns say which table they come from, but a record is addressed by its
     * rowid, which a result holds only when the query asked for it. Editing a console result is
     * left to a later pass.
     */
    async editableSource(): Promise<ObjectRef | null> {
      return null
    },

    changes: (statement, s) => sqliteChanges(statement, sq(s)),

    async compileFilter(filter, container, s): Promise<string> {
      const p = await sqliteTablePlan(s, container.ref)
      const params = new SqliteParams()
      return inline(compileSqliteFilter(filter, p.byName, params, true), params.values)
    },
  }
}
