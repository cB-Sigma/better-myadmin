import {
  type Cell,
  type ColumnMeta,
  type NativeQuery,
  type PropertySpec,
  cellBytes,
  isBinaryCell,
  isTaggedCell,
} from '@bettermyadmin/engine-api'
import type { BulkFormat, Session } from '@bettermyadmin/engine-api/server'
import {
  type ExportDbi,
  type ExportField,
  ExportPlugin,
  type ExportRelation,
  type ExportResult,
  OutputHandler,
  Params,
  type PluginContext,
  TableInfo,
  createPlugin,
  decodeBytes,
} from '@bettermyadmin/export'
import type { Translator } from '@bettermyadmin/i18n'
import { MysqlType, createFieldMetadata } from '@bettermyadmin/mysql-types'
import { Context as SqlContext } from '@bettermyadmin/sql-lexer'
import { EngineHttpError } from './http.ts'

/**
 * Files of records that the server writes itself from the rows of a statement, for an engine whose
 * own bulk formats are fewer (PostgreSQL, SQL Server, SQLite): JSON, XML, YAML, LaTeX, MediaWiki,
 * Texy!, HTML for Word, OpenDocument spreadsheet and text, PDF and the others of the MySQL export.
 * The plugins of `@bettermyadmin/export` write them, given the rows of one statement; they write
 * the records only (the structure is the engine's own script).
 */
interface RowFormat {
  /** The plugin, and the id the format is offered under. */
  plugin: string
  label: string
  extension: string
  mimeType: string
  /** Switches of the plugin (`<plugin>_<name>`), as form fields. */
  options: PropertySpec[]
}

const columns = (label: string, def = true): PropertySpec => ({
  name: 'columns',
  label,
  type: 'boolean',
  default: def ? 'true' : 'false',
})
const nullText = (def: string): PropertySpec => ({
  name: 'null',
  label: 'Replace NULL with',
  type: 'text',
  default: def,
})

const FORMATS: readonly RowFormat[] = [
  {
    plugin: 'json',
    label: 'JSON',
    extension: 'json',
    mimeType: 'text/plain',
    options: [
      { name: 'pretty_print', label: 'Output pretty-printed JSON', type: 'boolean', default: 'true' },
      { name: 'unicode', label: 'Output unicode characters unescaped', type: 'boolean', default: 'true' },
    ],
  },
  { plugin: 'xml', label: 'XML', extension: 'xml', mimeType: 'text/xml', options: [] },
  { plugin: 'yaml', label: 'YAML', extension: 'yml', mimeType: 'text/yaml', options: [] },
  {
    plugin: 'latex',
    label: 'LaTeX',
    extension: 'tex',
    mimeType: 'application/x-tex',
    options: [
      columns('Put columns names in the first row'),
      { name: 'caption', label: 'Include table caption', type: 'boolean', default: 'true' },
      nullText('\\textit{NULL}'),
    ],
  },
  {
    plugin: 'mediawiki',
    label: 'MediaWiki Table',
    extension: 'mediawiki',
    mimeType: 'text/plain',
    options: [
      { name: 'caption', label: 'Export table names', type: 'boolean', default: 'true' },
      { name: 'headers', label: 'Export table headers', type: 'boolean', default: 'true' },
    ],
  },
  {
    plugin: 'texytext',
    label: 'Texy! text',
    extension: 'txt',
    mimeType: 'text/plain',
    options: [columns('Put columns names in the first row'), nullText('NULL')],
  },
  {
    plugin: 'htmlword',
    label: 'Microsoft Word 2000',
    extension: 'doc',
    mimeType: 'application/vnd.ms-word',
    options: [columns('Put columns names in the first row'), nullText('NULL')],
  },
  {
    plugin: 'ods',
    label: 'OpenDocument Spreadsheet',
    extension: 'ods',
    mimeType: 'application/vnd.oasis.opendocument.spreadsheet',
    options: [columns('Put columns names in the first row'), nullText('NULL')],
  },
  {
    plugin: 'odt',
    label: 'OpenDocument Text',
    extension: 'odt',
    mimeType: 'application/vnd.oasis.opendocument.text',
    options: [columns('Put columns names in the first row'), nullText('NULL')],
  },
  {
    plugin: 'pdf',
    label: 'PDF',
    extension: 'pdf',
    mimeType: 'application/pdf',
    options: [{ name: 'report_title', label: 'Report title:', type: 'text', default: '' }],
  },
  {
    plugin: 'excel',
    label: 'CSV for MS Excel',
    extension: 'csv',
    mimeType: 'text/comma-separated-values',
    options: [
      columns('Put columns names in the first row'),
      nullText('NULL'),
      {
        name: 'edition',
        label: 'Excel edition:',
        type: 'select',
        default: 'win',
        options: [
          { value: 'win', label: 'Windows' },
          { value: 'mac_excel2003', label: 'Excel 2003 / Macintosh' },
          { value: 'mac_excel2008', label: 'Excel 2008 / Macintosh' },
        ],
      },
    ],
  },
  {
    plugin: 'jsmodule',
    label: 'JavaScript module',
    extension: 'js',
    mimeType: 'text/javascript',
    options: [],
  },
  {
    plugin: 'toon',
    label: 'TOON',
    extension: 'toon',
    mimeType: 'text/plain',
    options: [
      { name: 'separator', label: 'Separator', type: 'text', default: ',' },
      { name: 'indent', label: 'Indent', type: 'integer', default: '2' },
    ],
  },
]

/** The id a row format is offered under: the plugin's name, unless the engine has a format of that id. */
const idOf = (f: RowFormat) => f.plugin

/** The row formats, as bulk formats an export takes (never an import), less those the engine has itself. */
export function rowFormats(engineFormats: readonly BulkFormat[], tr: Translator): BulkFormat[] {
  const taken = new Set(engineFormats.map((f) => f.id))
  return FORMATS.filter((f) => !taken.has(idOf(f))).map((f) => ({
    id: idOf(f),
    label: f.label,
    exportOnly: true,
    extension: f.extension,
    mimeType: f.mimeType,
    options: f.options.map((o) => ({ ...o, label: tr.gettext(o.label) })),
  }))
}

export const isRowFormat = (id: string): boolean => FORMATS.some((f) => idOf(f) === id)

/** The MySQL protocol type a column of another engine is written as (alignment, number cells). */
function mysqlTypeOf(col: ColumnMeta): number {
  switch (col.rep) {
    case 'integer':
      return MysqlType.LONGLONG
    case 'decimal':
      return MysqlType.NEWDECIMAL
    case 'float':
      return MysqlType.DOUBLE
    case 'boolean':
      return MysqlType.TINY
    case 'date':
      return MysqlType.DATE
    case 'time':
      return MysqlType.TIME
    case 'timestamp':
      return MysqlType.DATETIME
    case 'bytes':
      return MysqlType.BLOB
    case 'json':
      return MysqlType.JSON
    case 'geometry':
      return MysqlType.GEOMETRY
    default:
      return MysqlType.VAR_STRING
  }
}

const BINARY_CHARSET = 63
const UTF8_CHARSET = 255

function fieldOf(col: ColumnMeta, db: string, table: string): ExportField {
  const type = mysqlTypeOf(col)
  const binary = col.rep === 'bytes'
  const meta = createFieldMetadata({
    name: col.name,
    orgName: col.source?.field ?? col.name,
    table,
    orgTable: table,
    type,
    // BLOB_FLAG for bytes, NOT_NULL where the engine knows
    flags: (binary ? 16 : 0) | (col.nullable === false ? 1 : 0),
    charsetNr: binary ? BINARY_CHARSET : UTF8_CHARSET,
    length: 0,
  })
  return { ...meta, type, db }
}

/** A cell as the plugins read one: text, bytes kept byte for byte, structured values as JSON. */
function cellString(cell: Cell): string | null {
  if (cell === null) return null
  if (typeof cell === 'string') return cell
  if (isTaggedCell(cell)) return cell.v
  if (isBinaryCell(cell)) return decodeBytes(cellBytes(cell))
  return JSON.stringify(cell)
}

/**
 * What the plugins ask of a database, answered by one statement of the engine: `select` (the
 * records) runs it whatever text the plugin sends, as the plugin is handed only that statement; the
 * MySQL catalogue reads the plugins make for structure answer nothing, as only records are written.
 */
class RowsDbi implements ExportDbi {
  versionString: string
  versionInt: number
  isMariaDb = false
  disableIS = true
  naturalCompare = null
  #error = ''

  constructor(
    private readonly session: Session,
    private readonly statement: NativeQuery,
    private readonly where: { db: string; table: string },
    private readonly signal: AbortSignal,
  ) {
    this.versionString = session.identity.version
    this.versionInt = session.identity.versionInt
  }

  async query(_sql: string): Promise<void> {}
  async tryQuery(_sql: string): Promise<boolean> {
    return true
  }
  getError(): string {
    return this.#error
  }
  async select(_sql: string, unbuffered: boolean): Promise<ExportResult | null> {
    const items = this.session
      .execute(this.statement, { unbuffered, signal: this.signal, label: 'export' })
      [Symbol.asyncIterator]()
    // the columns come first: the plugins read the fields before the rows
    let fields: ExportField[] = []
    const pending: Array<Array<string | null>> = []
    for (;;) {
      const next = await items.next()
      if (next.done === true) break
      const item = next.value
      if (item.kind === 'error') throw new EngineHttpError(item.error)
      if (item.kind === 'columns') {
        fields = item.columns.map((col) => fieldOf(col, this.where.db, this.where.table))
        break
      }
    }
    async function* rows(): AsyncIterable<Array<string | null>> {
      yield* pending
      for (;;) {
        const next = await items.next()
        if (next.done === true) return
        const item = next.value
        if (item.kind === 'error') throw new EngineHttpError(item.error)
        if (item.kind === 'rows') for (const row of item.rows) yield row.map(cellString)
        else if (item.kind === 'columns') {
          // a second result: the file has the first only
          await items.return?.()
          return
        }
      }
    }
    return { fields, rows: rows() }
  }
  async fetchValue(): Promise<string | null | false> {
    return false
  }
  async fetchSingleColumn(): Promise<string[]> {
    return []
  }
  async fetchResultSimple(): Promise<Array<Record<string, string | null>>> {
    return []
  }
  quoteString(s: string): string {
    return `'${s.replace(/'/g, "''")}'`
  }
  async selectDb(): Promise<boolean> {
    return true
  }
  async getDatabaseList(): Promise<string[]> {
    return this.where.db === '' ? [] : [this.where.db]
  }
  async getLowerCaseNames(): Promise<number> {
    return 0
  }
}

const NO_RELATION: ExportRelation = {
  pmadb: null,
  relationFeature: false,
  browserTransformationFeature: false,
  columnCommentsFeature: false,
  pdfFeature: null,
  tables: {},
  getForeignersInternal: async () => ({}),
  getForeignKeysData: async () => [],
  getMime: async () => null,
}

export interface RowExport {
  session: Session
  /** The statement whose records are written. */
  query: NativeQuery
  format: string
  options?: Readonly<Record<string, Cell>> | undefined
  /** The database and the container (or '' for a query), as the file's headings name them. */
  db: string
  table: string
  tr: Translator
  /** `$cfg['Export']` */
  settings: Record<string, unknown>
  server: { host: string; port: string; verbose: string }
  tool: PluginContext['tool']
  timeZone: string
  signal: AbortSignal
  out: { write(chunk: Uint8Array): Promise<void> | void }
}

/** The request of a plugin from the values of its form: checkboxes as present or absent. */
function paramsOf(format: RowFormat, values: Readonly<Record<string, Cell>>): Params {
  const pairs: Array<[string, string]> = [[`${format.plugin}_structure_or_data`, 'data']]
  if (format.plugin === 'xml') pairs.push(['xml_export_contents', 'something'])
  for (const spec of format.options) {
    const v = values[spec.name] ?? spec.default ?? null
    const text = typeof v === 'string' ? v : null
    if (spec.type === 'boolean') {
      if (text === 'true' || text === '1') pairs.push([`${format.plugin}_${spec.name}`, 'something'])
    } else if (text !== null) pairs.push([`${format.plugin}_${spec.name}`, text])
  }
  return new Params(pairs)
}

/** Writes the records of the statement in the format, as the file goes. */
export async function writeRows(job: RowExport): Promise<void> {
  const format = FORMATS.find((f) => idOf(f) === job.format)
  if (format === undefined) throw new Error(`no row format ${job.format}`)
  const dbi = new RowsDbi(job.session, job.query, { db: job.db, table: job.table }, job.signal)
  const handler = new OutputHandler(
    { write: (chunk) => job.out.write(chunk) },
    { asFile: true, compression: '' },
  )
  const ctx: PluginContext = {
    dbi,
    out: handler,
    relation: NO_RELATION,
    tables: new TableInfo(dbi),
    tr: job.tr,
    exportType: job.table === '' ? 'raw' : 'table',
    singleTable: true,
    settings: job.settings,
    host: job.server.host,
    port: job.server.port,
    server: { host: job.server.host, verbose: job.server.verbose, httpHost: '' },
    tool: job.tool,
    db: job.db,
    table: job.table,
    charset: null,
    tableData: job.table === '' ? [] : [job.table],
    timeZone: job.timeZone,
    parserContext: new SqlContext(),
    compatibilities: [],
    rawQuery: job.table === '',
    currentTableIsView: false,
    now: new Date(),
  }
  const plugin = createPlugin(format.plugin, ctx)
  if (plugin === null) throw new Error(`no export plugin ${format.plugin}`)
  plugin.setExportOptions(paramsOf(format, job.options ?? {}), job.settings)
  handler.clearBuffer()
  await plugin.exportHeader()
  if (job.table === '' && plugin.exportRawQuery !== ExportPlugin.prototype.exportRawQuery) {
    // a query, as the MySQL export of a statement's result: the text goes into headings, never run by the plugin
    await plugin.exportRawQuery(job.db, job.query.text)
  } else {
    await plugin.exportDBHeader(job.db)
    await plugin.exportData(job.db, job.table, job.query.text)
    await plugin.exportDBFooter(job.db)
  }
  await plugin.exportFooter()
  await handler.finish(false, '', new Date())
}
