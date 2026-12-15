import {
  type CapabilitySet,
  type Cell,
  type ColumnMeta,
  type ContainerDescription,
  type EngineError,
  type ObjectRef,
  type RefSegment,
  searchKindsOf,
} from '@bettermyadmin/engine-api'
import type { Engine, Scope, Session } from '@bettermyadmin/engine-api/server'
import type { AppConfig } from '../config.ts'
import { ResultCollector } from '../engines/collect.ts'
import { UnsupportedError } from '../engines/http.ts'
import { NotFoundError, ValidationError } from '../http/errors.ts'
import {
  AGENT_LIST_LIMIT,
  type ObjectPlaces,
  definitionOf,
  fieldName,
  lastName,
  listObjects,
  listedChildren,
  ownerRef as ownerRefOf,
  relationOf,
  resolveContainer,
  schemaNames as schemaNamesOf,
  tablePlace,
  triggerOf,
} from './objects.ts'
import {
  AGENT_MAX_ROWS,
  type AgentOps,
  type AgentProfile,
  type AgentValue,
  type ExplainInput,
  type QueryInput,
} from './ops.ts'

/**
 * The agent API's operations on the engine interface (docs/architecture/18-multi-engine.md): the
 * catalogue for what there is, the query language port to split and limit a script, the session to
 * run it, the `explain` and `definitions` ports where the engine has them. Nothing here names an
 * engine or writes a statement: what a server lacks is absent from its profile and refused.
 *
 * Every operation opens a session of the request's own account in the scope it names and gives it
 * back, so what the account may see and do is the database's answer.
 */
export interface NeutralAgent {
  cfg: AppConfig
  engine: Engine
  serverIndex: number
  /** The capabilities of the login's server-wide connection: what the profile says. */
  caps: CapabilitySet
  /** The capabilities of a session's connection, where they may differ by database. */
  capsOf(session: Session): Promise<CapabilitySet>
  open(scope: Scope): Promise<Session>
  /** Ends a running statement: the request was closed, or took too long. */
  signal?: AbortSignal
}

/** The most runs of one unit a script can ask for (`GO 1000`), as the console. */
const MAX_REPEAT = 1000

/** A cell as the API gives it: text and null as they are, bytes as base64, anything structured as it is. */
function value(cell: Cell): AgentValue {
  if (cell === null || typeof cell === 'string') return cell
  if ('b64' in cell) return { base64: cell.b64 }
  return cell as unknown as AgentValue
}

const columnsOf = (columns: readonly ColumnMeta[]) =>
  columns.map((c) => ({ name: c.name, type: c.nativeType }))

/** An engine's error as a statement's `error`: the server's own words and code, and the neutral kind. */
function errorOf(e: EngineError, position: boolean) {
  return {
    kind: e.kind,
    message: e.message,
    ...(e.code !== null ? { code: e.code } : {}),
    ...(e.sqlState !== null ? { sqlState: e.sqlState } : {}),
    ...(e.detail !== null ? { detail: e.detail } : {}),
    ...(e.hint !== null ? { hint: e.hint } : {}),
    ...(position && e.position !== null ? { position: e.position } : {}),
    ...(position && e.line !== null ? { line: e.line } : {}),
  }
}

export function neutralAgent(a: NeutralAgent): AgentOps {
  const { engine, serverIndex } = a
  const { descriptor, catalog } = engine
  const levels = descriptor.namespaces as readonly string[]
  const top = levels[0] ?? 'database'
  /** The level below the database that owns the tables (a schema); null when the database does. */
  const owner = levels[1] ?? null
  const language = engine.feature('queryLanguage')
  const languageId = language?.language ?? descriptor.languages[0]?.id ?? ''

  const profile: AgentProfile = {
    label: descriptor.label,
    accounts: (descriptor.authentication ?? 'credentials') === 'credentials',
    schemas: owner !== null,
    querySchema: owner !== null && a.caps.has('query.defaultSchema'),
    readOnly: a.caps.has('query.readOnly'),
    explain: a.caps.has('query.explain') && engine.feature('explain') !== null,
    analyze: a.caps.has('query.explain.analyze') && engine.feature('explain') !== null,
    kinds: descriptor.containers,
    objectKinds: searchKindsOf(descriptor, a.caps),
    definitions: a.caps.has('structure.definitions') && engine.feature('definitions') !== null,
  }
  const places: ObjectPlaces = {
    catalog,
    serverIndex,
    top,
    owner,
    containers: descriptor.containers,
    objectKinds: profile.objectKinds,
  }

  const unsupported = (what: string, capability: string) =>
    new UnsupportedError(`${what} is not available on this ${descriptor.label} server.`, capability)

  const dbRef = (db: string): ObjectRef => ({ server: serverIndex, path: [{ kind: top, name: db }] })
  const ownerRef = (db: string, schema: string | undefined): ObjectRef => ownerRefOf(places, db, schema)
  const scopeOf = (db: string | undefined, schema?: string): Scope => {
    if (db === undefined || db === '') {
      if (schema !== undefined)
        throw new ValidationError('A schema is a schema of a database: name the database.')
      return { level: 'server' }
    }
    const path: RefSegment[] = [{ kind: top, name: db }]
    if (schema !== undefined) {
      if (owner === null) throw unsupported('A schema', 'schemas')
      path.push({ kind: owner, name: schema })
    }
    return { level: 'namespace', path }
  }

  /**
   * The scope a statement runs in. A schema there is where names without one are looked up, which
   * only some servers let a session say: on the others it is refused, never taken and ignored.
   */
  const runScope = (db: string | undefined, schema?: string): Scope => {
    if (schema !== undefined && owner !== null && !profile.querySchema)
      throw unsupported('A schema for the names a statement gives without one', 'query.defaultSchema')
    return scopeOf(db, schema)
  }

  async function using<T>(scope: Scope, fn: (s: Session) => Promise<T>): Promise<T> {
    const session = await a.open(scope)
    try {
      return await fn(session)
    } finally {
      session.release()
    }
  }

  const children = (s: Session, parent: ObjectRef | null, kinds: readonly string[], facts = false) =>
    listedChildren(catalog, s, parent, kinds, facts)
  const schemaNames = (s: Session, db: string): Promise<string[]> => schemaNamesOf(places, s, db)
  const resolveIn = (s: Session, namespace: ObjectRef, name: string) =>
    resolveContainer(places, s, namespace, name)
  const where = (ref: ObjectRef) => tablePlace(places, ref)

  function described(d: ContainerDescription, create: string | undefined) {
    const primary = d.keys.find((k) => k.primary && k.system !== true) ?? null
    return {
      ...where(d.ref),
      type: d.kind,
      comment: d.comment ?? '',
      rows: d.rowEstimate === null ? null : String(d.rowEstimate.value),
      columns: d.fields.map((f) => ({
        name: fieldName(f.path),
        type: f.nativeType,
        nullable: f.nullable,
        default: f.default,
        generated: f.generated,
        ...(f.identity !== undefined && f.identity !== null ? { identity: f.identity } : {}),
        ...(f.generated && f.generationExpression !== undefined && f.generationExpression !== null
          ? { expression: f.generationExpression }
          : {}),
        comment: f.comment ?? '',
      })),
      primaryKey: primary === null ? null : primary.fields.map(fieldName),
      keys: d.keys
        .filter((k) => k.system !== true)
        .map((k) => ({ name: k.name, primary: k.primary, columns: k.fields.map(fieldName) })),
      indexes: d.indexes.map((i) => ({
        name: i.name,
        unique: i.unique,
        type: i.method ?? '',
        // null: an expression, which has no column name
        columns: i.fields.map((f) => (f === null ? null : fieldName(f))),
      })),
      foreignKeys: d.relations.map((r) => relationOf(places, r, r.target)),
      referencedBy: d.referencedBy.map((r) => relationOf(places, r, r.source ?? d.ref)),
      checks: d.checks.map((k) => ({ name: k.name, expression: k.expression })),
      // absent where the engine does not say which triggers a table has
      ...(d.triggers !== undefined ? { triggers: d.triggers.map(triggerOf) } : {}),
      ...(create !== undefined ? { create } : {}),
    }
  }

  return {
    profile,

    listDatabases: () =>
      using({ level: 'server' }, async (s) =>
        (await children(s, null, [top])).nodes.map((n) => lastName(n.ref)),
      ),

    async listSchemas(db) {
      if (owner === null) throw unsupported('A list of schemas', 'schemas')
      const kind = owner
      return using(scopeOf(db), async (s) =>
        (await children(s, dbRef(db), [kind], true)).nodes.map((n) => ({
          name: lastName(n.ref),
          ...(n.facts?.owner !== undefined && n.facts.owner !== null ? { owner: n.facts.owner } : {}),
          comment: n.facts?.comment ?? '',
        })),
      )
    },

    async listTables(db, schema) {
      if (schema !== undefined && owner === null) throw unsupported('A schema', 'schemas')
      return using(scopeOf(db), async (s) => {
        if (schema !== undefined && !(await catalog.exists(s, ownerRef(db, schema))))
          throw new NotFoundError(`Unknown schema: ${schema}`)
        const owners =
          owner === null ? [undefined] : schema !== undefined ? [schema] : await schemaNames(s, db)
        const tables: unknown[] = []
        let truncated = false
        for (const name of owners) {
          const left = AGENT_LIST_LIMIT - tables.length
          if (left <= 0) {
            truncated = true
            break
          }
          const list = await children(s, ownerRef(db, name), descriptor.containers, true)
          if (list.truncated || list.nodes.length > left) truncated = true
          for (const n of list.nodes.slice(0, left)) {
            tables.push({
              ...(name !== undefined ? { schema: name } : {}),
              name: lastName(n.ref),
              type: n.kind,
              rows: n.facts?.rows === undefined || n.facts.rows === null ? null : String(n.facts.rows),
              comment: n.facts?.comment ?? '',
            })
          }
        }
        return { tables, ...(truncated ? { truncated } : {}) }
      })
    },

    async describeTable(db, table, schema) {
      if (schema !== undefined && owner === null) throw unsupported('A schema', 'schemas')
      return using(scopeOf(db), async (s) => {
        let found: ObjectRef | null = null
        if (owner === null || schema !== undefined) {
          found = await resolveIn(s, ownerRef(db, schema), table)
        } else {
          // no schema named: the table of that name, when one schema has it
          const matches: ObjectRef[] = []
          for (const name of await schemaNames(s, db)) {
            const hit = await resolveIn(s, ownerRef(db, name), table)
            if (hit !== null) matches.push(hit)
          }
          if (matches.length > 1)
            throw new ValidationError(
              `More than one schema has "${table}": ${matches.map((m) => m.path[1]?.name ?? '').join(', ')}. Name the schema.`,
            )
          found = matches[0] ?? null
        }
        if (found === null) throw new NotFoundError(`Unknown table: ${table}`)
        const d = await catalog.describe(s, found)
        const definitions = engine.feature('definitions')
        let create: string | undefined
        if (definitions !== null && (await a.capsOf(s)).has('structure.definitions')) {
          try {
            create = (await definitions.definition(s, found)).query.text
          } catch (e) {
            // a container the engine describes and cannot script: the description stands without it
            if (engine.connector.normaliseError(e) === null) throw e
          }
        }
        return described(d, create)
      })
    },

    async listObjects(db, schema, kind) {
      if (schema !== undefined && owner === null) throw unsupported('A schema', 'schemas')
      if (profile.objectKinds.length === 0)
        throw unsupported('A list of objects other than tables and views', 'objects')
      return using(scopeOf(db), (s) => listObjects(places, s, db, schema, kind))
    },

    async definition(db, kind, name, schema) {
      if (schema !== undefined && owner === null) throw unsupported('A schema', 'schemas')
      const definitions = engine.feature('definitions')
      if (definitions === null) throw unsupported('The definition of an object', 'structure.definitions')
      return using(scopeOf(db), async (s) => {
        if (!(await a.capsOf(s)).has('structure.definitions'))
          throw unsupported('The definition of an object', 'structure.definitions')
        return definitionOf(places, definitions, s, db, schema, kind, name)
      })
    },

    async query(input: QueryInput) {
      const maxRows = Math.min(Math.max(1, Math.floor(input.maxRows ?? a.cfg.MaxRows)), AGENT_MAX_ROWS)
      const session = await a.open(runScope(input.db, input.schema))
      let broken = false
      try {
        const caps = await a.capsOf(session)
        if (!caps.has('query.native')) throw unsupported('Running a query', 'query.native')
        const readOnly = input.readOnly === true
        // never run as if it had not been asked for
        if (readOnly && !caps.has('query.readOnly')) throw unsupported('A read-only query', 'query.readOnly')
        const parts =
          language !== null
            ? language.split(input.sql, session)
            : input.sql.trim() === ''
              ? []
              : [{ text: input.sql, start: 0, end: input.sql.length }]
        if (parts.length === 0) throw new ValidationError('No SQL query given.')
        // an engine whose unit says several things in an order that matters keeps all of them
        const ordered = caps.has('query.messages')

        const execute = async (text: string) => {
          const collector = new ResultCollector({
            limit: maxRows,
            truncate: Number.MAX_SAFE_INTEGER,
            ordered,
          })
          const started = performance.now()
          const safe = language?.redact?.(text, session) ?? text
          for await (const item of session.execute(
            { language: languageId, text },
            {
              // one row more than is given says whether there were more
              maxRows: maxRows + 1,
              label: 'agent',
              ...(a.signal !== undefined ? { signal: a.signal } : {}),
              ...(readOnly ? { readOnly } : {}),
              ...(safe !== text ? { logAs: safe } : {}),
            },
          )) {
            collector.add(item)
          }
          return collector.finish(performance.now() - started)
        }

        const statements: unknown[] = []
        run: for (const part of parts) {
          const info = language?.classify(part.text, session)
          const times = Math.max(1, Math.min(part.repeat ?? 1, MAX_REPEAT))
          for (let n = 0; n < times; n++) {
            let text = part.text
            if (language !== null && info?.pageable === true) {
              const limited = language.rewrite(part.text, { limit: maxRows + 1 }, session)
              if (limited !== null) text = limited
            }
            let ran = await execute(text)
            if (text !== part.text && ran.error?.kind === 'syntax' && session.transaction !== 'failed') {
              // What the parser refused may be the limiting query's own words. Nothing ran: the
              // statement is sent as written, so the message and the place are those of its text.
              text = part.text
              ran = await execute(text)
            }
            const st: Record<string, unknown> = { sql: part.text }
            if (ran.columns !== null) {
              st.columns = columnsOf(ran.columns)
              st.rows = ran.rows.map((row) => row.map(value))
              st.truncated = ran.hasMore
            }
            if (ran.earlier.length > 0) {
              // the results a unit returned before its last (a batch of several statements)
              st.earlier = ran.earlier.map((r) => ({
                columns: columnsOf(r.columns),
                rows: r.rows.map((row) => row.map(value)),
                truncated: r.hasMore,
              }))
            }
            if (ran.affected !== null) st.affectedRows = ran.affected
            // where the engine itself reports the identity of an inserted row
            if (ran.insertId !== null) st.insertId = ran.insertId
            if (ran.message !== null) st.message = ran.message
            if (ordered && ran.messages.length > 0) st.messages = ran.messages
            else if (ran.notices.length > 0) st.notices = ran.notices
            st.ms = Math.round(ran.ms * 1000) / 1000
            if (ran.error !== null) st.error = errorOf(ran.error, text === part.text)
            statements.push(st)
            if (ran.error !== null) {
              if (ran.error.kind === 'connection' || session.lost === true) broken = true
              break run
            }
          }
        }
        return { statements }
      } finally {
        // a pooled session goes back clean: the engine ends what the script left open
        if (broken) session.destroy()
        else session.release()
      }
    },

    async explain(input: ExplainInput) {
      const port = engine.feature('explain')
      if (port === null) throw unsupported('A query plan', 'query.explain')
      return using(runScope(input.db, input.schema), async (s) => {
        const caps = await a.capsOf(s)
        if (!caps.has('query.explain')) throw unsupported('A query plan', 'query.explain')
        // never the plan alone in place of the one that was asked to be measured
        if (input.analyze === true && !caps.has('query.explain.analyze'))
          throw unsupported('The plan of a statement that ran', 'query.explain.analyze')
        const first = language !== null ? language.split(input.sql, s)[0]?.text : input.sql
        if (first === undefined || first.trim() === '') throw new ValidationError('No SQL query given.')
        const result = await port.explain(
          s,
          { language: languageId, text: first },
          { analyze: input.analyze === true },
        )
        if (result.format === 'tree') {
          const { root, planningMs, executionMs, statement, details } = result.plan
          return { format: 'tree', statement, planningMs, executionMs, plan: root, details }
        }
        if (result.format === 'table')
          return {
            format: 'table',
            columns: columnsOf(result.plan.columns),
            rows: result.plan.rows.map((row) => row.map(value)),
          }
        return result
      })
    },
  }
}
