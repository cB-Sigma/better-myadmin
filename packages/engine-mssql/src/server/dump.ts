/**
 * Export and import of the SQL Server engine (`engine.feature('nativeDump')`): a database, some of
 * its schemas or some of its objects as a T-SQL script in batches separated by `GO`, such a script
 * (this one, or one SQL Server Management Studio or sqlcmd reads) run batch by batch, and the rows
 * of one table or one query as CSV or tab-separated text in both directions. Everything streams:
 * neither a dump nor an upload is held in memory.
 *
 * The script is written in the order it can be run in: schemas, types, sequences, synonyms, then
 * tables, views and routines in the order of their dependencies (sys.sql_expression_dependencies
 * and the references between tables), the rows, the indexes, the references, and the triggers
 * last, so that loading the rows fires none of them. The statements of an object are those of its
 * Definition tab (definitions.ts). Values are written as text the server reads back exactly in any
 * language and date format: floating-point numbers with 17 digits, binary values in hexadecimal,
 * dates in ISO 8601, strings as Unicode constants.
 *
 * Each call needs a session of its own (`Connector.openDedicated`): an export reads in one
 * snapshot transaction when the database allows it, and an import sets what its batches set.
 */
import type { Cell, EngineError, ObjectRef, PropertySpec, ResultItem } from '@bettermyadmin/engine-api'
import type {
  BulkExportRequest,
  BulkFormat,
  BulkImportRequest,
  BulkImportResult,
  DumpRequest,
  ImportOptions,
  NativeDumpPort,
  ObjectCopy,
  OutputHandler,
  Session,
} from '@bettermyadmin/engine-api/server'
import { classifyBatch, quoteConstant, quoteName, splitBatches } from '@bettermyadmin/mssql-sql'
import { MSSQL_TSQL } from '../descriptor/index.ts'
import { declaredType } from './catalog.ts'
import { type TdsColumn, realText } from './conn.ts'
import { moduleText, qualified, tableParts } from './definitions.ts'
import {
  DelimitedError,
  type DelimitedFormat,
  delimitedDefaults,
  readRecords,
  writeRecord,
} from './delimited.ts'
import { MssqlEngineError, normaliseMssqlError } from './errors.ts'
import { NOT_GENERATED, SEQUENCE_LAST_USED } from './gated/dump.ts'
import { GLOBALS_OPTIONS, exportMssqlGlobals } from './globals.ts'
import { type MssqlSession, ms } from './session.ts'
import { atLeastMajor } from './version.ts'

const refuse = (message: string): never => {
  throw new MssqlEngineError('other', message)
}

const text = (c: Cell | undefined): string => (typeof c === 'string' ? c : '')
const orNull = (c: Cell | undefined): string | null => (typeof c === 'string' ? c : null)
const flagOf = (c: Cell | undefined): boolean => c === '1'

// ── Options ─────────────────────────────────────────────────────────────────────────────────────

const flag = (name: string, label: string, def: boolean, more: Partial<PropertySpec> = {}): PropertySpec => ({
  name,
  label,
  type: 'boolean',
  default: def ? 'true' : 'false',
  ...more,
})

// i18n-new: labels of the SQL Server export and import options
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
  flag('drop', 'Add DROP TABLE / VIEW / PROCEDURE / FUNCTION / EVENT / TRIGGER statement', false, {
    group: 'Structure',
  }),
  flag('identityInsert', 'Keep the values of identity columns (SET IDENTITY_INSERT)', true, {
    group: 'Data',
  }),
  {
    name: 'rowsPerInsert',
    label: 'Rows per INSERT',
    type: 'integer',
    default: '100',
    group: 'Data',
    help: '1 to 1000',
  },
  {
    name: 'rowsPerBatch',
    label: 'Rows per batch (GO)',
    type: 'integer',
    default: '1000',
    group: 'Data',
    help: 'Each batch is sent to the server on its own when the script is run',
  },
  flag('delete', 'Empty the tables first (DELETE, data only)', false, { group: 'Data' }),
  flag('disableTriggers', 'Disable triggers while loading (data only)', false, { group: 'Data' }),
]

const IMPORT_OPTIONS: readonly PropertySpec[] = [
  flag('singleTransaction', 'Run everything in one transaction, rolled back on an error', false),
  flag('ignoreUse', 'Ignore USE and stay in this database', false),
]

const formatOptions = (csv: boolean): PropertySpec[] => [
  flag('header', 'First line holds the column names', csv),
  { name: 'delimiter', label: 'Delimiter', type: 'text', default: csv ? ',' : '\t', help: 'One character' },
  { name: 'nullString', label: 'NULL is written as', type: 'text', default: csv ? '' : '\\N' },
  ...(csv
    ? ([
        { name: 'quote', label: 'Quote character', type: 'text', default: '"' },
        { name: 'escape', label: 'Escape character', type: 'text', default: '"' },
        flag('forceQuote', 'Quote every value (export)', false),
      ] satisfies PropertySpec[])
    : []),
]

const BULK_FORMATS: readonly BulkFormat[] = [
  { id: 'csv', label: 'CSV', options: formatOptions(true), extension: 'csv', mimeType: 'text/csv' },
  {
    id: 'text',
    label: 'Tab-separated text',
    options: formatOptions(false),
    extension: 'tsv',
    mimeType: 'text/tab-separated-values',
  },
]

/** The values of `specs` in `given`: booleans, numbers or text. A name not offered is refused. */
function readOptions(
  specs: readonly PropertySpec[],
  given: Readonly<Record<string, Cell>> | undefined,
): Record<string, boolean | number | string> {
  const out: Record<string, boolean | number | string> = {}
  for (const spec of specs) {
    const cell = given?.[spec.name] ?? spec.default ?? null
    if (cell === null) continue
    if (typeof cell !== 'string') return refuse(`The option "${spec.name}" is text`)
    if (spec.type === 'boolean') {
      if (['true', '1', 'on'].includes(cell)) out[spec.name] = true
      else if (['false', '0', 'off'].includes(cell)) out[spec.name] = false
      else refuse(`The option "${spec.name}" is true or false`)
    } else if (spec.type === 'integer') {
      if (!/^-?\d{1,9}$/.test(cell)) refuse(`The option "${spec.name}" is a whole number`)
      out[spec.name] = Number(cell)
    } else if (spec.type === 'select') {
      if (!spec.options?.some((o) => o.value === cell))
        refuse(`The option "${spec.name}" has no value "${cell}"`)
      out[spec.name] = cell
    } else out[spec.name] = cell
  }
  for (const name of Object.keys(given ?? {}))
    if (!specs.some((s) => s.name === name)) refuse(`There is no option "${name}" here`)
  return out
}

export interface DumpSettings {
  content: 'all' | 'schema' | 'data'
  drop: boolean
  identityInsert: boolean
  rowsPerInsert: number
  rowsPerBatch: number
  delete: boolean
  disableTriggers: boolean
}

/** The options of an export from the cells of a request. */
export function dumpSettings(given: Readonly<Record<string, Cell>> | undefined): DumpSettings {
  const o = readOptions(EXPORT_OPTIONS, given)
  const settings: DumpSettings = {
    content: o.content as DumpSettings['content'],
    drop: o.drop === true,
    identityInsert: o.identityInsert !== false,
    rowsPerInsert: o.rowsPerInsert as number,
    rowsPerBatch: o.rowsPerBatch as number,
    delete: o.delete === true,
    disableTriggers: o.disableTriggers === true,
  }
  // a row constructor list takes at most 1000 rows
  if (settings.rowsPerInsert < 1 || settings.rowsPerInsert > 1000)
    refuse('Rows per INSERT is between 1 and 1000')
  if (settings.rowsPerBatch < 1 || settings.rowsPerBatch > 1000000)
    refuse('Rows per batch is between 1 and 1000000')
  if ((settings.delete || settings.disableTriggers) && settings.content !== 'data')
    refuse('Emptying the tables and disabling triggers belong to a data-only export')
  if (settings.drop && settings.content === 'data') refuse('DROP belongs to an export with the structure')
  return settings
}

/**
 * The export options that dump `content` and nothing else, for a copy made by loading the dump of
 * the source into the target (`DdlPort.copyByDump`).
 */
export function mssqlCopyByDump(content: ObjectCopy['content']): Readonly<Record<string, Cell>> {
  return { content: content === 'structure' ? 'schema' : content === 'data' ? 'data' : 'all' }
}

const oneCharacter = (name: string, value: string): string => {
  if ([...value].length !== 1 || value === '\n' || value === '\r')
    refuse(`The option "${name}" is one character`)
  return value
}

/** The format of a bulk export or import from the cells of a request. */
function bulkFormat(id: string, given: Readonly<Record<string, Cell>> | undefined): DelimitedFormat {
  const spec = BULK_FORMATS.find((f) => f.id === id)
  if (spec === undefined) return refuse(`There is no format "${id}" here`)
  const o = readOptions(spec.options, given)
  const f = delimitedDefaults(id as 'csv' | 'text')
  f.header = o.header === true
  f.delimiter = oneCharacter('delimiter', o.delimiter as string)
  f.nullString = o.nullString as string
  if (f.format === 'csv') {
    f.quote = oneCharacter('quote', o.quote as string)
    f.escape = oneCharacter('escape', o.escape as string)
    f.forceQuote = o.forceQuote === true
    if (f.quote === f.delimiter) refuse('The quote and the delimiter are different characters')
  } else if (f.delimiter === '\\') refuse('The delimiter of the text format is not a backslash')
  return f
}

// ── What an export holds ────────────────────────────────────────────────────────────────────────

/** Schemas every database has: they are not written. */
const BUILT_IN_SCHEMAS = new Set(['dbo', 'guest', 'sys', 'INFORMATION_SCHEMA'])

/** The type codes of sys.objects an export writes, by the kind of a reference. */
const KIND_CODES: Readonly<Record<string, readonly string[]>> = {
  table: ['U'],
  view: ['V'],
  procedure: ['P'],
  function: ['FN', 'IF', 'TF'],
  trigger: ['TR'],
  synonym: ['SN'],
  sequence: ['SO'],
}

/** What a list of references selects in the session's database: everything, or schemas and objects. */
export interface DumpScope {
  whole: boolean
  schemas: Set<string>
  objects: { schema: string; kind: string; name: string }[]
}

export function mssqlDumpScope(s: { database: string }, objects: readonly ObjectRef[]): DumpScope {
  const scope: DumpScope = { whole: objects.length === 0, schemas: new Set(), objects: [] }
  for (const ref of objects) {
    const [db, schema, object, ...rest] = ref.path
    if (db === undefined || db.kind !== 'database' || rest.length > 0)
      return refuse('An export takes a database, schemas or objects of a schema')
    if (db.name !== s.database)
      refuse(`This connection is to the database "${s.database}"; "${db.name}" needs a connection of its own`)
    if (schema === undefined) scope.whole = true
    else if (schema.kind !== 'schema') refuse('An export takes a database, schemas or objects of a schema')
    else if (object === undefined) scope.schemas.add(schema.name)
    else if (KIND_CODES[object.kind] === undefined && object.kind !== 'type')
      refuse(`A ${object.kind} cannot be exported on its own`)
    else scope.objects.push({ schema: schema.name, kind: object.kind, name: object.name })
  }
  return scope
}

interface DbObject {
  id: string
  schema: string
  name: string
  /** sys.objects type code, trimmed. */
  code: string
  parent: string | null
  disabled: boolean
}

const KIND_OF_CODE: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(KIND_CODES).flatMap(([kind, codes]) => codes.map((c) => [c, kind])),
)

/** The DROP statement word of a type code. */
const DROP_WORD: Readonly<Record<string, string>> = {
  U: 'TABLE',
  V: 'VIEW',
  P: 'PROCEDURE',
  FN: 'FUNCTION',
  IF: 'FUNCTION',
  TF: 'FUNCTION',
  SN: 'SYNONYM',
  SO: 'SEQUENCE',
}

/**
 * Objects in an order they can be created in: each after those it depends on, ties and cycles
 * broken by object id (the order they were created in, mostly).
 */
export function dependencyOrder<T extends { id: string }>(
  items: readonly T[],
  edges: readonly [string, string][],
): T[] {
  const byId = new Map(items.map((i) => [i.id, i]))
  const needs = new Map<string, Set<string>>()
  const neededBy = new Map<string, string[]>()
  for (const [from, to] of edges) {
    if (from === to || !byId.has(from) || !byId.has(to)) continue
    let set = needs.get(from)
    if (set === undefined) {
      set = new Set()
      needs.set(from, set)
    }
    if (set.has(to)) continue
    set.add(to)
    neededBy.set(to, [...(neededBy.get(to) ?? []), from])
  }
  const numeric = (a: string, b: string) => Number(a) - Number(b)
  const remaining = new Set(byId.keys())
  const out: T[] = []
  while (remaining.size > 0) {
    const ready = [...remaining].filter((id) => (needs.get(id)?.size ?? 0) === 0).sort(numeric)
    // a cycle: the oldest goes first
    const next = ready[0] ?? [...remaining].sort(numeric)[0]
    if (next === undefined) break
    remaining.delete(next)
    out.push(byId.get(next) as T)
    for (const other of neededBy.get(next) ?? []) needs.get(other)?.delete(next)
  }
  return out
}

// ── Values ──────────────────────────────────────────────────────────────────────────────────────

/** How the text of a column's value is written back. */
type ValueKind = 'raw' | 'float' | 'real' | 'string' | 'binary' | 'variant' | { cast: string }

export interface DataColumn {
  name: string
  identity: boolean
  /** The select-list expression(s) of its value as text; a sql_variant takes five. */
  select: string[]
  kind: ValueKind
}

/**
 * The expression that reads a column's value as text the server reads back exactly, by the name
 * of its system type (`base`). `udt`: the declared name of a CLR type, read as its bytes.
 */
export function valueExpression(
  column: string,
  base: string,
  udt: string | null,
  /** SQL Server 2016 or later: CONVERT has style 3 for floating-point numbers. */
  style3 = true,
): Pick<DataColumn, 'select' | 'kind'> {
  const c = quoteName(column)
  const hex = (e: string) => `CONVERT(nvarchar(max), CONVERT(varbinary(max), ${e}), 1)`
  if (udt !== null) return { select: [hex(c)], kind: { cast: udt } }
  switch (base) {
    case 'bit':
    case 'tinyint':
    case 'smallint':
    case 'int':
    case 'bigint':
    case 'decimal':
    case 'numeric':
      return { select: [`CONVERT(nvarchar(50), ${c})`], kind: 'raw' }
    case 'money':
    case 'smallmoney':
      // style 2: the four decimals money keeps
      return { select: [`CONVERT(nvarchar(50), ${c}, 2)`], kind: 'raw' }
    case 'float':
    case 'real':
      // the driver's double, written with seventeen digits, which read back to the same value
      return { select: [c], kind: base === 'real' ? 'real' : 'float' }
    case 'binary':
    case 'varbinary':
    case 'image':
      return { select: [hex(c)], kind: 'binary' }
    case 'text':
      return { select: [`CONVERT(nvarchar(max), CONVERT(varchar(max), ${c}))`], kind: 'string' }
    case 'date':
      return { select: [`CONVERT(nvarchar(10), ${c}, 23)`], kind: 'string' }
    case 'datetime':
    case 'smalldatetime':
      // style 126 (yyyy-mm-ddThh:mi:ss.mmm) is read the same under every DATEFORMAT and language
      return { select: [`CONVERT(nvarchar(30), ${c}, 126)`], kind: 'string' }
    case 'sql_variant': {
      const p = (what: string) => `CONVERT(nvarchar(128), SQL_VARIANT_PROPERTY(${c}, '${what}'))`
      const as = (type: string, style = '') => `CONVERT(nvarchar(max), CONVERT(${type}, ${c})${style})`
      // style 3 (seventeen digits) is of 2016; style 2 before it has sixteen
      const floatStyle = style3 ? ', 3' : ', 2'
      return {
        select: [
          `CASE CONVERT(sysname, SQL_VARIANT_PROPERTY(${c}, 'BaseType'))
            WHEN 'float' THEN ${as('float', floatStyle)} WHEN 'real' THEN ${as('float', floatStyle)}
            WHEN 'money' THEN ${as('money', ', 2')} WHEN 'smallmoney' THEN ${as('money', ', 2')}
            WHEN 'datetime' THEN ${as('datetime', ', 126')} WHEN 'smalldatetime' THEN ${as('smalldatetime', ', 126')}
            WHEN 'datetime2' THEN ${as('datetime2(7)')} WHEN 'datetimeoffset' THEN ${as('datetimeoffset(7)')}
            WHEN 'time' THEN ${as('time(7)')} WHEN 'date' THEN ${as('date', ', 23')}
            WHEN 'binary' THEN ${hex(c)} WHEN 'varbinary' THEN ${hex(c)}
            ELSE CONVERT(nvarchar(max), ${c}) END`,
          p('BaseType'),
          p('MaxLength'),
          p('Precision'),
          p('Scale'),
        ],
        kind: 'variant',
      }
    }
    default:
      // strings, xml, uniqueidentifier, datetime2, datetimeoffset and time (their default style
      // is ISO 8601 with every fractional digit)
      return { select: [`CONVERT(nvarchar(max), ${c})`], kind: 'string' }
  }
}

/** A Unicode constant that may hold NUL characters, which a constant cannot. */
export function unicodeLiteral(value: string): string {
  if (!value.includes('\0')) return quoteConstant(value)
  return `CONVERT(nvarchar(max), ${value
    .split('\0')
    .map((p) => (p === '' ? "N''" : quoteConstant(p)))
    .join(' + NCHAR(0) + ')})`
}

/** A double as a float constant of seventeen digits: read back, the same double. */
export const floatLiteral = (v: number): string => v.toExponential(16)

/** The T-SQL constant of a value read by `valueExpression`; `cells` from the column's first select item on. */
export function literalOf(kind: ValueKind, cells: readonly unknown[]): string {
  if (kind === 'float' || kind === 'real')
    return typeof cells[0] === 'number' ? floatLiteral(cells[0]) : 'NULL'
  const v = orNull(cells[0] as Cell)
  if (v === null) return 'NULL'
  if (kind === 'raw') return v
  if (kind === 'string') return unicodeLiteral(v)
  if (kind === 'binary') return v === '' ? '0x' : v
  if (kind === 'variant') {
    const base = text(cells[1] as Cell)
    const type = declaredType(base, Number(cells[2]), Number(cells[3]), Number(cells[4]))
    // the type of a column of a row constructor list is that of its values: each value is a sql_variant
    return `CAST(CAST(${base === 'binary' || base === 'varbinary' ? v || '0x' : unicodeLiteral(v)} AS ${type}) AS sql_variant)`
  }
  return `CAST(${v === '' ? '0x' : v} AS ${kind.cast})`
}

/** A value read by `valueExpression` as the text of a field of a CSV or text file. */
export function fieldOf(kind: ValueKind, cells: readonly unknown[]): string | null {
  if (kind === 'float' || kind === 'real') {
    const n = cells[0]
    if (typeof n !== 'number') return null
    return kind === 'real' ? realText(n) : String(n)
  }
  const v = orNull(cells[0] as Cell)
  if (v === null) return null
  if ((kind === 'binary' || typeof kind === 'object') && v === '') return '0x'
  return v
}

/** The columns of a table whose values are written: not computed, not rowversion, not generated. */
async function dataColumns(s: MssqlSession, id: string): Promise<(DataColumn & { base: string })[]> {
  const rows = await s.rows(
    `SELECT c.name, ISNULL(TYPE_NAME(c.system_type_id), t.name), CONVERT(nvarchar(1), c.is_identity),
            CONVERT(nvarchar(1), t.is_assembly_type), ts.name, t.name
       FROM sys.columns c
       JOIN sys.types t ON t.user_type_id = c.user_type_id
       JOIN sys.schemas ts ON ts.schema_id = t.schema_id
      WHERE c.object_id = @p0 AND c.is_computed = 0 AND c.is_column_set = 0
        AND c.system_type_id <> 189${atLeastMajor(s.identity, 13) ? NOT_GENERATED : ''}
      ORDER BY c.column_id`,
    [id],
    'export columns',
  )
  return rows.map((r) => {
    const base = text(r[1])
    const clr = flagOf(r[3])
    const udt = clr ? (text(r[4]) === 'sys' ? text(r[5]) : qualified(text(r[4]), text(r[5]))) : null
    return {
      name: text(r[0]),
      identity: flagOf(r[2]),
      base,
      ...valueExpression(text(r[0]), base, udt, atLeastMajor(s.identity, 13)),
    }
  })
}

// ── Export ──────────────────────────────────────────────────────────────────────────────────────

/** Text written in pieces of about this many characters. */
const PIECE = 65536

/**
 * A batch and its GO line, the statement without the white space it ends with (trimEnd, not
 * /\s+$/: that regex takes quadratic time on a long run of white space inside the text).
 */
export const batchText = (statement: string): string => `${statement.trimEnd()}\nGO\n`

class Writer {
  #buffer = ''
  constructor(
    readonly out: OutputHandler,
    readonly signal: AbortSignal | undefined,
  ) {}
  /** A batch and its GO line. */
  async batch(statement: string): Promise<void> {
    await this.raw(batchText(statement))
  }
  async raw(piece: string): Promise<void> {
    this.#buffer += piece
    if (this.#buffer.length >= PIECE) await this.flush()
  }
  async flush(): Promise<void> {
    if (this.signal?.aborted) throw new MssqlEngineError('cancelled', 'The export was cancelled')
    if (this.#buffer === '') return
    const piece = this.#buffer
    this.#buffer = ''
    await this.out.write(piece)
  }
}

const comment = (line: string) => `-- ${line.replace(/[\r\n]+/g, ' ')}\n`

async function exportDump(session: Session, req: DumpRequest, out: OutputHandler): Promise<void> {
  const s = ms(session)
  const settings = dumpSettings(req.options)
  const scope = mssqlDumpScope(s, req.objects)
  const structure = settings.content !== 'data'
  const data = settings.content !== 'schema'
  const w = new Writer(out, req.signal)

  // one snapshot of the whole database, where the database allows snapshot transactions
  const snapshot = flagOf(
    (
      await s.row(
        'SELECT CONVERT(nvarchar(1), snapshot_isolation_state) FROM sys.databases WHERE database_id = DB_ID()',
        undefined,
        'export',
      )
    )?.[0],
  )
  if (snapshot) await s.conn.exec('SET TRANSACTION ISOLATION LEVEL SNAPSHOT; BEGIN TRANSACTION')
  try {
    await writeDump(s, scope, settings, structure, data, w)
  } finally {
    if (snapshot && !s.conn.closed)
      await s.conn
        .exec('IF @@TRANCOUNT > 0 COMMIT; SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
        .catch(() => {})
  }
  await w.flush()
}

async function writeDump(
  s: MssqlSession,
  scope: DumpScope,
  settings: DumpSettings,
  structure: boolean,
  data: boolean,
  w: Writer,
): Promise<void> {
  const facts = await s.row(
    `SELECT CONVERT(nvarchar(128), SERVERPROPERTY('ProductVersion')), CONVERT(nvarchar(128), SERVERPROPERTY('Edition')),
            CONVERT(nvarchar(30), SYSUTCDATETIME(), 126) + 'Z'`,
    undefined,
    'export',
  )
  const selected = (schema: string, code: string, name: string): boolean =>
    scope.whole ||
    scope.schemas.has(schema) ||
    scope.objects.some(
      (o) =>
        o.schema === schema &&
        o.name === name &&
        (o.kind === KIND_OF_CODE[code] || (o.kind === 'type' && (code === 'TY' || code === 'TT'))),
    )

  // the objects of the database, and the triggers of the selected tables and views with them
  const all: DbObject[] = (
    await s.rows(
      `SELECT CONVERT(nvarchar(20), o.object_id), sc.name, o.name, RTRIM(o.type),
              CONVERT(nvarchar(20), NULLIF(o.parent_object_id, 0)),
              CONVERT(nvarchar(1), ISNULL(OBJECTPROPERTY(o.object_id, 'ExecIsTriggerDisabled'), 0))
         FROM sys.objects o JOIN sys.schemas sc ON sc.schema_id = o.schema_id
        WHERE o.is_ms_shipped = 0 AND o.type IN ('U', 'V', 'P', 'FN', 'IF', 'TF', 'TR', 'SN', 'SO')
        ORDER BY o.object_id`,
      undefined,
      'export objects',
    )
  ).map((r) => ({
    id: text(r[0]),
    schema: text(r[1]),
    name: text(r[2]),
    code: text(r[3]),
    parent: orNull(r[4]),
    disabled: flagOf(r[5]),
  }))
  const chosen = all.filter((o) => o.code !== 'TR' && selected(o.schema, o.code, o.name))
  const chosenIds = new Set(chosen.map((o) => o.id))
  const triggers = all.filter(
    (o) =>
      o.code === 'TR' && ((o.parent !== null && chosenIds.has(o.parent)) || selected(o.schema, 'TR', o.name)),
  )
  const unwritten = await s.rows(
    `SELECT sc.name, o.name, o.type_desc FROM sys.objects o JOIN sys.schemas sc ON sc.schema_id = o.schema_id
      WHERE o.is_ms_shipped = 0 AND o.type IN ('PC', 'X', 'FS', 'FT', 'AF', 'TA', 'R', 'D') AND o.parent_object_id = 0`,
    undefined,
    'export objects',
  )

  const types = (
    await s.rows(
      `SELECT CONVERT(nvarchar(20), t.user_type_id), sc.name, t.name, CONVERT(nvarchar(1), t.is_table_type),
              CONVERT(nvarchar(1), t.is_assembly_type), CONVERT(nvarchar(20), tt.type_table_object_id),
              bt.name, CONVERT(nvarchar(10), t.max_length), CONVERT(nvarchar(10), t.precision),
              CONVERT(nvarchar(10), t.scale), CONVERT(nvarchar(1), t.is_nullable)
         FROM sys.types t JOIN sys.schemas sc ON sc.schema_id = t.schema_id
         LEFT JOIN sys.table_types tt ON tt.user_type_id = t.user_type_id
         LEFT JOIN sys.types bt ON bt.user_type_id = t.system_type_id
        WHERE t.is_user_defined = 1
        ORDER BY t.user_type_id`,
      undefined,
      'export types',
    )
  ).filter((r) => selected(text(r[1]), 'TY', text(r[2])))

  const writtenSchemas = new Set<string>()
  if (scope.whole) {
    for (const r of await s.rows(
      'SELECT name FROM sys.schemas WHERE schema_id BETWEEN 5 AND 16383 ORDER BY schema_id',
      undefined,
      'export schemas',
    ))
      writtenSchemas.add(text(r[0]))
  } else for (const name of scope.schemas) writtenSchemas.add(name)
  for (const b of BUILT_IN_SCHEMAS) writtenSchemas.delete(b)

  // what each table, view and routine needs created before it
  const edges: [string, string][] = (
    await s.rows(
      `SELECT CONVERT(nvarchar(20), CASE WHEN o.type IN ('C', 'D') THEN o.parent_object_id ELSE d.referencing_id END),
              CONVERT(nvarchar(20), d.referenced_id)
         FROM sys.sql_expression_dependencies d JOIN sys.objects o ON o.object_id = d.referencing_id
        WHERE d.referenced_id IS NOT NULL
       UNION
       SELECT CONVERT(nvarchar(20), parent_object_id), CONVERT(nvarchar(20), referenced_object_id)
         FROM sys.foreign_keys`,
      undefined,
      'export dependencies',
    )
  ).map((r) => [text(r[0]), text(r[1])])
  const ordered = dependencyOrder(
    chosen.filter((o) => ['U', 'V', 'P', 'FN', 'IF', 'TF'].includes(o.code)),
    edges,
  )
  const tables = ordered.filter((o) => o.code === 'U')
  const synonyms = chosen.filter((o) => o.code === 'SN')
  const sequences = chosen.filter((o) => o.code === 'SO')
  const dbTriggers = scope.whole
    ? (
        await s.rows(
          `SELECT CONVERT(nvarchar(20), object_id), name, CONVERT(nvarchar(1), is_disabled)
             FROM sys.triggers WHERE parent_class = 0 AND is_ms_shipped = 0 ORDER BY object_id`,
          undefined,
          'export triggers',
        )
      ).map((r) => ({ id: text(r[0]), name: text(r[1]), disabled: flagOf(r[2]) }))
    : []

  await w.raw(
    comment('SQL Server dump written by BetterMyAdmin') +
      comment(`Server version: ${text(facts?.[0])} (${text(facts?.[1])})`) +
      comment(`Database: ${s.database}`) +
      comment(`Written: ${text(facts?.[2])}`) +
      comment(
        `Content: ${settings.content === 'all' ? 'structure and data' : settings.content === 'schema' ? 'structure' : 'data'}`,
      ) +
      '\n',
  )
  await w.batch('SET ANSI_NULLS ON;\nSET QUOTED_IDENTIFIER ON;\nSET ANSI_PADDING ON;\nSET ANSI_WARNINGS ON;')

  if (structure && settings.drop)
    await writeDrops(s, w, ordered, synonyms, sequences, types, dbTriggers, tables)

  const tableParts_ = new Map<string, Awaited<ReturnType<typeof tableParts>>>()
  if (structure) {
    for (const name of writtenSchemas) {
      await w.batch(
        `IF SCHEMA_ID(${quoteConstant(name)}) IS NULL EXEC (${quoteConstant(`CREATE SCHEMA ${quoteName(name)}`)});`,
      )
    }
    for (const r of types.filter((t) => !flagOf(t[3])).concat(types.filter((t) => flagOf(t[3])))) {
      const [schema, name] = [text(r[1]), text(r[2])]
      if (flagOf(r[4])) {
        await w.raw(
          comment(`Warning: the CLR type ${schema}.${name} is not written: its assembly is not exported.`),
        )
      } else if (flagOf(r[3])) {
        const t = await tableParts(s, s.database, text(r[5]), schema, name, true)
        for (const warning of t.warnings) await w.raw(comment(`Warning: ${warning}`))
        await w.batch(t.create)
      } else {
        const base = declaredType(text(r[6]), Number(r[7]), Number(r[8]), Number(r[9]))
        await w.batch(
          `CREATE TYPE ${qualified(schema, name)} FROM ${base} ${flagOf(r[10]) ? 'NULL' : 'NOT NULL'};`,
        )
      }
    }
    for (const q of sequences) await w.batch(await sequenceStatement(s, q))
    for (const o of synonyms) {
      const r = await s.row(
        'SELECT base_object_name FROM sys.synonyms WHERE object_id = @p0',
        [o.id],
        'export',
      )
      await w.batch(`CREATE SYNONYM ${qualified(o.schema, o.name)} FOR ${text(r?.[0])};`)
    }
    for (const o of ordered) {
      if (o.code === 'U') {
        const t = await tableParts(s, s.database, o.id, o.schema, o.name)
        tableParts_.set(o.id, t)
        for (const warning of t.warnings) await w.raw(comment(`Warning: ${o.schema}.${o.name}: ${warning}`))
        await w.batch(t.create)
        for (const b of t.checksOff) await w.batch(b)
      } else await writeModule(s, w, o.id, `${o.schema}.${o.name}`)
    }
    const indexedViews = await s.rows(
      `SELECT sc.name, v.name FROM sys.views v JOIN sys.schemas sc ON sc.schema_id = v.schema_id
        WHERE EXISTS (SELECT 1 FROM sys.indexes i WHERE i.object_id = v.object_id AND i.index_id > 0)`,
      undefined,
      'export',
    )
    for (const r of indexedViews)
      if (selected(text(r[0]), 'V', text(r[1])))
        await w.raw(comment(`Warning: the indexes of the view ${text(r[0])}.${text(r[1])} are not written.`))
    for (const r of unwritten)
      if (scope.whole || scope.schemas.has(text(r[0])))
        await w.raw(
          comment(
            `Warning: ${text(r[2]).toLowerCase().replace(/_/g, ' ')} ${text(r[0])}.${text(r[1])} is not written.`,
          ),
        )
  }

  if (data) {
    if (settings.delete)
      for (const t of [...tables].reverse()) await w.batch(`DELETE FROM ${qualified(t.schema, t.name)};`)
    for (const t of tables) {
      const enabled = triggers.filter((x) => x.parent === t.id && !x.disabled)
      const target = qualified(t.schema, t.name)
      if (settings.disableTriggers)
        for (const x of enabled) await w.batch(`DISABLE TRIGGER ${qualified(x.schema, x.name)} ON ${target};`)
      await writeRows(s, w, t, settings)
      if (settings.disableTriggers)
        for (const x of enabled) await w.batch(`ENABLE TRIGGER ${qualified(x.schema, x.name)} ON ${target};`)
    }
    for (const q of sequences) {
      const restart = await sequenceRestart(s, q)
      if (restart !== null) await w.batch(restart)
    }
  }

  if (structure) {
    for (const t of tables) for (const b of tableParts_.get(t.id)?.indexes ?? []) await w.batch(b)
    for (const t of tables) {
      const parts = tableParts_.get(t.id)
      for (const fk of parts?.foreignKeys ?? []) {
        await w.batch(`ALTER TABLE ${parts?.name} ${fk.trusted ? '' : 'WITH NOCHECK '}ADD ${fk.clause};`)
        if (fk.disabled) await w.batch(`ALTER TABLE ${parts?.name} NOCHECK CONSTRAINT ${quoteName(fk.name)};`)
      }
    }
    const parentOf = new Map(all.map((o) => [o.id, o]))
    for (const x of triggers) {
      await writeModule(s, w, x.id, `${x.schema}.${x.name}`)
      const parent = x.parent === null ? undefined : parentOf.get(x.parent)
      if (x.disabled && parent !== undefined)
        await w.batch(
          `DISABLE TRIGGER ${qualified(x.schema, x.name)} ON ${qualified(parent.schema, parent.name)};`,
        )
    }
    for (const x of dbTriggers) {
      await writeModule(s, w, x.id, x.name)
      if (x.disabled) await w.batch(`DISABLE TRIGGER ${quoteName(x.name)} ON DATABASE;`)
    }
  }
}

async function writeDrops(
  s: MssqlSession,
  w: Writer,
  ordered: readonly DbObject[],
  synonyms: readonly DbObject[],
  sequences: readonly DbObject[],
  types: readonly Cell[][],
  dbTriggers: readonly { name: string }[],
  tables: readonly DbObject[],
): Promise<void> {
  // the references of the tables first, so that the tables can go in any order
  if (tables.length > 0) {
    const ids = tables.map((t) => t.id).join(', ')
    const fks = await s.rows(
      `SELECT ps.name, pt.name, fk.name
         FROM sys.foreign_keys fk
         JOIN sys.tables pt ON pt.object_id = fk.parent_object_id
         JOIN sys.schemas ps ON ps.schema_id = pt.schema_id
        WHERE fk.parent_object_id IN (${ids}) OR fk.referenced_object_id IN (${ids})
        ORDER BY fk.object_id`,
      undefined,
      'export',
    )
    for (const r of fks) {
      const table = qualified(text(r[0]), text(r[1]))
      await w.batch(
        `IF OBJECT_ID(${quoteConstant(qualified(text(r[0]), text(r[2])))}, N'F') IS NOT NULL ALTER TABLE ${table} DROP CONSTRAINT ${quoteName(text(r[2]))};`,
      )
    }
  }
  // IF … IS NOT NULL rather than DROP … IF EXISTS, which a server before 2016 does not read
  const dropObject = (o: DbObject) => {
    const name = qualified(o.schema, o.name)
    return `IF OBJECT_ID(${quoteConstant(name)}) IS NOT NULL DROP ${DROP_WORD[o.code]} ${name};`
  }
  for (const x of dbTriggers)
    await w.batch(
      `IF EXISTS (SELECT 1 FROM sys.triggers WHERE parent_class = 0 AND name = ${quoteConstant(x.name)}) DROP TRIGGER ${quoteName(x.name)} ON DATABASE;`,
    )
  for (const o of [...ordered].reverse()) await w.batch(dropObject(o))
  for (const o of synonyms) await w.batch(dropObject(o))
  for (const o of sequences) await w.batch(dropObject(o))
  // table types may be built on alias types: they go first
  const sortedTypes = [...types.filter((t) => flagOf(t[3])), ...types.filter((t) => !flagOf(t[3]))]
  for (const r of sortedTypes)
    if (!flagOf(r[4])) {
      const name = qualified(text(r[1]), text(r[2]))
      await w.batch(`IF TYPE_ID(${quoteConstant(name)}) IS NOT NULL DROP TYPE ${name};`)
    }
}

async function writeModule(s: MssqlSession, w: Writer, id: string, label: string): Promise<void> {
  const d = await moduleText(s, s.database, id, label)
  for (const warning of d.warnings) await w.raw(comment(`Warning: ${warning}`))
  if (d.query.text === '') return
  await w.raw(d.query.text)
  // a module created under ANSI_NULLS or QUOTED_IDENTIFIER OFF leaves the setting for what follows
  if (/^SET (ANSI_NULLS|QUOTED_IDENTIFIER) OFF;/m.test(d.query.text.slice(0, 80)))
    await w.batch('SET ANSI_NULLS ON;\nSET QUOTED_IDENTIFIER ON;')
}

async function sequenceStatement(s: MssqlSession, q: DbObject): Promise<string> {
  const r = await s.row(
    `SELECT TYPE_NAME(sq.user_type_id), CONVERT(nvarchar(10), sq.precision),
            CONVERT(nvarchar(50), sq.start_value), CONVERT(nvarchar(50), sq.increment),
            CONVERT(nvarchar(50), sq.minimum_value), CONVERT(nvarchar(50), sq.maximum_value),
            CONVERT(nvarchar(1), sq.is_cycling), CONVERT(nvarchar(1), sq.is_cached), CONVERT(nvarchar(20), sq.cache_size),
            sc.name, t.name, CONVERT(nvarchar(1), t.is_user_defined)
       FROM sys.sequences sq
       JOIN sys.types t ON t.user_type_id = sq.user_type_id
       JOIN sys.schemas sc ON sc.schema_id = t.schema_id
      WHERE sq.object_id = @p0`,
    [q.id],
    'export sequence',
  )
  const typeName = text(r?.[0])
  const type = flagOf(r?.[11])
    ? qualified(text(r?.[9]), text(r?.[10]))
    : typeName === 'decimal' || typeName === 'numeric'
      ? `${typeName}(${text(r?.[1])}, 0)`
      : typeName
  const cache = !flagOf(r?.[7]) ? 'NO CACHE' : orNull(r?.[8]) === null ? 'CACHE' : `CACHE ${text(r?.[8])}`
  return `CREATE SEQUENCE ${qualified(q.schema, q.name)} AS ${type} START WITH ${text(r?.[2])} INCREMENT BY ${text(
    r?.[3],
  )} MINVALUE ${text(r?.[4])} MAXVALUE ${text(r?.[5])} ${flagOf(r?.[6]) ? 'CYCLE' : 'NO CYCLE'} ${cache};`
}

/** ALTER SEQUENCE … RESTART at the value the sequence gives next, or null when it has given none. */
async function sequenceRestart(s: MssqlSession, q: DbObject): Promise<string | null> {
  // before 2017 the server does not say whether a sequence has given a value
  if (!atLeastMajor(s.identity, 14))
    return comment(`Warning: the sequence ${q.schema}.${q.name} starts again at its start value.`).trim()
  const r = await s.row(
    `SELECT ${SEQUENCE_LAST_USED}, CONVERT(nvarchar(50), increment),
            CONVERT(nvarchar(50), minimum_value), CONVERT(nvarchar(50), maximum_value), CONVERT(nvarchar(1), is_cycling)
       FROM sys.sequences WHERE object_id = @p0`,
    [q.id],
    'export sequence',
  )
  const last = orNull(r?.[0])
  if (last === null) return null
  const step = BigInt(text(r?.[1]))
  const [min, max] = [BigInt(text(r?.[2])), BigInt(text(r?.[3]))]
  let next = BigInt(last) + step
  if (next > max || next < min) {
    // exhausted: a cycling sequence starts again, any other stays where it is
    if (!flagOf(r?.[4])) return null
    next = step > 0n ? min : max
  }
  return `ALTER SEQUENCE ${qualified(q.schema, q.name)} RESTART WITH ${next};`
}

async function writeRows(s: MssqlSession, w: Writer, t: DbObject, settings: DumpSettings): Promise<void> {
  const target = qualified(t.schema, t.name)
  const columns = (await dataColumns(s, t.id)).filter((c) => settings.identityInsert || !c.identity)
  const identity = settings.identityInsert && columns.some((c) => c.identity)
  const ident = identity
    ? await s.row(
        `SELECT CONVERT(nvarchar(50), last_value), CONVERT(nvarchar(50), increment_value)
           FROM sys.identity_columns WHERE object_id = @p0`,
        [t.id],
        'export identity',
      )
    : undefined
  const select = columns.length === 0 ? '1' : columns.flatMap((c) => c.select).join(', ')
  const head =
    columns.length === 0
      ? null
      : `INSERT INTO ${target} (${columns.map((c) => quoteName(c.name)).join(', ')}) VALUES\n`
  let rows = 0
  let statement: string[] = []
  let batch = ''
  const endStatement = () => {
    if (statement.length === 0) return
    batch += head === null ? statement.join('') : `${head}${statement.join(',\n')};\n`
    statement = []
  }
  const endBatch = async () => {
    endStatement()
    if (batch !== '') await w.batch(batch)
    batch = ''
  }
  if (identity) await w.batch(`SET IDENTITY_INSERT ${target} ON;`)
  for await (const e of s.conn.run(`SELECT ${select} FROM ${target}`, undefined, w.signal)) {
    if (e.t !== 'rows') continue
    for (const row of e.rows) {
      if (head === null) statement.push(`INSERT INTO ${target} DEFAULT VALUES;\n`)
      else {
        let i = 0
        const values = columns.map((c) => {
          const cells = row.slice(i, i + c.select.length)
          i += c.select.length
          return literalOf(c.kind, cells)
        })
        statement.push(`(${values.join(', ')})`)
      }
      rows++
      if (statement.length >= settings.rowsPerInsert) endStatement()
      if (rows % settings.rowsPerBatch === 0) await endBatch()
    }
  }
  await endBatch()
  if (identity) {
    await w.batch(`SET IDENTITY_INSERT ${target} OFF;`)
    const last = orNull(ident?.[0])
    if (last !== null) {
      // a table that has had no row since it was created gives the reseed value itself next
      const value = rows > 0 ? last : String(BigInt(last) + BigInt(text(ident?.[1]) || '1'))
      await w.batch(`DBCC CHECKIDENT (${quoteConstant(target)}, RESEED, ${value}) WITH NO_INFOMSGS;`)
    }
  }
}

// ── Import ──────────────────────────────────────────────────────────────────────────────────────

/** The text of a script that arrives as bytes: UTF-8 unless a byte order mark or `charset` says otherwise. */
export async function* decodeText(
  input: AsyncIterable<Uint8Array>,
  charset?: string,
): AsyncGenerator<string> {
  let decoder: InstanceType<typeof TextDecoder> | null = null
  const open = (label: string) => {
    try {
      return new TextDecoder(label)
    } catch {
      return refuse(`There is no character set "${label}" here`)
    }
  }
  if (charset !== undefined && charset !== '') decoder = open(charset)
  // the first two bytes say which encoding, and may come in two pieces; TextDecoder drops the mark itself
  let head = new Uint8Array(0)
  const choose = (b: Uint8Array) =>
    b[0] === 0xff && b[1] === 0xfe
      ? open('utf-16le')
      : b[0] === 0xfe && b[1] === 0xff
        ? open('utf-16be')
        : open('utf-8')
  for await (const chunk of input) {
    let bytes = chunk
    if (decoder === null) {
      bytes = new Uint8Array(head.length + chunk.length)
      bytes.set(head)
      bytes.set(chunk, head.length)
      if (bytes.length < 2) {
        head = bytes
        continue
      }
      decoder = choose(bytes)
    }
    const piece = decoder.decode(bytes, { stream: true })
    if (piece !== '') yield piece
  }
  if (decoder === null && head.length > 0) {
    decoder = choose(head)
    const piece = decoder.decode(head, { stream: true })
    if (piece !== '') yield piece
  }
  const last = decoder?.decode() ?? ''
  if (last !== '') yield last
}

/** The batches of a script that arrives in pieces, as `splitBatches` cuts the whole; `line` counts from the script's start. */
export async function* streamBatches(
  input: AsyncIterable<string>,
  onRead?: (characters: number) => void,
): AsyncGenerator<{ text: string; line: number; repeat: number }> {
  let buffer = ''
  let line = 1
  let checked = 0
  let waiting = false
  const lines = (t: string) => {
    let n = 0
    for (let i = 0; i < t.length; i++) if (t.charCodeAt(i) === 10) n++
    return n
  }
  for await (const piece of input) {
    onRead?.(piece.length)
    buffer += piece
    // cut only when a GO line may have arrived: a script without one is cut once, at its end
    const fresh = buffer.slice(Math.max(0, checked - 16))
    checked = buffer.length
    if (!waiting && !/^[ \t]*go\b/im.test(fresh)) continue
    const batches = splitBatches(buffer, { keepComments: true })
    let consumed = 0
    waiting = false
    for (const b of batches) {
      if (b.terminator !== 'go') break
      // the GO line is complete once its line break is here (`GO 1` could be `GO 10`)
      if (!/[\r\n]/.test(buffer.slice(b.terminatorEnd))) {
        waiting = true
        break
      }
      if (b.repeat > 0 && b.text.trim() !== '')
        yield { text: b.text, line: line + b.line - 1, repeat: b.repeat }
      consumed = b.terminatorEnd
    }
    if (consumed > 0) {
      line += lines(buffer.slice(0, consumed))
      buffer = buffer.slice(consumed)
      checked = buffer.length
    }
  }
  for (const b of splitBatches(buffer, { keepComments: true }))
    if (b.repeat > 0 && b.text.trim() !== '')
      yield { text: b.text, line: line + b.line - 1, repeat: b.repeat }
}

/** A batch that holds nothing but comments: the server is not bothered with it. */
const onlyComments = (batch: string): boolean => splitBatches(batch).length === 0

async function* importScript(
  session: Session,
  input: AsyncIterable<Uint8Array>,
  opts: ImportOptions,
): AsyncIterable<ResultItem> {
  const s = ms(session)
  const o = readOptions(IMPORT_OPTIONS, opts.options)
  const scope = opts.scope.path[0]
  if (scope?.kind === 'database' && scope.name !== s.database)
    refuse(
      `This connection is to the database "${s.database}"; "${scope.name}" needs a connection of its own`,
    )
  const single = o.singleTransaction === true
  const stopOnError = single || (opts.onError ?? 'stop') === 'stop'
  const started = performance.now()
  let bytes = 0
  let statements = 0
  let records = 0
  let errors = 0
  const progress = () => opts.onProgress?.({ bytes, statements, records, errors })
  const counted = async function* (): AsyncGenerator<Uint8Array> {
    for await (const chunk of input) {
      bytes += chunk.byteLength
      yield chunk
    }
  }
  const cancelled = () => {
    if (opts.signal?.aborted) throw new MssqlEngineError('cancelled', 'The import was cancelled')
  }

  if (single) await s.conn.exec('BEGIN TRANSACTION')
  let failed = false
  try {
    for await (const batch of streamBatches(decodeText(counted(), opts.charset))) {
      cancelled()
      if (onlyComments(batch.text)) continue
      const use = classifyBatch(batch.text).use
      if (use !== null) {
        if (o.ignoreUse === true || use === s.database) continue
        errors++
        failed = true
        yield {
          kind: 'error',
          error: scriptError(
            new MssqlEngineError(
              'other',
              // i18n-new: API error of an import that would change the database
              `The script changes the database to "${use}"; an import stays in "${s.database}"`,
            ),
            batch.text,
          ),
          line: batch.line,
        }
        if (stopOnError) break
        continue
      }
      for (let run = 0; run < batch.repeat; run++) {
        const error = await runBatch(s, batch.text, opts.signal, (n) => {
          records += n
        })
        statements++
        if (error !== null) {
          errors++
          failed = true
          yield { kind: 'error', error, line: batch.line + Math.max(0, (error.line ?? 1) - 1) }
          if (stopOnError) break
        }
      }
      progress()
      if (failed && stopOnError) break
    }
    cancelled()
  } catch (e) {
    if (single && !s.conn.closed) await s.conn.exec('IF @@TRANCOUNT > 0 ROLLBACK').catch(() => {})
    throw e
  }
  if (single && !s.conn.closed) await s.conn.exec(`IF @@TRANCOUNT > 0 ${failed ? 'ROLLBACK' : 'COMMIT'}`)
  progress()
  const failedText = errors > 0 ? `, ${errors} failed` : ''
  const rolledBack = single && failed ? '; rolled back' : ''
  yield {
    kind: 'done',
    affected: records,
    insertId: null,
    // i18n-new: API summary of an import
    message: `${statements} batches run${failedText}${rolledBack}; ${records} rows affected`,
    ms: performance.now() - started,
  }
}

function scriptError(e: unknown, batch: string): EngineError {
  const error = normaliseMssqlError(e, batch)
  if (error === null) throw e
  return error
}

/** Runs one batch to its end: its first error, or null; `rows` gets the rows each statement changed. */
async function runBatch(
  s: MssqlSession,
  batch: string,
  signal: AbortSignal | undefined,
  rows: (n: number) => void,
): Promise<EngineError | null> {
  try {
    for await (const e of s.conn.run(batch, undefined, signal)) {
      if (e.t === 'done' && !e.hadResult && e.rowCount !== null) rows(e.rowCount)
    }
    return null
  } catch (e) {
    if (signal?.aborted) throw new MssqlEngineError('cancelled', 'The import was cancelled')
    const error = scriptError(e, batch)
    if (error.kind === 'connection') throw e
    return error
  }
}

// ── Bulk ────────────────────────────────────────────────────────────────────────────────────────

function tableOf(s: MssqlSession, ref: ObjectRef): { schema: string; name: string } {
  const [db, schema, table, ...rest] = ref.path
  if (
    db?.kind !== 'database' ||
    schema?.kind !== 'schema' ||
    table === undefined ||
    (table.kind !== 'table' && table.kind !== 'view') ||
    rest.length > 0
  )
    return refuse('The reference does not name a table')
  if (db.name !== s.database)
    refuse(`This connection is to the database "${s.database}"; "${db.name}" needs a connection of its own`)
  return { schema: schema.name, name: table.name }
}

async function objectIdOf(s: MssqlSession, t: { schema: string; name: string }): Promise<string> {
  const r = await s.row('SELECT CONVERT(nvarchar(20), OBJECT_ID(@p0))', [qualified(t.schema, t.name)], 'bulk')
  const id = orNull(r?.[0])
  if (id === null) throw new MssqlEngineError('not-found', `There is no table "${t.schema}.${t.name}"`)
  return id
}

/** A query result value as the text of a field. */
function resultField(column: TdsColumn | undefined, v: unknown): string | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'string') return v
  if (typeof v === 'boolean') return v ? '1' : '0'
  if (typeof v === 'number')
    return column !== undefined &&
      (column.type.name === 'Real' || (column.type.name === 'FloatN' && column.dataLength === 4))
      ? realText(v)
      : String(v)
  if (v instanceof Uint8Array) return `0x${Buffer.from(v).toString('hex').toUpperCase()}`
  if (v instanceof Date) return v.toISOString()
  return String(v)
}

async function bulkExport(session: Session, req: BulkExportRequest, out: OutputHandler): Promise<void> {
  const s = ms(session)
  const format = bulkFormat(req.format, req.options)
  const w = new Writer(out, req.signal)
  if ('query' in req.source) {
    const query = req.source.query
    if (query.language !== MSSQL_TSQL) refuse(`SQL Server does not run "${query.language}" queries`)
    if ((query.params?.length ?? 0) > 0) refuse('A query that is exported takes no parameters')
    // an export reads: what runs when the file is fetched is one SELECT
    const info = classifyBatch(query.text)
    if (
      splitBatches(query.text).length !== 1 ||
      !info.single ||
      info.kind !== 'select' ||
      info.effect !== 'read'
    )
      refuse('Only a single SELECT can be exported')
    let columns: TdsColumn[] | undefined
    let first = true
    for await (const e of s.conn.run(query.text, undefined, req.signal)) {
      if (e.t === 'columns') {
        if (!first) break
        first = false
        columns = e.columns
        if (format.header)
          await w.raw(
            writeRecord(
              format,
              e.columns.map((c) => c.colName),
            ),
          )
      } else if (e.t === 'rows')
        for (const r of e.rows)
          await w.raw(
            writeRecord(
              format,
              r.map((v, i) => resultField(columns?.[i], v)),
            ),
          )
    }
    await w.flush()
    return
  }
  const table = tableOf(s, req.source.container)
  const id = await objectIdOf(s, table)
  let columns = await dataColumns(s, id)
  if (req.source.fields?.length) {
    const byName = new Map(columns.map((c) => [c.name, c]))
    columns = req.source.fields.map((f) => byName.get(f) ?? refuse(`There is no column "${f}" to export`))
  }
  if (columns.length === 0) refuse('The table has no column to export')
  if (format.header)
    await w.raw(
      writeRecord(
        format,
        columns.map((c) => c.name),
      ),
    )
  const select = columns.flatMap((c) => c.select).join(', ')
  for await (const e of s.conn.run(
    `SELECT ${select} FROM ${qualified(table.schema, table.name)}`,
    undefined,
    req.signal,
  )) {
    if (e.t !== 'rows') continue
    for (const row of e.rows) {
      let i = 0
      const values = columns.map((c) => {
        const cells = row.slice(i, i + c.select.length)
        i += c.select.length
        return fieldOf(c.kind, cells)
      })
      await w.raw(writeRecord(format, values))
    }
  }
  await w.flush()
}

/** The most parameters a request takes is 2100. */
const MAX_PARAMS = 2000

async function bulkImport(
  session: Session,
  input: AsyncIterable<Uint8Array>,
  req: BulkImportRequest,
): Promise<number | BulkImportResult> {
  const s = ms(session)
  const table = tableOf(s, req.container)
  const format = bulkFormat(req.format, req.options)
  const id = await objectIdOf(s, table)
  const target = qualified(table.schema, table.name)
  const writable = await dataColumns(s, id)
  const byName = new Map(writable.map((c) => [c.name, c]))
  const fields: readonly (string | null)[] = req.fields ?? writable.map((c) => c.name)
  const kept = fields.filter((f): f is string => f !== null)
  if (kept.length === 0) refuse('No column of the file is imported')
  if (new Set(kept).size !== kept.length) refuse('A column is named twice')
  const columns = kept.map((f) => byName.get(f) ?? refuse(`There is no column "${f}" to import into`))
  const keptAt = fields.flatMap((f, i) => (f === null ? [] : [i]))
  const identity = columns.some((c) => c.identity)
  // binary and CLR values arrive as 0x… text
  const param = (c: (typeof columns)[number], n: number): string =>
    c.kind === 'binary'
      ? `CONVERT(varbinary(max), @p${n}, 1)`
      : typeof c.kind === 'object'
        ? `CONVERT(${c.kind.cast}, CONVERT(varbinary(max), @p${n}, 1))`
        : `@p${n}`
  const perStatement = Math.max(1, Math.min(1000, Math.floor(MAX_PARAMS / columns.length)))
  const skip = req.onConflict === 'skip'
  const head = `INSERT INTO ${target} (${columns.map((c) => quoteName(c.name)).join(', ')}) VALUES `
  const statementOf = (count: number) =>
    head +
    Array.from(
      { length: count },
      (_, r) => `(${columns.map((c, i) => param(c, r * columns.length + i)).join(', ')})`,
    ).join(', ')
  let stored = 0
  let skipped = 0
  let line = format.header ? 1 : 0
  const insert = async (records: (string | null)[][]): Promise<void> => {
    const params = records.flat()
    try {
      for await (const e of s.conn.run(statementOf(records.length), params, req.signal))
        if (e.t === 'done' && e.rowCount !== null) stored += e.rowCount
    } catch (e) {
      const error = normaliseMssqlError(e)
      // a record that is already there (a key or a unique index): with skip, the records go one by one
      const duplicate = error?.code === '2627' || error?.code === '2601'
      if (!skip || !duplicate || error === null) throw e
      if (records.length === 1) {
        skipped++
        return
      }
      for (const r of records) await insert([r])
    }
  }
  await s.conn.exec(`BEGIN TRANSACTION${identity ? `; SET IDENTITY_INSERT ${target} ON` : ''}`)
  try {
    let pending: (string | null)[][] = []
    for await (const record of readRecords(format, decodeText(input))) {
      line++
      if (req.signal?.aborted) throw new MssqlEngineError('cancelled', 'The import was cancelled')
      if (record.length !== fields.length)
        refuse(`Line ${line} has ${record.length} values where ${fields.length} are expected`)
      pending.push(keptAt.map((i) => record[i] ?? null))
      if (pending.length >= perStatement) {
        await insert(pending)
        pending = []
      }
    }
    if (pending.length > 0) await insert(pending)
    await s.conn.exec(`${identity ? `SET IDENTITY_INSERT ${target} OFF; ` : ''}COMMIT`)
  } catch (e) {
    if (!s.conn.closed)
      await s.conn
        .exec(`IF @@TRANCOUNT > 0 ROLLBACK${identity ? `; SET IDENTITY_INSERT ${target} OFF` : ''}`)
        .catch(() => {})
    if (e instanceof DelimitedError) refuse(`Line ${e.line}: ${e.message}`)
    if (req.signal?.aborted) throw new MssqlEngineError('cancelled', 'The import was cancelled')
    throw e
  }
  return { records: stored, skipped }
}

export function createMssqlNativeDumpPort(): NativeDumpPort {
  return {
    globalsOptions: () => [...GLOBALS_OPTIONS],
    exportGlobals: exportMssqlGlobals,
    exportOptions: () => [...EXPORT_OPTIONS],
    export: exportDump,
    importOptions: () => [...IMPORT_OPTIONS],
    import: importScript,
    bulkFormats: () => BULK_FORMATS.map((f) => ({ ...f, options: [...f.options] })),
    bulkExport,
    bulkImport,
  }
}
