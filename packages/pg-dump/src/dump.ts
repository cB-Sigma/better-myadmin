/**
 * A database as a script: session settings, the schema up to the tables, the rows, then keys,
 * indexes, constraints and triggers, the way pg_dump lays out its plain format. psql loads the
 * result (`psql -v ON_ERROR_STOP=1 -f`), and so does this package's `load`.
 *
 * The text is produced as it is read: one table's rows are never held in memory, and everything is
 * read in a single REPEATABLE READ READ ONLY transaction, so the schema and all the rows are those
 * of one moment.
 */
import {
  type DbObject,
  type RuleObject,
  type ScriptOptions,
  type Snapshot,
  type SnapshotScope,
  type TableObject,
  type TriggerObject,
  type ViewObject,
  snapshot,
  topoSort,
} from '@bettermyadmin/pg-ddl'
import { quoteIdent, quoteLiteral, quoteQualified } from '@bettermyadmin/pg-sql'
import type { DumpConnection } from './conn.ts'
import {
  type InsertOptions,
  InsertWriter,
  type TableData,
  copyInSql,
  copyLine,
  copyOutSql,
  foreignKeyOrder,
  holdsRows,
  nameOrder,
  tableData,
} from './data.ts'
import { divide, sectionScripts } from './sections.ts'

export interface RelationName {
  schema: string
  name: string
}

export interface DumpProgress {
  /** the table whose rows are being written; null while the schema is */
  table: RelationName | null
  /** rows of that table so far */
  rows: number
  /** rows of every table so far */
  totalRows: number
  tablesDone: number
  tablesTotal: number
}

export interface DumpOptions {
  /** `all` (default): schema and rows; `schema`: no rows; `data`: rows only, for a schema that exists */
  content?: 'all' | 'schema' | 'data'
  /** only these schemas (default: every schema of the database) */
  schemas?: string[]
  /**
   * Only these tables (views, materialized views and sequences can be named too), each with its
   * keys, indexes, constraints, triggers, rules, policies and the sequences its columns own. What
   * they need beyond that (their schema, types, the tables foreign keys point to) is not written.
   */
  tables?: RelationName[]
  /** leave these tables' rows out; the tables themselves are still created */
  excludeTableData?: RelationName[]
  /** `ALTER … OWNER TO` (default true) */
  owner?: boolean
  /** GRANT / REVOKE (default true) */
  privileges?: boolean
  /** COMMENT ON (default true) */
  comments?: boolean
  /** start with DROP … IF EXISTS for everything the script creates (default false) */
  drop?: boolean
  /** CREATE … IF NOT EXISTS where the statement has it (default false) */
  ifNotExists?: boolean
  /** wrap the script in BEGIN / COMMIT (default false) */
  transaction?: boolean
  /** `copy` (default): `COPY … FROM stdin` blocks; `insert`: INSERT statements */
  data?: 'copy' | 'insert'
  /** how INSERT statements are written */
  insert?: InsertOptions
  /** only the rows of a table that satisfy a condition (written after WHERE, names qualified) */
  where?: Array<RelationName & { where: string }>
  /**
   * With `content: 'data'`: switch every trigger and rule of the tables off while the rows are
   * loaded (`ALTER TABLE … DISABLE TRIGGER ALL`, so no foreign key is checked either; the loading
   * role must be a superuser), and back to how they were at the end.
   */
  disableTriggers?: boolean
  /** With `content: 'data'`: empty the tables first (one TRUNCATE for all of them). */
  truncate?: boolean
  onProgress?: (progress: DumpProgress) => void
  /** stops the dump: the iterator throws the signal's reason */
  signal?: AbortSignal
}

const CHUNK = 64 * 1024

const versionText = (num: number) => `${Math.floor(num / 10000)}.${num % 10000}`

function header(versionNum: number): string {
  const lines = [
    '--',
    '-- PostgreSQL database dump',
    '--',
    '',
    `-- Dumped from database version ${versionText(versionNum)}`,
    '-- Dumped by BetterMyAdmin',
    '',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    'SET idle_in_transaction_session_timeout = 0;',
  ]
  if (versionNum >= 170000) lines.push('SET transaction_timeout = 0;')
  lines.push(
    "SET client_encoding = 'UTF8';",
    'SET standard_conforming_strings = on;',
    "SELECT pg_catalog.set_config('search_path', '', false);",
    'SET check_function_bodies = false;',
    'SET xmloption = content;',
    'SET client_min_messages = warning;',
    'SET row_security = off;',
    '',
    '',
  )
  return lines.join('\n')
}

const FOOTER = '--\n-- PostgreSQL database dump complete\n--\n'

const same = (a: { schema: string | null; name: string }, schema: string | null, name: string) =>
  a.schema === schema && a.name === name

/** The snapshot cut down to the named relations and what belongs to them. */
function selectTables(model: Snapshot, names: RelationName[]): Snapshot {
  const chosen = new Set<string>()
  for (const n of names) {
    const found = model.objects.find(
      (o) =>
        (o.kind === 'table' || o.kind === 'view' || o.kind === 'materializedView' || o.kind === 'sequence') &&
        same(n, o.schema, o.name),
    )
    if (!found) throw new Error(`relation ${n.schema}.${n.name} does not exist`)
    chosen.add(found.key)
  }
  const tables = new Set<string>()
  for (const o of model.objects) if (chosen.has(o.key)) tables.add(`${o.schema}\u0000${o.name}`)
  const objects = model.objects.filter((o) => {
    if (chosen.has(o.key)) return true
    switch (o.kind) {
      case 'constraint':
      case 'index':
        return chosen.has(o.tableKey)
      case 'trigger':
      case 'rule':
      case 'policy':
        return tables.has(`${o.tableSchema}\u0000${o.tableName}`)
      case 'sequence':
        return o.ownedBy !== null && chosen.has(o.ownedBy.tableKey)
      default:
        return false
    }
  })
  return { ...model, objects, skipped: [] }
}

/** pg-ddl's snapshot opens a transaction of its own: inside ours, those statements are left out. */
function withinTransaction(conn: DumpConnection): DumpConnection {
  return {
    ...conn,
    query: (text, values) =>
      /^\s*(BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK)\b/i.test(text)
        ? Promise.resolve([])
        : conn.query(text, values),
  }
}

/** Populated materialized views, each after the ones it reads. */
function refreshOrder(model: Snapshot): ViewObject[] {
  const byKey = new Map<string, DbObject>()
  for (const o of model.objects) byKey.set(o.key, o)
  const populated = model.objects.filter((o): o is ViewObject => o.kind === 'materializedView' && o.populated)
  const reach = (start: ViewObject): Set<string> => {
    const out = new Set<string>()
    const seen = new Set<string>([start.key])
    const stack = [...start.deps]
    while (stack.length > 0) {
      const k = stack.pop() as string
      if (seen.has(k)) continue
      seen.add(k)
      const o = byKey.get(k)
      if (!o) continue
      if (o.kind === 'materializedView') out.add(k)
      for (const d of o.deps) stack.push(d)
    }
    return out
  }
  return topoSort(
    populated.map((v) => ({
      key: v.key,
      priority: 0,
      label: `${v.schema ?? ''}\u0000${v.name}`,
      deps: reach(v),
      view: v,
    })),
  ).map((n) => n.view)
}

interface SequenceRef {
  schema: string
  name: string
}

function sequencesOf(model: Snapshot): SequenceRef[] {
  const out = new Map<string, SequenceRef>()
  const add = (schema: string, name: string) => out.set(`${schema}\u0000${name}`, { schema, name })
  for (const o of model.objects) {
    if (o.kind === 'sequence') add(o.schema ?? 'public', o.name)
    else if (o.kind === 'table')
      for (const c of o.columns) if (c.identity) add(c.identity.sequenceSchema, c.identity.sequenceName)
  }
  return [...out.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map((e) => e[1])
}

const section = (title: string) => `--\n-- ${title}\n--\n\n`

/**
 * The script, piece by piece. Iterate it to the end (or `return()` it early); the connection is
 * inside a transaction until then and must not be used for anything else.
 */
export async function* dump(
  conn: DumpConnection,
  options: DumpOptions = {},
): AsyncGenerator<string, void, void> {
  const content = options.content ?? 'all'
  const mode = options.data ?? 'copy'
  const signal = options.signal
  const check = () => {
    if (signal?.aborted)
      throw signal.reason instanceof Error ? signal.reason : new Error('the dump was cancelled')
  }
  const scriptOptions: ScriptOptions = {
    owner: options.owner ?? true,
    privileges: options.privileges ?? true,
    comments: options.comments ?? true,
    ifNotExists: options.ifNotExists ?? false,
    drop: options.drop ?? false,
  }

  await conn.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  let streaming = false
  try {
    // values in the one form every session reads back the same way; rows in heap order
    await conn.query(
      "SELECT pg_catalog.set_config('DateStyle', 'ISO', true), pg_catalog.set_config('IntervalStyle', 'postgres', true), " +
        "pg_catalog.set_config('extra_float_digits', '3', true), pg_catalog.set_config('bytea_output', 'hex', true), " +
        "pg_catalog.set_config('synchronize_seqscans', 'off', true), pg_catalog.set_config('statement_timeout', '0', true), " +
        "pg_catalog.set_config('client_encoding', 'UTF8', true)",
    )
    const scope: SnapshotScope = options.schemas ? { schemas: options.schemas } : {}
    let model = await snapshot(withinTransaction(conn), scope)
    if (options.tables) model = selectTables(model, options.tables)
    check()

    const excluded = options.excludeTableData ?? []
    const filters = options.where ?? []
    const plan = (t: TableObject): TableData =>
      tableData(t, filters.find((f) => same(f, t.schema, t.name))?.where ?? null)
    const withRows =
      content === 'schema'
        ? []
        : model.objects.filter(holdsRows).filter((t) => !excluded.some((e) => same(e, t.schema, t.name)))
    for (const f of filters)
      if (!model.objects.some((o) => o.kind === 'table' && same(f, o.schema, o.name)))
        throw new Error(`a row filter names ${f.schema}.${f.name}, which is not a table of this dump`)

    // a table cannot be dropped or rewritten under the dump once it is locked
    for (let i = 0; i < withRows.length; i += 200) {
      const names = withRows
        .slice(i, i + 200)
        .map((t) => `ONLY ${quoteQualified(t.schema ?? 'public', t.name)}`)
      await conn.query(`LOCK TABLE ${names.join(', ')} IN ACCESS SHARE MODE`)
    }

    const progress: DumpProgress = {
      table: null,
      rows: 0,
      totalRows: 0,
      tablesDone: 0,
      tablesTotal: withRows.length,
    }
    const report = () => options.onProgress?.({ ...progress })

    /** One table's rows, as COPY data or INSERT statements. */
    const rows = async function* (d: TableData): AsyncGenerator<string, void, void> {
      const ref = { schema: d.table.schema ?? 'public', name: d.table.name }
      progress.table = ref
      progress.rows = 0
      report()
      yield `--\n-- Data for ${d.name}\n--\n\n`
      const decoder = new TextDecoder('utf-8')
      streaming = true
      if (mode === 'copy') {
        yield `${copyInSql(d)}\n`
        let last = 10
        for await (const chunk of conn.copyOut(copyOutSql(d))) {
          check()
          let n = 0
          for (let i = 0; i < chunk.length; i++) if (chunk[i] === 10) n++
          if (chunk.length > 0) last = chunk[chunk.length - 1] as number
          progress.rows += n
          progress.totalRows += n
          report()
          const text = decoder.decode(chunk, { stream: true })
          if (text !== '') yield text
        }
        const rest = decoder.decode()
        yield `${rest}${last === 10 ? '' : '\n'}\\.\n\n`
      } else {
        const writer = new InsertWriter(d, options.insert)
        let carry = ''
        let out = ''
        for await (const chunk of conn.copyOut(copyOutSql(d))) {
          check()
          const text = carry + decoder.decode(chunk, { stream: true })
          let from = 0
          for (let nl = text.indexOf('\n', from); nl >= 0; nl = text.indexOf('\n', from)) {
            out += writer.row(copyLine(text.slice(from, nl)))
            from = nl + 1
            progress.rows++
            progress.totalRows++
          }
          carry = text.slice(from)
          report()
          if (out.length >= CHUNK) {
            yield out
            out = ''
          }
        }
        out += writer.flush()
        yield `${out}\n`
      }
      streaming = false
      progress.tablesDone++
      report()
    }

    const sequenceValues = async function* (): AsyncGenerator<string, void, void> {
      const sequences = sequencesOf(model)
      if (sequences.length === 0) return
      let out = '--\n-- Sequence values\n--\n\n'
      for (const s of sequences) {
        check()
        const name = quoteQualified(s.schema, s.name)
        const r = await conn.query(
          `SELECT last_value::pg_catalog.text, is_called::pg_catalog.text FROM ${name}`,
        )
        const [value, called] = r[0] ?? []
        if (value == null) continue
        out += `SELECT pg_catalog.setval(${quoteLiteral(name)}, ${value}, ${called === 'true' ? 'true' : 'false'});\n`
      }
      yield `${out}\n`
    }

    const refreshes = (): string => {
      const views = refreshOrder(model)
      if (views.length === 0) return ''
      return `${views
        .map((v) => `REFRESH MATERIALIZED VIEW ${quoteQualified(v.schema ?? 'public', v.name)};`)
        .join('\n')}\n\n`
    }

    // Loading into tables that exist: nothing a trigger or (for INSERT) a rule does may happen a
    // second time, and no foreign key is checked row by row. ENABLE … ALL also switches on what was
    // off before, so those go back to how they were.
    const switchOff = (d: TableData): string => {
      const rules = model.objects.filter(
        (o): o is RuleObject =>
          o.kind === 'rule' && o.enabled !== 'D' && same(d.table, o.tableSchema, o.tableName),
      )
      return `ALTER TABLE ${d.name} DISABLE TRIGGER ALL;\n${rules
        .map((r) => `ALTER TABLE ${d.name} DISABLE RULE ${quoteIdent(r.name)};\n`)
        .join('')}`
    }
    const how = (enabled: string) =>
      enabled === 'D'
        ? 'DISABLE'
        : enabled === 'R'
          ? 'ENABLE REPLICA'
          : enabled === 'A'
            ? 'ENABLE ALWAYS'
            : 'ENABLE'
    const switchOn = (d: TableData): string => {
      const triggers = model.objects.filter(
        (o): o is TriggerObject =>
          o.kind === 'trigger' && o.enabled !== 'O' && same(d.table, o.tableSchema, o.tableName),
      )
      const rules = model.objects.filter(
        (o): o is RuleObject =>
          o.kind === 'rule' && o.enabled !== 'D' && same(d.table, o.tableSchema, o.tableName),
      )
      return `ALTER TABLE ${d.name} ENABLE TRIGGER ALL;\n${triggers
        .map((t) => `ALTER TABLE ${d.name} ${how(t.enabled)} TRIGGER ${quoteIdent(t.name)};\n`)
        .join(
          '',
        )}${rules.map((r) => `ALTER TABLE ${d.name} ${how(r.enabled)} RULE ${quoteIdent(r.name)};\n`).join('')}`
    }

    yield header(model.versionNum)
    if (options.transaction) yield 'BEGIN;\n\n'

    if (content === 'data') {
      const { tables, cycles } = foreignKeyOrder(model, withRows)
      for (const [a, b] of cycles)
        yield `-- Note: ${a} and ${b} reference each other through foreign keys; their rows load only with the triggers disabled or the constraints deferred\n`
      if (cycles.length > 0) yield '\n'
      const plans = tables.map(plan)
      if (options.disableTriggers && plans.length > 0) yield `${plans.map(switchOff).join('')}\n`
      if (options.truncate && plans.length > 0)
        yield `TRUNCATE TABLE ${plans.map((d) => `ONLY ${d.name}`).join(', ')};\n\n`
      for (const d of plans) yield* rows(d)
      if (options.disableTriggers && plans.length > 0) yield `${plans.map(switchOn).join('')}\n`
      yield* sequenceValues()
      const refresh = refreshes()
      if (refresh !== '') yield refresh
    } else {
      // with rows to load, a materialized view is created empty and filled once they are there
      const scripted: Snapshot =
        content === 'all'
          ? {
              ...model,
              objects: model.objects.map((o) =>
                o.kind === 'materializedView' && o.populated ? { ...o, populated: false } : o,
              ),
            }
          : model
      const sections = divide(scripted)
      const scripts = sectionScripts(scripted, sections, scriptOptions)
      if (scripts.drops !== '') yield `${scripts.drops}\n`
      if (scripts.pre !== '') yield `${section('Schema')}${scripts.pre}\n`
      check()
      if (content === 'all') {
        const ordered = nameOrder(withRows)
        for (const t of ordered) if (!sections.lateTables.has(t.key)) yield* rows(plan(t))
        yield* sequenceValues()
        progress.table = null
        if (scripts.post !== '')
          yield `${section('Keys, indexes, constraints and triggers')}${scripts.post}\n`
        for (const t of ordered) if (sections.lateTables.has(t.key)) yield* rows(plan(t))
        const refresh = refreshes()
        if (refresh !== '') yield refresh
      } else if (scripts.post !== '') yield `${scripts.post}\n`
      if (scripts.final !== '') yield `${scripts.final}\n`
    }

    if (options.transaction) yield 'COMMIT;\n\n'
    yield FOOTER
  } finally {
    // nothing was written; while a COPY is still streaming the connection cannot take a statement
    if (!streaming) await conn.query('ROLLBACK').catch(() => {})
  }
}

/** The whole script in memory: for small databases and tests. */
export async function dumpToString(conn: DumpConnection, options: DumpOptions = {}): Promise<string> {
  let out = ''
  for await (const chunk of dump(conn, options)) out += chunk
  return out
}
