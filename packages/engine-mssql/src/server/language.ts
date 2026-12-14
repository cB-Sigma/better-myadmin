import type { ObjectRef } from '@bettermyadmin/engine-api'
import type {
  Session,
  SqlLanguagePort,
  StatementChange,
  StatementInfo,
} from '@bettermyadmin/engine-api/server'
import {
  changedObjects,
  classifyBatch,
  countQuery,
  lexTsql,
  quoteBinary,
  quoteConstant,
  quoteConstantOrNull,
  quoteName,
  quoteQualifiedName,
  redactBatchSecrets,
  splitBatches,
  withOrder,
  withRowLimit,
} from '@bettermyadmin/mssql-sql'
import { MSSQL_TSQL } from '../descriptor/index.ts'
import { tablePlan } from './catalog.ts'
import type { Param } from './conn.ts'
import { MssqlParams, compileMssqlFilter } from './filter.ts'
import { ms } from './session.ts'

/** The compiled condition with every `@pN` written as a constant. */
function inline(text: string, values: readonly Param[]): string {
  let out = ''
  for (const t of lexTsql(text)) {
    const m = t.kind === 'word' ? /^@p(\d+)$/.exec(t.text) : null
    if (m === null) {
      out += t.text
      continue
    }
    const v = values[Number(m[1])] ?? null
    out += v instanceof Uint8Array ? quoteBinary(v) : quoteConstantOrNull(v)
  }
  return out
}

/**
 * The `sqlLanguage` port over packages/mssql-sql. The unit of execution is the batch: `split` cuts
 * a script at its `GO` lines and `classify` describes a batch, which may hold several statements.
 * `format` and `lint` are absent: there is no T-SQL formatter or linter in this build.
 */
export function createTsqlLanguagePort(): SqlLanguagePort {
  return {
    language: MSSQL_TSQL,
    quoteIdentifier: (name) => quoteName(name),
    quoteLiteral: (value) => quoteConstant(value),

    // three parts reach an object of another database of the server; the server is not a part
    qualify: (ref: ObjectRef) => quoteQualifiedName(...ref.path.map((segment) => segment.name)),

    // `GO` is the only separator; a batch that `GO 0` says not to run is left out
    split: (text) =>
      splitBatches(text)
        .filter((b) => b.repeat > 0)
        .map((b) => ({
          text: b.text,
          start: b.start,
          end: b.end,
          ...(b.repeat > 1 ? { repeat: b.repeat } : {}),
        })),

    classify(batch, s: Session): StatementInfo {
      const info = classifyBatch(batch)
      const session = ms(s)
      const database = session.database
      return {
        type: info.with ? 'WITH' : (info.keyword.split(' ')[0] ?? ''),
        // null (EXEC, several statements): rows are shown when they come
        returnsRows: info.returnsRows === true,
        pageable: withRowLimit(batch, 1, 0) !== null,
        effect: info.effect,
        standalone: info.noTransaction,
        single: info.single,
        switchesTo:
          info.use !== null && info.use.toLowerCase() !== database.toLowerCase()
            ? { server: s.server.index, path: [{ kind: 'database', name: info.use }] }
            : null,
        reloads: info.effect === 'structure' || info.kind === 'use',
        // the batch is classified from its words, without resolving names
        target: null,
        native: { ...info },
      }
    },

    rewrite(batch, opts) {
      const order = opts.orderBy ?? []
      // an offset goes with a limit
      if (opts.limit === undefined && opts.offset !== undefined && opts.offset !== 0) return null
      if (order.length === 0 && opts.limit === undefined) return batch
      const sorted = withOrder(batch, order)
      if (sorted === null || opts.limit === undefined) return sorted
      return withRowLimit(sorted, opts.limit, opts.offset ?? 0)
    },

    redact: (batch) => redactBatchSecrets(batch),

    countQuery: (batch) => countQuery(batch),

    /**
     * The tables and views a batch names as changed, resolved the way the session would: a name
     * without a schema in the login's default schema, one with a database in that database.
     */
    async changes(batch, s): Promise<StatementChange[]> {
      const session = ms(s)
      let found: ReturnType<typeof changedObjects>
      try {
        found = changedObjects(batch)
      } catch {
        return []
      }
      if (found.length === 0) return []
      const out: StatementChange[] = []
      const seen = new Set<string>()
      try {
        for (const change of found) {
          const parts = change.name
          const named = parts.length === 3 ? (parts[0] as string) : null
          const db = named === null || named === '' ? null : quoteName(named)
          const sys = db === null ? 'sys' : `${db}.sys`
          let at: { database: string; schema: string; name: string; kind: string } | null = null
          if (change.creates) {
            const schema = parts.length > 1 ? (parts[parts.length - 2] as string) : ''
            const row = await session.row(
              `SELECT ${db === null ? 'DB_NAME()' : `(SELECT name FROM sys.databases WHERE name = ${quoteConstant(named as string)})`}, ` +
                `${schema === '' ? 'SCHEMA_NAME()' : `(SELECT name FROM ${sys}.schemas WHERE name = ${quoteConstant(schema)})`}`,
              undefined,
              'changes',
            )
            if (typeof row?.[0] === 'string' && typeof row[1] === 'string')
              at = {
                database: row[0],
                schema: row[1],
                name: parts[parts.length - 1] as string,
                kind: change.operation.endsWith('VIEW') ? 'view' : 'table',
              }
          } else {
            // OBJECT_ID reads the name as the session would; a trigger stands for the table it is on
            const written = quoteQualifiedName(...parts.map((x) => x))
            const row = await session.row(
              `SELECT ${db === null ? 'DB_NAME()' : `DB_NAME(DB_ID(${quoteConstant(named as string)}))`}, sc.name, o.name, RTRIM(o.type)
                 FROM ${sys}.objects x
                 JOIN ${sys}.objects o ON o.object_id = ${change.viaTrigger === true ? 'x.parent_object_id' : 'x.object_id'}
                 JOIN ${sys}.schemas sc ON sc.schema_id = o.schema_id
                WHERE x.object_id = OBJECT_ID(@p0) AND o.type IN ('U', 'V')`,
              [written],
              'changes',
            )
            if (row !== undefined && typeof row[0] === 'string')
              at = {
                database: row[0],
                schema: String(row[1]),
                name: String(row[2]),
                kind: row[3] === 'V' ? 'view' : 'table',
              }
          }
          if (at === null) continue
          const key = JSON.stringify([at, change.effect, change.operation])
          if (seen.has(key)) continue
          seen.add(key)
          out.push({
            container: {
              server: s.server.index,
              path: [
                { kind: 'database', name: at.database },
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

    /**
     * Null: the protocol does not say which table a result column comes from, so the columns of a
     * console result carry no source and nothing can be matched to a key.
     */
    async editableSource(): Promise<ObjectRef | null> {
      return null
    },

    async compileFilter(filter, container, s): Promise<string> {
      const p = await tablePlan(s, container.ref)
      const params = new MssqlParams()
      return inline(compileMssqlFilter(filter, p.byName, params, true), params.values)
    },
  }
}
