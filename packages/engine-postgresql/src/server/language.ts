import type { ColumnMeta, ObjectRef } from '@bettermyadmin/engine-api'
import type { Session, SqlLanguagePort, StatementInfo } from '@bettermyadmin/engine-api/server'
import {
  type LexOptions,
  type StatementKind,
  classify,
  lex,
  quoteIdentAlways,
  quoteLiteral,
  quoteNullable,
  quoteQualifiedAlways,
  redactSecrets,
  split,
  withLimit,
} from '@bettermyadmin/pg-sql'
import { planRelation } from './data.ts'
import { PgParams, compileFilter } from './filter.ts'
import { pg } from './session.ts'

/**
 * How the session's server reads the text. The psql layer (backslash commands, :variables, COPY
 * data) is not part of what a session executes.
 */
const lexing = (s: Session): LexOptions => ({
  standardConformingStrings: pg(s).standardConformingStrings,
  psql: false,
})

const EFFECT: Record<StatementKind, StatementInfo['effect']> = {
  select: 'read',
  values: 'read',
  table: 'read',
  insert: 'data',
  update: 'data',
  delete: 'data',
  merge: 'data',
  explain: 'other',
  show: 'read',
  set: 'session',
  copy: 'data',
  do: 'other',
  call: 'other',
  transaction: 'session',
  ddl: 'structure',
  utility: 'other',
  unknown: 'other',
}

/** The one statement of the text, without its terminator; null when there is none or more than one. */
function single(text: string, options: LexOptions): string | null {
  const parts = split(text, options)
  const only = parts[0]
  return parts.length === 1 && only !== undefined ? text.slice(only.start, only.end) : null
}

/** The compiled condition with every `$n` written as a constant. */
function inline(text: string, values: readonly (string | null)[], options: LexOptions): string {
  let out = ''
  for (const t of lex(text, options)) {
    out +=
      t.kind === 'parameter' ? quoteNullable(values[Number(t.text.slice(1)) - 1] ?? null, options) : t.text
  }
  return out
}

/**
 * The `sqlLanguage` port over packages/pg-sql. `format` and `lint` are absent: there is no
 * PostgreSQL formatter or linter in this build, and the capabilities `query.format` and
 * `query.lint` are off.
 */
export function createSqlLanguagePort(): SqlLanguagePort {
  return {
    quoteIdentifier: (name) => quoteIdentAlways(name),
    quoteLiteral: (value, s) =>
      quoteLiteral(value, { standardConformingStrings: pg(s).standardConformingStrings }),

    // a name cannot reach into another database: the database is left out, unless it is the object
    qualify(ref: ObjectRef): string {
      const inside = ref.path.filter((segment) => segment.kind !== 'database')
      const names = (inside.length > 0 ? inside : ref.path).map((segment) => segment.name)
      return quoteQualifiedAlways(...names)
    },

    // the delimiter is always the semicolon: the option is for engines whose scripts change it
    split: (text, s) =>
      split(text, lexing(s)).map((st) => {
        // A comment between the statement's last word and its terminator belongs to it: sent with
        // the statement, it is what the server shows as the running query (a marker a client adds
        // to find its statement in the activity list).
        let end = st.end
        if (st.terminator !== 'psql') {
          const stop = st.terminator === ';' ? st.terminatorEnd - 1 : st.terminatorEnd
          const tail = text.slice(st.end, stop).trimEnd()
          if (tail.trim() !== '') end = st.end + tail.length
        }
        return { text: text.slice(st.start, end), start: st.start, end }
      }),

    classify(statement, s): StatementInfo {
      const options = lexing(s)
      const info = classify(statement, options)
      const one = single(statement, options)
      return {
        type: info.with ? 'WITH' : (info.keyword.split(' ')[0] ?? ''),
        // null (EXECUTE, CALL): it depends on what is executed; rows are shown when they come
        returnsRows: info.returnsRows === true,
        pageable: one !== null && withLimit(one, 1, 0, options) !== null,
        effect: info.readOnly
          ? 'read'
          : info.hasInto
            ? 'structure'
            : info.modifyingCte
              ? 'data'
              : EFFECT[info.kind],
        standalone: info.noTransactionBlock,
        // a session stays in its database; `\connect` is psql's
        switchesTo: null,
        reloads: info.kind === 'ddl' || info.hasInto,
        // the statement is classified from its words, without resolving names
        target: null,
        native: { ...info },
      }
    },

    rewrite(statement, opts, s) {
      const options = lexing(s)
      const order = opts.orderBy ?? []
      // an offset goes with a limit
      if (opts.limit === undefined && opts.offset !== undefined && opts.offset !== 0) return null
      if (order.length === 0 && opts.limit === undefined) return statement
      let text = single(statement, options)
      // what can be limited can be wrapped: a query that changes nothing, closed and alone
      if (text === null || withLimit(text, 1, 0, options) === null) return null
      if (order.length > 0) {
        const items = order.map((o) => `${quoteIdentAlways(o.column)} ${o.dir === 'desc' ? 'DESC' : 'ASC'}`)
        text = `SELECT * FROM (\n${text}\n) AS bma_sort\nORDER BY ${items.join(', ')}`
      }
      // a comment after the statement's last word stays its last: the server shows it with the query
      const only = split(statement, options)[0]
      const after = only === undefined ? '' : statement.slice(only.end).replace(/;\s*$/, '').trim()
      const tail = /^(?:\/\*|--)/.test(after) ? after : ''
      const keep = (rewritten: string | null) =>
        rewritten === null || tail === '' ? rewritten : `${rewritten}\n${tail}`
      if (opts.limit === undefined) return keep(text)
      return keep(withLimit(text, opts.limit, opts.offset ?? 0, options))
    },

    redact(statement, s) {
      return redactSecrets(statement, lexing(s))
    },

    countQuery(statement, s) {
      const options = lexing(s)
      const text = single(statement, options)
      if (text === null || withLimit(text, 1, 0, options) === null) return null
      return `SELECT pg_catalog.count(*) FROM (\n${text}\n) AS bma_count`
    },

    async editableSource(_statement, columns: readonly ColumnMeta[], s): Promise<ObjectRef | null> {
      let source: ObjectRef | null = null
      let key = ''
      const present = new Set<string>()
      for (const column of columns) {
        if (column.source === null) return null
        const k = JSON.stringify([column.source.container.server, column.source.container.path])
        if (source === null) {
          source = column.source.container
          key = k
        } else if (k !== key) return null
        present.add(column.source.field)
      }
      if (source === null) return null
      // a row of the result is a row of the relation only when it can be addressed: the key the
      // record pages address it by (the primary key, or a unique index without nulls) is all there
      const plan = await planRelation(pg(s), source)
      const addressable =
        plan.identity.kind === 'key' &&
        plan.identity.columns.length > 0 &&
        plan.identity.columns.every((name) => present.has(name))
      return addressable ? source : null
    },

    async compileFilter(filter, container, s): Promise<string> {
      const session = pg(s)
      const plan = await planRelation(session, container.ref)
      const params = new PgParams()
      const scs = session.standardConformingStrings
      const text = compileFilter(filter, plan.byName, params, {
        allowRaw: true,
        standardConformingStrings: scs,
        bare: true,
      })
      return inline(text ?? 'TRUE', params.values, { standardConformingStrings: scs, psql: false })
    },
  }
}
