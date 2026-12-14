/**
 * Export and import (`engine.feature('nativeDump')`): a database file, or some of its tables and
 * views, as a script of SQL that the `sqlite3` shell and this engine load, like the shell's `.dump`;
 * such a script loaded in one transaction, all or nothing; the rows of a table or of a query as CSV
 * in both directions; and a copy of the whole file (`exportFile`), written by SQLite itself.
 *
 * Every call takes a session of its own (`Connector.openDedicated`). The script is read in one read
 * transaction, so it is one state of the file however long it takes. Imports run as the person's
 * own statements: the same guard as the SQL page (ATTACH by the rules, no VACUUM INTO), on a file
 * the rules let the person write, and nothing is written to a file opened read-only.
 */
import { createReadStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Cell, EngineError, ObjectRef, PropertySpec, ResultItem } from '@bettermyadmin/engine-api'
import { optionFlag as flag } from '@bettermyadmin/engine-api'
import type {
  BulkExportRequest,
  BulkFormat,
  BulkImportRequest,
  BulkImportResult,
  DumpRequest,
  ImportOptions,
  NativeDumpPort,
  OutputHandler,
  Session,
} from '@bettermyadmin/engine-api/server'
import {
  classifyStatement,
  lexSqlite,
  quoteBlob,
  quoteSqliteName,
  quoteSqliteString,
  splitStatements,
  unquoteSqliteName,
} from '@bettermyadmin/sqlite-sql'
import { SQLITE_SQL } from '../descriptor/index.ts'
import { sqliteInDatabase, sqliteRefParts, sqliteTablePlan } from './catalog.ts'
import { type CsvDialect, CsvError, csvRecord, isOneCharacter, readCsv, utf8Pieces } from './csv.ts'
import { SqliteEngineError, normaliseSqliteError } from './errors.ts'
import { options } from './options.ts'
import type { SqlValue } from './protocol.ts'
import { type SqliteSession, sq } from './session.ts'
import { sqliteRealText } from './values.ts'

const refuse = (kind: EngineError['kind'], message: string): never => {
  throw new SqliteEngineError(kind, message)
}

const aborted = (signal: AbortSignal | undefined) => {
  if (signal?.aborted === true) throw new SqliteEngineError('cancelled', 'The transfer was cancelled')
}

const text = (v: SqlValue | undefined): string => (typeof v === 'string' ? v : v == null ? '' : String(v))
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

// ── Options ──────────────────────────────────────────────────────────────────────────────────────

const EXPORT_OPTIONS: readonly PropertySpec[] = [
  {
    name: 'content',
    label: 'Content',
    type: 'select',
    options: [
      { value: 'all', label: 'Structure and data' },
      { value: 'schema', label: 'Structure only' },
      { value: 'data', label: 'Data only' },
    ],
    default: 'all',
  },
  flag('drop', 'DROP … IF EXISTS before each CREATE', { default: 'false', group: 'Structure' }),
  flag('pragmas', 'user_version and application_id (a whole database)', {
    default: 'true',
    group: 'Structure',
  }),
  flag('transaction', 'Wrap the script in one transaction', { default: 'true' }),
  { name: 'rowsPerInsert', label: 'Rows per INSERT', type: 'integer', default: '1', group: 'Data' },
  flag('columnNames', 'Name the columns in INSERT', { default: 'false', group: 'Data' }),
  flag('preserveRowids', 'Keep the rowids of tables without INTEGER PRIMARY KEY', {
    default: 'false',
    group: 'Data',
  }),
]

const IMPORT_OPTIONS: readonly PropertySpec[] = [
  flag('singleTransaction', 'Run everything in one transaction, rolled back on an error', {
    default: 'true',
  }),
]

const CSV_FORMAT: BulkFormat = {
  id: 'csv',
  label: 'CSV',
  options: [
    flag('header', 'First line holds the column names', { default: 'true' }),
    { name: 'delimiter', label: 'Delimiter', type: 'text', default: ',', help: 'One character' },
    { name: 'nullString', label: 'NULL is written as', type: 'text', default: '' },
    { name: 'quote', label: 'Quote character', type: 'text', default: '"' },
    { name: 'escape', label: 'Escape character', type: 'text', default: '"' },
    flag('forceQuote', 'Quote every value (export)', { default: 'false' }),
  ],
}

function csvOptions(given: Readonly<Record<string, Cell>> | undefined) {
  const o = options.readOptions(CSV_FORMAT.options, given)
  const dialect: CsvDialect = {
    delimiter: typeof o.delimiter === 'string' ? o.delimiter : ',',
    quote: typeof o.quote === 'string' ? o.quote : '"',
    escape: typeof o.escape === 'string' ? o.escape : '"',
    nullString: typeof o.nullString === 'string' ? o.nullString : '',
  }
  for (const name of ['delimiter', 'quote', 'escape'] as const)
    if (!isOneCharacter(dialect[name])) refuse('invalid-value', `The option "${name}" is one character`)
  if (dialect.delimiter === dialect.quote)
    refuse('invalid-value', 'The delimiter and the quote character are two characters')
  if (/[\r\n]/.test(dialect.delimiter + dialect.quote + dialect.nullString))
    refuse('invalid-value', 'A line break cannot be the delimiter, the quote or the NULL text')
  return { dialect, header: o.header !== false, forceQuote: o.forceQuote === true }
}

// ── Values as SQL ────────────────────────────────────────────────────────────────────────────────

/**
 * A stored value as a constant that reads back as the same value of the same class: whole numbers
 * as they are, a REAL with the shortest digits that round-trip (and `.0` when it has no fraction,
 * so it stays a REAL), text quoted, bytes as `X'…'`. Infinities are written as the shell writes
 * them, as a number too large for a double.
 */
export function sqliteLiteral(v: SqlValue): string {
  if (v === null) return 'NULL'
  if (typeof v === 'bigint') return String(v)
  if (typeof v === 'number') {
    if (Number.isNaN(v)) return 'NULL'
    if (v === Number.POSITIVE_INFINITY) return '9.0e+999'
    if (v === Number.NEGATIVE_INFINITY) return '-9.0e+999'
    return sqliteRealText(v)
  }
  if (typeof v === 'string') return quoteSqliteString(v)
  return `X${quoteBlob(v).slice(1)}`
}

/** A value as a CSV field's text: numbers as SQL writes them, bytes as hexadecimal digits. */
function csvText(v: SqlValue): string | null {
  if (v === null) return null
  if (typeof v === 'bigint') return String(v)
  if (typeof v === 'number') return Number.isFinite(v) ? sqliteRealText(v) : v > 0 ? 'Inf' : '-Inf'
  if (typeof v === 'string') return v
  return Buffer.from(v).toString('hex')
}

// ── What a dump holds ────────────────────────────────────────────────────────────────────────────

interface SchemaRow {
  type: string
  name: string
  table: string
  sql: string
}

interface Selection {
  schema: string
  /** Names of tables and views, in lower case; null: everything in the schema. */
  names: Set<string> | null
}

function selectionOf(s: SqliteSession, objects: readonly ObjectRef[]): Selection {
  if (s.database === null)
    return refuse('not-found', 'A session of the server itself has no database to export')
  let schema: string | null = null
  let names: Set<string> | null = new Set()
  const take = (name: string) => {
    if (schema !== null && !same(schema, name)) refuse('other', 'An export takes the objects of one schema')
    schema = name
  }
  if (objects.length === 0) return { schema: 'main', names: null }
  for (const ref of objects) {
    if (ref.server !== s.server.index) refuse('not-found', 'The reference belongs to another server')
    const p = sqliteRefParts(ref)
    if (p.part !== null) refuse('other', 'An export takes a database, a schema, tables or views')
    sqliteInDatabase(s, p.db)
    take(p.schema ?? 'main')
    if (p.name === null) names = null
    else names?.add(p.name.toLowerCase())
  }
  return { schema: schema ?? 'main', names }
}

/** Views in an order in which each comes after the views it reads; otherwise as they were made. */
function viewOrder(views: readonly SchemaRow[]): SchemaRow[] {
  const byName = new Map(views.map((v) => [v.name.toLowerCase(), v]))
  const needs = new Map<string, Set<string>>()
  for (const v of views) {
    const words = new Set<string>()
    for (const t of lexSqlite(v.sql)) {
      if (t.kind === 'word' || t.kind === 'quoted' || t.kind === 'bracketed' || t.kind === 'backtick') {
        const name = unquoteSqliteName(t.text).toLowerCase()
        if (name !== v.name.toLowerCase() && byName.has(name)) words.add(name)
      }
    }
    needs.set(v.name.toLowerCase(), words)
  }
  const out: SchemaRow[] = []
  const placed = new Set<string>()
  const visiting = new Set<string>()
  const place = (v: SchemaRow) => {
    const key = v.name.toLowerCase()
    if (placed.has(key) || visiting.has(key)) return
    visiting.add(key)
    for (const dep of needs.get(key) ?? []) {
      const d = byName.get(dep)
      if (d !== undefined) place(d)
    }
    visiting.delete(key)
    placed.add(key)
    out.push(v)
  }
  for (const v of views) place(v)
  return out
}

/**
 * The select list of a table's rows. Text with a NUL character in it would reach this process cut
 * at the NUL: such a value is read as its bytes, and a mask behind the columns (one per 60) says
 * which values of the row were text.
 */
const NUL_TEXT = (e: string) => `typeof(${e}) = 'text' AND instr(${e}, char(0)) > 0`
const MASK_BITS = 60

function withNulTexts(list: readonly string[]): string {
  const values = list.map((e) => `CASE WHEN ${NUL_TEXT(e)} THEN CAST(${e} AS BLOB) ELSE ${e} END`)
  const masks: string[] = []
  for (let at = 0; at < list.length; at += MASK_BITS)
    masks.push(
      list
        .slice(at, at + MASK_BITS)
        .map((e, i) => `(CASE WHEN ${NUL_TEXT(e)} THEN ${2n ** BigInt(i)} ELSE 0 END)`)
        .join(' + '),
    )
  return [...values, ...masks].join(', ')
}

function rowLiterals(row: readonly SqlValue[], width: number): string[] {
  const out: string[] = []
  for (let i = 0; i < width; i++) {
    const v = row[i] ?? null
    const mask = row[width + Math.floor(i / MASK_BITS)]
    const text = typeof mask === 'bigint' && (mask >> BigInt(i % MASK_BITS)) % 2n === 1n
    out.push(text && v instanceof Uint8Array ? `CAST(${sqliteLiteral(v)} AS TEXT)` : sqliteLiteral(v))
  }
  return out
}

/** Collects output and hands it on in pieces of about 64 KiB. */
function buffered(out: OutputHandler) {
  let buffer = ''
  return {
    async add(piece: string) {
      buffer += piece
      if (buffer.length >= 64 * 1024) await this.flush()
    },
    async flush() {
      if (buffer === '') return
      const piece = buffer
      buffer = ''
      await out.write(piece)
    },
  }
}

const VIRTUAL_MODULE = /\bUSING\s+([A-Za-z0-9_]+)/i
const CONTENTLESS = /\bcontent\s*=\s*(''|"")/i

async function dumpTo(s: SqliteSession, req: DumpRequest, out: OutputHandler): Promise<void> {
  const sel = selectionOf(s, req.objects)
  const o = options.readOptions(EXPORT_OPTIONS, req.options)
  const content = typeof o.content === 'string' ? o.content : 'all'
  const structure = content !== 'data'
  const data = content !== 'schema'
  const drop = o.drop === true && structure
  const wrap = o.transaction !== false
  const perInsert = Math.max(1, Math.min(10000, typeof o.rowsPerInsert === 'number' ? o.rowsPerInsert : 1))
  const preserve = o.preserveRowids === true
  const w = buffered(out)
  const q = quoteSqliteName(sel.schema)

  await s.conn.query('BEGIN')
  try {
    const listed = await s.conn.query(
      'SELECT name, type FROM pragma_table_list WHERE lower(schema) = lower(?1)',
      [sel.schema],
    )
    if (listed.rows.length === 0) refuse('not-found', `There is no schema "${sel.schema}"`)
    const kinds = new Map(listed.rows.map((r) => [text(r[0]).toLowerCase(), text(r[1])]))
    const rows: SchemaRow[] = (
      await s.conn.query(
        `SELECT type, name, tbl_name, sql FROM ${q}.sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid`,
      )
    ).rows.map((r) => ({ type: text(r[0]), name: text(r[1]), table: text(r[2]), sql: text(r[3]) }))
    const own = (name: string) =>
      !name.toLowerCase().startsWith('sqlite_') && kinds.get(name.toLowerCase()) !== 'shadow'
    const chosen = (name: string) => sel.names === null || sel.names.has(name.toLowerCase())
    if (sel.names !== null)
      for (const n of sel.names)
        if (!rows.some((r) => (r.type === 'table' || r.type === 'view') && same(r.name, n)))
          refuse('not-found', `There is no table or view "${n}" in "${sel.schema}"`)
    const tables = rows.filter((r) => r.type === 'table' && own(r.name) && chosen(r.name))
    const views = viewOrder(rows.filter((r) => r.type === 'view' && chosen(r.name)))
    const ofChosen = (r: SchemaRow) =>
      own(r.table) && (sel.names === null || sel.names.has(r.table.toLowerCase()))
    const indexes = rows.filter((r) => r.type === 'index' && ofChosen(r))
    const triggers = rows.filter((r) => r.type === 'trigger' && ofChosen(r))

    await w.add(
      `-- SQLite dump of ${s.database ?? ''}${sel.schema === 'main' ? '' : `.${sel.schema}`}\n` +
        '-- Load it into an empty database: sqlite3 new.db < this.sql\n\n',
    )
    await w.add('PRAGMA foreign_keys=OFF;\n')
    if (wrap) await w.add('BEGIN TRANSACTION;\n')
    if (structure && sel.names === null && o.pragmas !== false) {
      const [[version]] = (await s.conn.query(`PRAGMA ${q}.user_version`)).rows as [[SqlValue]]
      const [[application]] = (await s.conn.query(`PRAGMA ${q}.application_id`)).rows as [[SqlValue]]
      if (text(version) !== '0') await w.add(`PRAGMA user_version=${text(version)};\n`)
      if (text(application) !== '0') await w.add(`PRAGMA application_id=${text(application)};\n`)
    }
    const ref = (name: string, kind: 'table' | 'view'): ObjectRef => ({
      server: s.server.index,
      path: [
        { kind: 'database', name: s.database ?? '' },
        { kind: 'schema', name: sel.schema },
        { kind, name },
      ],
    })
    let sequence = false
    for (const t of tables) {
      aborted(req.signal)
      const name = quoteSqliteName(t.name)
      if (drop) await w.add(`DROP TABLE IF EXISTS ${name};\n`)
      if (structure) await w.add(`${t.sql};\n`)
      if (/\bAUTOINCREMENT\b/i.test(t.sql)) sequence = true
      if (!data) continue
      const plan = await sqliteTablePlan(s, ref(t.name, 'table'))
      const module = plan.virtual ? (VIRTUAL_MODULE.exec(t.sql)?.[1]?.toLowerCase() ?? '') : ''
      if (plan.virtual && CONTENTLESS.test(t.sql)) {
        await w.add(`-- the rows of ${name} are not kept: it is a contentless full-text index\n`)
        continue
      }
      const written = plan.columns.filter((c) => c.generated === null)
      // the rowid of a full-text table is what its index refers to; with preserveRowids, of every
      // rowid table whose rowid is not a column already
      const rowidName =
        (plan.virtual && module.startsWith('fts')) ||
        (preserve && !plan.virtual && !plan.withoutRowid && !plan.columns.some((c) => c.rowidAlias))
          ? ['rowid', '_rowid_', 'oid'].find((n) => !plan.columns.some((c) => same(c.name, n)))
          : undefined
      const named = rowidName !== undefined || o.columnNames === true || written.length < plan.columns.length
      const list = [
        ...(rowidName !== undefined ? [rowidName] : []),
        ...written.map((c) => quoteSqliteName(c.name)),
      ]
      if (list.length === 0) continue
      const head = `INSERT INTO ${name}${named ? `(${list.join(',')})` : ''} VALUES`
      let pending: string[] = []
      const flushRows = async () => {
        if (pending.length === 0) return
        await w.add(`${head}${pending.join(',')};\n`)
        pending = []
      }
      try {
        for await (const e of s.conn.run(
          `SELECT ${withNulTexts(list)} FROM ${q}.${name}`,
          [],
          req.signal !== undefined ? { signal: req.signal } : {},
        )) {
          if (e.t !== 'rows') continue
          for (const row of e.rows) {
            pending.push(`(${rowLiterals(row, list.length).join(',')})`)
            if (pending.length >= perInsert) await flushRows()
          }
        }
        await flushRows()
      } catch (e) {
        // a virtual table whose module this SQLite does not have cannot be read
        if (!plan.virtual || req.signal?.aborted === true) throw e
        await w.add(
          `-- the rows of ${name} could not be read: ${e instanceof Error ? e.message : String(e)}\n`,
        )
      }
    }
    if (data && sequence && kinds.get('sqlite_sequence') === 'table') {
      const seq = await s.conn.query(`SELECT name, seq FROM ${q}.sqlite_sequence`)
      for (const [n, v] of seq.rows) {
        if (!tables.some((t) => same(t.name, text(n)))) continue
        await w.add(
          `DELETE FROM sqlite_sequence WHERE name = ${sqliteLiteral(n ?? null)};\n` +
            `INSERT INTO sqlite_sequence(name, seq) VALUES(${sqliteLiteral(n ?? null)}, ${sqliteLiteral(v ?? null)});\n`,
        )
      }
    }
    if (structure) {
      for (const i of indexes) {
        if (drop) await w.add(`DROP INDEX IF EXISTS ${quoteSqliteName(i.name)};\n`)
        await w.add(`${i.sql};\n`)
      }
      for (const v of views) {
        if (drop) await w.add(`DROP VIEW IF EXISTS ${quoteSqliteName(v.name)};\n`)
        await w.add(`${v.sql};\n`)
      }
      for (const t of triggers) {
        if (drop) await w.add(`DROP TRIGGER IF EXISTS ${quoteSqliteName(t.name)};\n`)
        await w.add(`${t.sql};\n`)
      }
    }
    if (wrap) await w.add('COMMIT;\n')
    await w.flush()
  } finally {
    if (!s.conn.closed && s.conn.inTransaction) await s.conn.query('ROLLBACK').catch(() => {})
  }
}

// ── Import of a script ───────────────────────────────────────────────────────────────────────────

const OFF = /^(off|0|false|no)$/i

/** `PRAGMA foreign_keys = OFF` among the statements a script starts with, before anything else. */
function turnsForeignKeysOff(statements: readonly { text: string }[]): boolean {
  for (const st of statements) {
    const facts = classifyStatement(st.text)
    if (facts.kind !== 'pragma' && !(facts.kind === 'transaction' && facts.transaction === 'begin'))
      return false
    if (facts.pragma?.name === 'foreign_keys' && facts.pragma.assigns) {
      const value =
        /=\s*['"]?([A-Za-z0-9]+)/.exec(st.text)?.[1] ?? /\(\s*['"]?([A-Za-z0-9]+)/.exec(st.text)?.[1]
      return value !== undefined && OFF.test(value)
    }
  }
  return false
}

const lineAt = (script: string, offset: number): number => {
  let line = 1
  for (let i = 0; i < offset && i < script.length; i++) if (script.charCodeAt(i) === 10) line++
  return line
}

async function* importScript(
  session: Session,
  input: AsyncIterable<Uint8Array>,
  opts: ImportOptions,
): AsyncIterable<ResultItem> {
  const s = sq(session)
  if (s.database === null)
    refuse('not-found', 'A session of the server itself has no database to import into')
  if (s.readOnly)
    refuse('permission', `"${s.database}" is read-only for you: nothing can be imported into it`)
  const o = options.readOptions(IMPORT_OPTIONS, opts.options)
  const single = o.singleTransaction !== false
  const started = performance.now()
  let bytes = 0
  let script = ''
  for await (const piece of utf8Pieces(input, (n) => {
    bytes += n
    opts.onProgress?.({ bytes, statements: 0, records: 0, errors: 0 })
  })) {
    aborted(opts.signal)
    script += piece
  }
  const statements = splitStatements(script)
  const progress = { bytes, statements: 0, records: 0, errors: 0 }
  const report = () => opts.onProgress?.({ ...progress })
  const stopOnError = single || (opts.onError ?? 'stop') === 'stop'
  // the script's own `PRAGMA foreign_keys=OFF` (a dump's first line) has no effect inside a
  // transaction: it is taken before the transaction opens, and the setting is put back after it
  const fkOff = single && turnsForeignKeysOff(statements)
  let fkBefore: SqlValue = null
  let failed = false
  let skipped = 0
  if (single) {
    if (fkOff) {
      fkBefore = (await s.conn.query('PRAGMA foreign_keys')).rows[0]?.[0] ?? null
      await s.conn.query('PRAGMA foreign_keys = OFF')
    }
    await s.conn.query('BEGIN')
    // rows may come before the rows they refer to; the keys are checked when the transaction ends
    if (!fkOff) await s.conn.query('PRAGMA defer_foreign_keys = ON')
  }
  try {
    for (const st of statements) {
      aborted(opts.signal)
      const facts = classifyStatement(st.text)
      const line = lineAt(script, st.start)
      if (
        single &&
        facts.kind === 'transaction' &&
        facts.transaction !== 'savepoint' &&
        facts.transaction !== 'release'
      ) {
        // the import's own transaction is the one that holds the script
        skipped++
        continue
      }
      if (single && facts.noTransaction) {
        failed = true
        progress.errors++
        yield {
          kind: 'error',
          line,
          error: new SqliteEngineError(
            'other',
            `${facts.keyword} cannot run inside the transaction of the import; run it on its own, or import without one transaction`,
          ).engineError,
        }
        break
      }
      let error = false
      for await (const item of s.execute(
        { language: SQLITE_SQL, text: st.text },
        { label: 'import', ...(opts.signal !== undefined ? { signal: opts.signal } : {}) },
      )) {
        if (item.kind === 'error') {
          error = true
          progress.errors++
          yield { kind: 'error', error: item.error, line }
        } else if (item.kind === 'done' && facts.kind === 'insert' && item.affected !== null) {
          progress.records += item.affected
        }
      }
      progress.statements++
      report()
      if (error && stopOnError) {
        failed = true
        break
      }
    }
    aborted(opts.signal)
    if (single && !failed) {
      try {
        await s.conn.query('COMMIT')
      } catch (e) {
        failed = true
        progress.errors++
        const error = normaliseSqliteError(e, 'COMMIT')
        if (error === null) throw e
        yield { kind: 'error', error }
      }
    }
  } finally {
    if (single && !s.conn.closed) {
      if (s.conn.inTransaction) await s.conn.query('ROLLBACK').catch(() => {})
      if (fkOff) await s.conn.query(`PRAGMA foreign_keys = ${fkBefore === 1n ? 'ON' : 'OFF'}`).catch(() => {})
    }
  }
  report()
  if (single && failed)
    yield {
      kind: 'notice',
      level: 'warning',
      message: 'The import ran in one transaction and was rolled back: nothing was changed.',
    }
  if (skipped > 0)
    yield {
      kind: 'notice',
      level: 'info',
      message: `${skipped} BEGIN, COMMIT or ROLLBACK statements of the script were left out: the import ran it in one transaction.`,
    }
  const failures = progress.errors > 0 ? `, ${progress.errors} failed` : ''
  yield {
    kind: 'done',
    affected: single && failed ? 0 : progress.records,
    insertId: null,
    message: `${progress.statements} statements run${failures}${single && failed ? '; rolled back' : ''}`,
    ms: performance.now() - started,
  }
}

// ── CSV ──────────────────────────────────────────────────────────────────────────────────────────

async function csvExport(session: Session, req: BulkExportRequest, out: OutputHandler): Promise<void> {
  const s = sq(session)
  if (req.format !== CSV_FORMAT.id) refuse('invalid-value', `There is no format "${req.format}" here`)
  const { dialect, header, forceQuote } = csvOptions(req.options)
  let sql: string
  let user = false
  if ('query' in req.source) {
    const query = req.source.query
    if (query.language !== SQLITE_SQL) refuse('other', `SQLite does not run "${query.language}" queries`)
    if ((query.params?.length ?? 0) > 0) refuse('other', 'A query that is exported takes no parameters')
    const statements = splitStatements(query.text)
    if (statements.length !== 1) refuse('other', 'An export takes exactly one statement')
    const facts = classifyStatement(statements[0]?.text ?? '')
    if (facts.effect !== 'read' || facts.kind === 'pragma')
      refuse('permission', 'Only a statement that reads can be exported')
    sql = statements[0]?.text ?? ''
    user = true
  } else {
    const plan = await sqliteTablePlan(s, req.source.container)
    const fields = req.source.fields?.length ? req.source.fields : plan.columns.map((c) => c.name)
    for (const f of fields)
      if (!plan.columns.some((c) => c.name === f))
        refuse('not-found', `There is no column "${f}" in "${plan.name}"`)
    sql = `SELECT ${fields.map(quoteSqliteName).join(', ')} FROM ${plan.qualified}`
  }
  const w = buffered(out)
  // a statement of the person's runs as theirs (worker.ts guards it) and cannot change anything
  if (user) await s.conn.query('PRAGMA query_only = ON')
  try {
    for await (const e of s.conn.run(sql, [], {
      user,
      ...(req.signal !== undefined ? { signal: req.signal } : {}),
    })) {
      if (e.t === 'columns' && header)
        await w.add(
          csvRecord(
            e.columns.map((c) => c.name),
            dialect,
            forceQuote,
          ),
        )
      else if (e.t === 'rows')
        for (const row of e.rows) await w.add(csvRecord(row.map(csvText), dialect, forceQuote))
    }
    await w.flush()
  } catch (e) {
    aborted(req.signal)
    if (e instanceof SqliteEngineError) throw e
    const error = normaliseSqliteError(e, sql)
    if (error === null) throw e
    throw new SqliteEngineError(error.kind, error.message)
  } finally {
    if (user && !s.conn.closed) await s.conn.query('PRAGMA query_only = OFF').catch(() => {})
  }
}

/** SQLite takes at most 32766 parameters in a statement. */
const MAX_PARAMS = 30000
const MAX_ROWS = 500

async function csvImport(
  session: Session,
  input: AsyncIterable<Uint8Array>,
  req: BulkImportRequest,
): Promise<BulkImportResult> {
  const s = sq(session)
  if (req.format !== CSV_FORMAT.id) refuse('invalid-value', `There is no format "${req.format}" here`)
  const plan = await sqliteTablePlan(s, req.container)
  if (s.readOnly || plan.readOnly)
    refuse('permission', `"${s.database ?? ''}" is read-only for you: nothing can be imported into it`)
  const { dialect, header } = csvOptions(req.options)
  const insertable = plan.columns.filter((c) => c.generated === null).map((c) => c.name)
  const fields = req.fields ?? insertable
  for (const f of fields)
    if (f !== null && !insertable.includes(f))
      refuse('not-found', `"${f}" is not a column of "${plan.name}" that takes a value`)
  const used = fields.flatMap((f, i) => (f === null ? [] : [{ field: f, at: i }]))
  if (used.length === 0) refuse('invalid-value', 'No column of the file goes to a column of the table')
  const skip = req.onConflict === 'skip'
  const rowsPer = Math.max(1, Math.min(MAX_ROWS, Math.floor(MAX_PARAMS / used.length)))
  const columns = used.map((u) => quoteSqliteName(u.field)).join(', ')
  const statement = (n: number) =>
    `INSERT INTO ${plan.qualified} (${columns}) VALUES ${Array.from(
      { length: n },
      () => `(${used.map(() => '?').join(', ')})`,
    ).join(', ')}${skip ? ' ON CONFLICT DO NOTHING' : ''}`
  let records = 0
  let stored = 0
  let first = true
  let batch: SqlValue[] = []
  let inBatch = 0
  const flush = async () => {
    if (inBatch === 0) return
    const from = records - inBatch + 1
    try {
      const r = await s.conn.query(statement(inBatch), batch)
      stored += r.changes ?? 0
    } catch (e) {
      const error = normaliseSqliteError(e, 'INSERT')
      if (error === null) throw e
      const where = inBatch === 1 ? `Record ${from}` : `In records ${from} to ${records}`
      throw new SqliteEngineError(error.kind, `${where}: ${error.message}`)
    }
    batch = []
    inBatch = 0
  }
  await s.conn.query('BEGIN')
  try {
    for await (const record of readCsv(utf8Pieces(input), dialect)) {
      aborted(req.signal)
      if (first) {
        first = false
        if (header) continue
      }
      records++
      if (record.length > fields.length)
        refuse(
          'invalid-value',
          `Record ${records} has ${record.length} fields, more than the ${fields.length} expected`,
        )
      for (const u of used) batch.push(record[u.at] ?? null)
      inBatch++
      if (inBatch >= rowsPer) await flush()
    }
    await flush()
    await s.conn.query('COMMIT')
  } catch (e) {
    if (e instanceof CsvError)
      throw new SqliteEngineError('invalid-value', `After record ${records}: ${e.message}`)
    throw e
  } finally {
    if (!s.conn.closed && s.conn.inTransaction) await s.conn.query('ROLLBACK').catch(() => {})
  }
  return { records: stored, skipped: records - stored }
}

// ── The file ─────────────────────────────────────────────────────────────────────────────────────

/**
 * A copy of the database file as it is at one moment, made by SQLite (`VACUUM INTO` a file of a
 * directory only this process can read, removed when the copy has been read). The statement is the
 * engine's own, never the person's: theirs cannot write a file. A file the person may open is one
 * they may copy.
 */
async function exportFile(session: Session, out: OutputHandler, signal?: AbortSignal): Promise<void> {
  const s = sq(session)
  if (s.database === null) refuse('not-found', 'A session of the server itself has no database file')
  if (s.conn.inTransaction) refuse('other', 'The file is not copied inside a transaction')
  const dir = await mkdtemp(join(tmpdir(), 'bma-sqlite-'))
  try {
    const copy = join(dir, 'copy.sqlite')
    await s.conn.query('VACUUM main INTO ?1', [copy])
    aborted(signal)
    for await (const chunk of createReadStream(copy, { highWaterMark: 256 * 1024 })) {
      aborted(signal)
      await out.write(chunk as Uint8Array)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export function createSqliteDumpPort(): NativeDumpPort {
  return {
    fileType: { extension: 'sqlite', mimeType: 'application/vnd.sqlite3' },
    exportOptions: () => EXPORT_OPTIONS.map((o) => ({ ...o })),
    export: (s, req, out) => dumpTo(sq(s), req, out),
    importOptions: () => IMPORT_OPTIONS.map((o) => ({ ...o })),
    import: importScript,
    bulkFormats: () => [{ ...CSV_FORMAT, options: [...CSV_FORMAT.options] }],
    bulkExport: csvExport,
    bulkImport: csvImport,
    exportFile,
  }
}
