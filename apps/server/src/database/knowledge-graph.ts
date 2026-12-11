import type {
  KnowledgeGraphPageResponse,
  KnowledgeGraphPreviewResponse,
  KnowledgeGraphRequest,
} from '@bettermyadmin/contracts'
import { streamRows } from '@bettermyadmin/engine-mysql'
import {
  type Cell,
  type ExportOptions,
  type ExportPlan,
  type GColumn,
  type GRelation,
  type GSchema,
  type GTable,
  GraphExportError,
  RdfWriteError,
  type RowSource,
  type TypeOptions,
  ZipStream,
  columnKind,
  generate,
  junctionOf,
  pct,
  planExport,
  schemaOnly,
} from '@bettermyadmin/graph-export'
import { getDbInternalRelations } from '@bettermyadmin/metadata'
import { backquote } from '@bettermyadmin/sql-gen'
import { MysqlError, ValidationError } from '../http/errors.ts'
import { strnatcasecmp } from '../navigation/php.ts'
import type { DbCtx } from './context.ts'
import { inferredRelations } from './relation-suggestions.ts'

/**
 * Database → Knowledge graph (BetterMyAdmin-only, X66): reads the schema from information_schema
 * (what the logged-in user can see of it), the internal relations from the configuration storage,
 * and the rows on the user's connection, and hands them to the generators of
 * packages/graph-export. Nothing is written to the database.
 */

type Row = Record<string, string | null>
const key = (...parts: string[]) => parts.join('\u0000')

/** The rows of the information_schema reads, as {@link loadGraphSchema} fetches them. */
export interface GraphSource {
  tables: Row[]
  columns: Row[]
  indexes: Row[]
  foreignKeys: Row[]
  /** MariaDB: the column-level CHECK constraints (a JSON column is LONGTEXT with `json_valid(col)`) */
  checks?: Row[]
  internal: Array<{
    master_table: string
    master_field: string
    foreign_db: string
    foreign_table: string
    foreign_field: string
  }>
}

export interface LoadedSchema {
  schema: GSchema
  /** TABLE_ROWS by table (approximate), null for views */
  rowCounts: Map<string, number | null>
}

/** The model from the rows (pure: unit-tested in test/unit/knowledge-graph.test.ts). */
export function buildGraphSchema(db: string, src: GraphSource): LoadedSchema {
  const tables = new Map<string, GTable>()
  const rowCounts = new Map<string, number | null>()
  for (const r of src.tables) {
    const name = r.TABLE_NAME ?? ''
    const type = (r.TABLE_TYPE ?? '').toUpperCase()
    const view = type === 'VIEW' || type === 'SYSTEM VIEW'
    tables.set(name, {
      name,
      view,
      comment: view ? '' : (r.TABLE_COMMENT ?? ''),
      columns: [],
      primaryKey: [],
      uniqueKeys: [],
    })
    rowCounts.set(
      name,
      view || r.TABLE_ROWS === null || r.TABLE_ROWS === undefined ? null : Number(r.TABLE_ROWS),
    )
  }
  for (const r of src.columns) {
    const table = tables.get(r.TABLE_NAME ?? '')
    if (table === undefined) continue
    const col: GColumn = {
      name: r.COLUMN_NAME ?? '',
      type: r.COLUMN_TYPE ?? '',
      dataType: (r.DATA_TYPE ?? '').toLowerCase(),
      nullable: r.IS_NULLABLE === 'YES',
      comment: r.COLUMN_COMMENT ?? '',
      maxLength:
        r.CHARACTER_MAXIMUM_LENGTH === null || r.CHARACTER_MAXIMUM_LENGTH === undefined
          ? null
          : Number(r.CHARACTER_MAXIMUM_LENGTH),
      precision:
        r.NUMERIC_PRECISION === null || r.NUMERIC_PRECISION === undefined
          ? null
          : Number(r.NUMERIC_PRECISION),
    }
    table.columns.push(col)
  }
  for (const r of src.checks ?? []) {
    const col = tables.get(r.TABLE_NAME ?? '')?.columns.find((c) => c.name === r.CONSTRAINT_NAME)
    if (col !== undefined && /^json_valid\s*\(/i.test(r.CHECK_CLAUSE ?? '')) col.dataType = 'json'
  }

  // unique indexes whose every part is a visible column (an expression part has no COLUMN_NAME)
  const indexes = new Map<string, { table: string; name: string; cols: Array<string | null> }>()
  for (const r of src.indexes) {
    if (r.NON_UNIQUE !== '0') continue
    const k = key(r.TABLE_NAME ?? '', r.INDEX_NAME ?? '')
    let ix = indexes.get(k)
    if (ix === undefined) {
      ix = { table: r.TABLE_NAME ?? '', name: r.INDEX_NAME ?? '', cols: [] }
      indexes.set(k, ix)
    }
    ix.cols.push(r.COLUMN_NAME ?? null)
  }
  for (const ix of indexes.values()) {
    const table = tables.get(ix.table)
    if (table === undefined) continue
    const cols = ix.cols.filter((c): c is string => c !== null && table.columns.some((x) => x.name === c))
    if (cols.length !== ix.cols.length || cols.length === 0) continue
    if (ix.name === 'PRIMARY') table.primaryKey = cols
    else table.uniqueKeys.push(cols)
  }
  // no PRIMARY KEY: the first unique key without NULLs names the rows as well (as InnoDB does)
  for (const table of tables.values()) {
    if (table.primaryKey.length > 0) continue
    const at = table.uniqueKeys.findIndex((k) =>
      k.every((c) => table.columns.find((x) => x.name === c)?.nullable === false),
    )
    if (at >= 0) table.primaryKey = table.uniqueKeys.splice(at, 1)[0] as string[]
  }

  const has = (t: string, c: string) => tables.get(t)?.columns.some((x) => x.name === c) ?? false
  const relations: GRelation[] = []
  const fks = new Map<string, GRelation & { ok: boolean }>()
  const pairs = new Set<string>()
  for (const r of src.foreignKeys) {
    const table = r.TABLE_NAME ?? ''
    // a reference into another database has no node to point at in this export
    if ((r.REFERENCED_TABLE_SCHEMA ?? db) !== db) continue
    const k = key(table, r.CONSTRAINT_NAME ?? '')
    let rel = fks.get(k)
    if (rel === undefined) {
      rel = {
        kind: 'fk',
        name: r.CONSTRAINT_NAME ?? '',
        table,
        columns: [],
        refTable: r.REFERENCED_TABLE_NAME ?? '',
        refColumns: [],
        ok: true,
      }
      fks.set(k, rel)
    }
    const col = r.COLUMN_NAME ?? ''
    const refCol = r.REFERENCED_COLUMN_NAME ?? ''
    rel.columns.push(col)
    rel.refColumns.push(refCol)
    if (!has(table, col) || !has(rel.refTable, refCol)) rel.ok = false
    pairs.add(key(table, col, rel.refTable, refCol))
  }
  for (const { ok, ...rel } of fks.values()) if (ok) relations.push(rel)
  const names = new Set(relations.map((r) => key(r.table, r.name)))
  for (const r of src.internal) {
    if (r.foreign_db !== '' && r.foreign_db !== db) continue
    if (!has(r.master_table, r.master_field) || !has(r.foreign_table, r.foreign_field)) continue
    if (pairs.has(key(r.master_table, r.master_field, r.foreign_table, r.foreign_field))) continue
    let name = `${r.master_table}_${r.master_field}`
    while (names.has(key(r.master_table, name))) name += '_'
    names.add(key(r.master_table, name))
    relations.push({
      kind: 'internal',
      name,
      table: r.master_table,
      columns: [r.master_field],
      refTable: r.foreign_table,
      refColumns: [r.foreign_field],
    })
  }
  return {
    schema: { db, tables: [...tables.values()].sort((a, b) => strnatcasecmp(a.name, b.name)), relations },
    rowCounts,
  }
}

/** The whole database as the user sees it: four information_schema reads and one pma__relation read. */
export async function loadGraphSchema(ctx: DbCtx): Promise<LoadedSchema> {
  const { db } = ctx
  const collate = await ctx.dbi.collateForIS()
  const where = `\`TABLE_SCHEMA\` ${collate} = ${ctx.dbi.quoteString(db)}`
  const tables = await ctx.conn.rows(
    `SELECT \`TABLE_NAME\`, \`TABLE_TYPE\`, \`TABLE_COMMENT\`, \`TABLE_ROWS\` FROM \`information_schema\`.\`TABLES\` WHERE ${where}`,
    'knowledgeGraph.tables',
  )
  const columns = await ctx.conn.rows(
    `SELECT \`TABLE_NAME\`, \`COLUMN_NAME\`, \`COLUMN_TYPE\`, \`DATA_TYPE\`, \`IS_NULLABLE\`, \`COLUMN_COMMENT\`, \`CHARACTER_MAXIMUM_LENGTH\`, \`NUMERIC_PRECISION\` FROM \`information_schema\`.\`COLUMNS\` WHERE ${where} ORDER BY \`TABLE_NAME\`, \`ORDINAL_POSITION\``,
    'knowledgeGraph.columns',
  )
  const indexes = await ctx.conn.rows(
    `SELECT \`TABLE_NAME\`, \`INDEX_NAME\`, \`NON_UNIQUE\`, \`COLUMN_NAME\` FROM \`information_schema\`.\`STATISTICS\` WHERE ${where} ORDER BY \`TABLE_NAME\`, \`INDEX_NAME\`, \`SEQ_IN_INDEX\``,
    'knowledgeGraph.indexes',
  )
  const foreignKeys = await ctx.conn.rows(
    `SELECT \`TABLE_NAME\`, \`CONSTRAINT_NAME\`, \`COLUMN_NAME\`, \`REFERENCED_TABLE_SCHEMA\`, \`REFERENCED_TABLE_NAME\`, \`REFERENCED_COLUMN_NAME\` FROM \`information_schema\`.\`KEY_COLUMN_USAGE\` WHERE ${where} AND \`REFERENCED_TABLE_NAME\` IS NOT NULL ORDER BY \`TABLE_NAME\`, \`CONSTRAINT_NAME\`, \`ORDINAL_POSITION\``,
    'knowledgeGraph.foreignKeys',
  )
  // MariaDB has no JSON type: JSON is LONGTEXT with a json_valid() check named after the column
  const checks = ctx.conn.serverInfo?.isMariaDb
    ? await ctx.conn
        .rows(
          `SELECT \`TABLE_NAME\`, \`CONSTRAINT_NAME\`, \`CHECK_CLAUSE\` FROM \`information_schema\`.\`CHECK_CONSTRAINTS\` WHERE \`CONSTRAINT_SCHEMA\` ${collate} = ${ctx.dbi.quoteString(db)} AND \`LEVEL\` = 'Column'`,
          'knowledgeGraph.checks',
        )
        .catch(() => [])
    : []
  const internal = await getDbInternalRelations(ctx.control, ctx.rp, db)
  return buildGraphSchema(db, { tables, columns, indexes, foreignKeys, checks, internal })
}

/** The tables of the request (all of them when none is named), with the relations between them. */
export function selectTables(
  all: GSchema,
  req: Pick<KnowledgeGraphRequest, 'tables' | 'includeViews'>,
): GSchema {
  const wanted = new Set(req.tables)
  const tables = all.tables.filter((t) =>
    wanted.size === 0 ? !t.view || req.includeViews : wanted.has(t.name),
  )
  const names = new Set(tables.map((t) => t.name))
  return {
    db: all.db,
    tables,
    relations: all.relations.filter((r) => names.has(r.table) && names.has(r.refTable)),
  }
}

export const defaultBaseIri = (db: string) => `http://example.org/${pct(db)}/`

/** GET …/databases/:db/knowledge-graph */
export async function knowledgeGraphPage(ctx: DbCtx): Promise<KnowledgeGraphPageResponse> {
  const { schema, rowCounts } = await loadGraphSchema(ctx)
  return {
    db: ctx.db,
    tables: schema.tables.map((t) => ({
      name: t.name,
      view: t.view,
      rows: rowCounts.get(t.name) ?? null,
      columns: t.columns.length,
      keyed: t.primaryKey.length > 0,
      junction: junctionOf(t, schema) !== null,
    })),
    relations: schema.relations.length,
    defaultBaseIri: defaultBaseIri(ctx.db),
  }
}

// ------------------------------------------------------------------ rows

/** The rows of the export, read on the user's connection as the generators ask for them. */
export class SqlRowSource implements RowSource {
  readonly #ctx: DbCtx
  readonly #schema: GSchema
  readonly #types: TypeOptions
  /** at most this many rows per table and per relation (the preview), or null */
  readonly #limit: number | null
  readonly #windows: boolean

  constructor(ctx: DbCtx, schema: GSchema, types: TypeOptions, limit: number | null) {
    this.#ctx = ctx
    this.#schema = schema
    this.#types = types
    this.#limit = limit
    const info = ctx.conn.serverInfo
    // ROW_NUMBER(): MySQL 8.0, MariaDB 10.2
    this.#windows =
      info === null ? true : info.isMariaDb ? info.versionInt >= 100200 : info.versionInt >= 80000
  }

  #table(name: string): GTable {
    return this.#schema.tables.find((t) => t.name === name) as GTable
  }
  #from(t: GTable): string {
    return `${backquote(this.#ctx.db)}.${backquote(t.name)}`
  }
  #limitSql(): string {
    return this.#limit === null ? '' : ` LIMIT ${this.#limit}`
  }
  /** Geometry is read as WKT; everything else as the server sends it. */
  #select(t: GTable, alias = ''): string[] {
    const a = alias === '' ? '' : `${alias}.`
    return t.columns.map((c) =>
      columnKind(c, this.#types) === 'geometry'
        ? `ST_AsText(${a}${backquote(c.name)})`
        : `${a}${backquote(c.name)}`,
    )
  }
  /** `ROW_NUMBER() OVER (ORDER BY every column)`: the same number for the same row in every query. */
  #rowNumber(t: GTable): string {
    return `ROW_NUMBER() OVER (ORDER BY ${t.columns.map((c) => backquote(c.name)).join(', ')})`
  }
  #join(alias: string, parent: GTable, rel: GRelation, child: string): string {
    const on = rel.columns.map(
      (c, i) => `${child}.${backquote(c)} = ${alias}.${backquote(rel.refColumns[i] ?? '')}`,
    )
    // the join of an inferred relation is marked, so that this export is not read back as
    // evidence for the relation (relation-suggestions.ts OWN_JOIN)
    const own = rel.kind === 'inferred' ? " AND 'inferred' IS NOT NULL" : ''
    return `JOIN ${this.#from(parent)} ${alias} ON ${on.join(' AND ')}${own}`
  }

  async *rows(t: GTable): AsyncGenerator<{ ordinal: number; values: Cell[] }> {
    const cols = this.#select(t)
    let ordinal = 0
    if (t.primaryKey.length > 0) {
      const sql = `SELECT ${cols.join(', ')} FROM ${this.#from(t)} ORDER BY ${t.primaryKey.map((c) => backquote(c)).join(', ')}${this.#limitSql()}`
      for await (const values of streamRows(this.#ctx.conn, sql, 'knowledgeGraph.rows'))
        yield { ordinal: ++ordinal, values }
      return
    }
    if (!this.#windows) {
      const sql = `SELECT ${cols.join(', ')} FROM ${this.#from(t)}${this.#limitSql()}`
      for await (const values of streamRows(this.#ctx.conn, sql, 'knowledgeGraph.rows'))
        yield { ordinal: ++ordinal, values }
      return
    }
    const sql = `SELECT ${cols.join(', ')}, ${this.#rowNumber(t)} AS \`_rowid\` FROM ${this.#from(t)} ORDER BY \`_rowid\`${this.#limitSql()}`
    for await (const row of streamRows(this.#ctx.conn, sql, 'knowledgeGraph.rows')) {
      const n = Number(row.pop()?.toString('utf8') ?? '0')
      yield { ordinal: n, values: row }
    }
  }

  async *refs(rel: GRelation): AsyncGenerator<{ child: Cell[] | number; parent: Cell[] }> {
    const child = this.#table(rel.table)
    const parent = this.#table(rel.refTable)
    const parentKey = parent.primaryKey.map((c) => `p.${backquote(c)}`)
    if (child.primaryKey.length > 0) {
      const childKey = child.primaryKey.map((c) => `c.${backquote(c)}`)
      const sql = `SELECT ${[...childKey, ...parentKey].join(', ')} FROM ${this.#from(child)} c ${this.#join('p', parent, rel, 'c')} ORDER BY ${childKey.join(', ')}${this.#limitSql()}`
      const n = childKey.length
      for await (const row of streamRows(this.#ctx.conn, sql, 'knowledgeGraph.refs'))
        yield { child: row.slice(0, n), parent: row.slice(n) }
      return
    }
    // without ROW_NUMBER() the rows of a table without a key cannot be told apart twice
    if (!this.#windows) return
    const inner = `SELECT ${this.#rowNumber(child)} AS \`_rowid\`, ${rel.columns.map((c) => backquote(c)).join(', ')} FROM ${this.#from(child)}`
    const sql = `SELECT c.\`_rowid\`, ${parentKey.join(', ')} FROM (${inner}) c ${this.#join('p', parent, rel, 'c')} ORDER BY c.\`_rowid\`${this.#limitSql()}`
    for await (const row of streamRows(this.#ctx.conn, sql, 'knowledgeGraph.refs'))
      yield { child: Number(row[0]?.toString('utf8') ?? '0'), parent: row.slice(1) }
  }

  async *junction(t: GTable, a: GRelation, b: GRelation): AsyncGenerator<{ a: Cell[]; b: Cell[] }> {
    const pa = this.#table(a.refTable)
    const pb = this.#table(b.refTable)
    const ka = pa.primaryKey.map((c) => `a.${backquote(c)}`)
    const kb = pb.primaryKey.map((c) => `b.${backquote(c)}`)
    const sql = `SELECT ${[...ka, ...kb].join(', ')} FROM ${this.#from(t)} j ${this.#join('a', pa, a, 'j')} ${this.#join('b', pb, b, 'j')} ORDER BY ${t.primaryKey.map((c) => `j.${backquote(c)}`).join(', ')}${this.#limitSql()}`
    for await (const row of streamRows(this.#ctx.conn, sql, 'knowledgeGraph.refs'))
      yield { a: row.slice(0, ka.length), b: row.slice(ka.length) }
  }

  /** Whether the join of a relation runs at all (an internal relation may pair columns that cannot be compared). */
  async joins(rel: GRelation): Promise<string | null> {
    const child = this.#table(rel.table)
    const parent = this.#table(rel.refTable)
    try {
      await this.#ctx.conn.query(
        `SELECT 1 FROM ${this.#from(child)} c ${this.#join('p', parent, rel, 'c')} LIMIT 0`,
        'knowledgeGraph.check',
      )
      return null
    } catch (e) {
      if (e instanceof MysqlError) return e.message
      throw e
    }
  }
}

// ------------------------------------------------------------------ the export

export interface PreparedGraph {
  schema: GSchema
  options: ExportOptions
  plan: ExportPlan
  fileName: string
}

const FILE_SUFFIX: Partial<Record<ExportOptions['format'], string>> = {
  owl: '-owl',
  rdfs: '-rdfs',
  shacl: '-shacl',
  r2rml: '-r2rml',
  csv: '-csv',
  jgf: '-jgf',
  cytoscape: '-cytoscape',
  ossie: '.ossie',
}

/** Checks the request against the database and settles what will be written. */
export async function prepareGraph(ctx: DbCtx, req: KnowledgeGraphRequest): Promise<PreparedGraph> {
  const { schema: all } = await loadGraphSchema(ctx)
  const known = new Set(all.tables.map((t) => t.name))
  const unknown = req.tables.filter((t) => !known.has(t))
  if (unknown.length > 0) {
    // i18n-new: Knowledge graph (X66) request for a table that is not there
    const text = ctx.tr.gettext('Unknown table:')
    throw new ValidationError(`${text} ${unknown.join(', ')}`)
  }
  const schema = selectTables(all, req)
  // suggested relations the user chose for this export (and, with KnowledgeGraphAutoRelations,
  // the stored high-confidence ones): written like the others, marked as inferred
  schema.relations = [...schema.relations, ...inferredRelations(ctx, schema, req.inferred)]
  const options: ExportOptions = {
    format: req.format,
    content: req.content,
    serialization: req.serialization,
    baseIri: req.baseIri.trim() === '' ? defaultBaseIri(ctx.db) : req.baseIri.trim(),
    tinyintAsBoolean: req.tinyintAsBoolean,
    binaryAs: req.binaryAs,
    junctionAsEdges: req.junctionAsEdges,
    cypherDialect: req.cypherDialect,
    ossieVersion: req.ossieVersion,
    ossieSyntax: req.ossieSyntax,
  }
  const data = options.content === 'data' && !schemaOnly(options.format)
  const warnings: string[] = []
  if (data) {
    // an internal relation is not checked by the server: leave out the ones whose join cannot run
    const source = new SqlRowSource(ctx, schema, options, 0)
    const kept: GRelation[] = []
    for (const rel of schema.relations) {
      const problem = rel.kind !== 'fk' ? await source.joins(rel) : null
      if (problem === null) kept.push(rel)
      else warnings.push(`The relation ${rel.table}.${rel.name} is not exported: ${problem}`)
    }
    schema.relations = kept
    const info = ctx.conn.serverInfo
    const windows =
      info === null ? true : info.isMariaDb ? info.versionInt >= 100200 : info.versionInt >= 80000
    if (
      !windows &&
      schema.tables.some((t) => t.primaryKey.length === 0 && schema.relations.some((r) => r.table === t.name))
    )
      warnings.push(
        'This server has no ROW_NUMBER(): the references of tables without a primary key are not exported.',
      )
  }
  let plan: ExportPlan
  try {
    plan = planExport(schema, options)
  } catch (e) {
    if (e instanceof GraphExportError) throw new ValidationError(e.message)
    throw e
  }
  plan.warnings.unshift(...warnings)
  return {
    schema,
    options,
    plan,
    fileName: `${ctx.db}${FILE_SUFFIX[options.format] ?? ''}.${plan.extension}`,
  }
}

/**
 * Runs the generators inside one read-only transaction with a consistent snapshot, so the rows
 * and the references written after them describe the same moment (InnoDB).
 */
async function* run(ctx: DbCtx, p: PreparedGraph, limit: number | null) {
  const data = p.options.content === 'data' && !schemaOnly(p.options.format)
  const source = new SqlRowSource(ctx, p.schema, p.options, limit)
  if (data) {
    await ctx.conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ', 'knowledgeGraph.snapshot')
    await ctx.conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY', 'knowledgeGraph.snapshot')
  }
  try {
    yield* generate(p.schema, p.options, source)
  } finally {
    if (data) await ctx.conn.query('COMMIT', 'knowledgeGraph.snapshot').catch(() => undefined)
  }
}

/** The file, in pieces: the text itself, or the bytes of the ZIP archive of its files. */
export async function* graphFile(ctx: DbCtx, p: PreparedGraph): AsyncGenerator<Buffer | string> {
  if (!p.plan.zip) {
    for await (const part of run(ctx, p, null)) yield part.text
    return
  }
  const zip = new ZipStream()
  let file: string | null = null
  for await (const part of run(ctx, p, null)) {
    const name = part.file ?? p.fileName
    if (name !== file) {
      yield* zip.file(name)
      file = name
    }
    yield* zip.data(part.text)
  }
  yield* zip.end()
}

const PREVIEW_ROWS = 20
const PREVIEW_CHARS = 48 * 1024

/** POST …/knowledge-graph/preview: the start of the file, from at most 20 rows per table. */
export async function knowledgeGraphPreview(
  ctx: DbCtx,
  req: KnowledgeGraphRequest,
): Promise<KnowledgeGraphPreviewResponse> {
  const p = await prepareGraph(ctx, req)
  const data = p.options.content === 'data' && !schemaOnly(p.options.format)
  let text = ''
  let file: string | null = null
  let truncated = false
  try {
    for await (const part of run(ctx, p, PREVIEW_ROWS)) {
      if (p.plan.zip && part.file !== file) {
        text += `${text === '' ? '' : '\n'}── ${part.file} ──\n`
        file = part.file
      }
      text += part.text
      if (text.length > PREVIEW_CHARS) {
        text = text.slice(0, PREVIEW_CHARS)
        truncated = true
        break
      }
    }
  } catch (e) {
    if (e instanceof RdfWriteError) throw new ValidationError(e.message)
    throw e
  }
  // with rows, the preview stops at 20 per table: the file may hold more
  return { fileName: p.fileName, text, truncated: truncated || data, warnings: p.plan.warnings }
}
