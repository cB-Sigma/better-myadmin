import type { ColumnMeta, ObjectRef } from '@bettermyadmin/engine-api'
import type {
  Session,
  SqlLanguagePort,
  StatementChange,
  StatementInfo,
} from '@bettermyadmin/engine-api/server'
import {
  type LexOptions,
  type StatementKind,
  changedRelations,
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
import { type PgSession, RELKIND_KIND, pg } from './session.ts'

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

/** The kind of relation a CREATE statement makes, as the catalog names kinds. */
const CREATED_KIND: Record<string, string> = {
  'CREATE TABLE': 'table',
  'CREATE VIEW': 'view',
  'CREATE MATERIALIZED VIEW': 'matview',
  'CREATE FOREIGN TABLE': 'foreign-table',
}

/**
 * A name of a statement as the relation the session would find under it now: the search path
 * decides for an unqualified name, as it will when the statement runs. An index answers with the
 * table it is on. null when there is nothing of that name.
 */
async function resolveRelation(
  session: PgSession,
  parts: readonly string[],
  viaIndex: boolean,
): Promise<{ schema: string; name: string; kind: string } | null> {
  const row = await session.row(
    `SELECT n.nspname, c.relname, c.relkind, tn.nspname, t.relname, t.relkind
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid
       LEFT JOIN pg_catalog.pg_class t ON t.oid = i.indrelid
       LEFT JOIN pg_catalog.pg_namespace tn ON tn.oid = t.relnamespace
      WHERE c.oid = pg_catalog.to_regclass($1)`,
    [quoteQualifiedAlways(...parts)],
    'changes.relation',
  )
  if (row === null) return null
  const [schema, name, relkind, onSchema, onName, onKind] = row as (string | null)[]
  if (viaIndex) {
    if (onSchema === null || onName === null || onSchema === undefined || onName === undefined) return null
    return { schema: onSchema, name: onName, kind: RELKIND_KIND[onKind ?? ''] ?? 'table' }
  }
  const kind = RELKIND_KIND[relkind ?? '']
  if (kind === undefined || kind === 'index' || kind === 'sequence' || kind === 'type') return null
  return { schema: schema as string, name: name as string, kind }
}

/** Where the session would make a relation of this name: the schema it names, or the first of the search path. */
async function creationSchema(session: PgSession, parts: readonly string[]): Promise<string | null> {
  if (parts.length > 1) return parts[parts.length - 2] as string
  const row = await session.row('SELECT pg_catalog.current_schema()', [], 'changes.schema')
  return (row?.[0] as string | null | undefined) ?? null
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

    async changes(statement, s): Promise<StatementChange[]> {
      const session = pg(s)
      const found = changedRelations(statement, lexing(s))
      // nothing can be looked up in a transaction that has failed, and nothing will run in it
      if (found.length === 0 || s.transaction === 'failed') return []
      const out: StatementChange[] = []
      try {
        for (const change of found) {
          // a name with a database is this session's database or nothing it can change
          if (change.name.length === 3 && change.name[0] !== session.database) continue
          let at: { schema: string; name: string; kind: string } | null
          if (change.creates) {
            const schema = await creationSchema(session, change.name)
            at =
              schema === null
                ? null
                : {
                    schema,
                    name: change.name[change.name.length - 1] as string,
                    kind: CREATED_KIND[change.operation] ?? 'table',
                  }
          } else at = await resolveRelation(session, change.name, change.viaIndex)
          if (at === null) continue
          out.push({
            container: {
              server: s.server.index,
              path: [
                { kind: 'database', name: session.database },
                { kind: 'schema', name: at.schema },
                { kind: at.kind, name: at.name },
              ],
            },
            effect: change.effect,
            operation: change.operation,
          })
        }
      } catch {
        // a name that cannot be looked up (no right to, a connection in trouble) is not attributed
        return []
      }
      return out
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
