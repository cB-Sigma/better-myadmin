import {
  type Cell,
  type GRelation,
  type GSchema,
  type GTable,
  type TypeOptions,
  usableRelations,
} from './model.ts'
import { CsvSink } from './pg/csv.ts'
import { type CypherDialect, CypherSink } from './pg/cypher.ts'
import { schemaDot } from './pg/dot.ts'
import { CytoscapeSink, JgfSink } from './pg/json.ts'
import {
  type DataTable,
  type PgSink,
  type PgValue,
  dataPlan,
  keyValues,
  nodeId,
  propertyValue,
  schemaGraph,
} from './pg/model.ts'
import { GexfSink, GraphMlSink } from './pg/xml.ts'
import {
  type RdfOptions,
  RowNamer,
  baseIriProblem,
  columnIri,
  r2rmlTriples,
  refIri,
  rowTriples,
  shaclTriples,
  vocabularyTriples,
} from './rdf/mapping.ts'
import { SERIALIZATIONS, type Serialization, createRdfWriter, splitQName } from './rdf/writers.ts'
import {
  type OssieSyntax,
  type OssieVersion,
  ossieNameClashes,
  ossieRelations,
  ossieText,
} from './semantic/ossie.ts'

export * from './model.ts'
export * from './pg/model.ts'
export * from './rdf/mapping.ts'
export * from './rdf/terms.ts'
export * from './rdf/writers.ts'
export { type CypherDialect, CypherSink, cypherName, cypherString } from './pg/cypher.ts'
export { CsvSink } from './pg/csv.ts'
export { schemaDot } from './pg/dot.ts'
export { CytoscapeSink, JgfSink } from './pg/json.ts'
export { GexfSink, GraphMlSink } from './pg/xml.ts'
export { ZipStream } from './zip.ts'
export * from './semantic/ossie.ts'
export { type YamlValue, toYaml, yamlString } from './semantic/yaml.ts'
export * from './infer/extract.ts'
export * from './infer/names.ts'
export * from './infer/infer.ts'

/**
 * Knowledge graph export: a database as an ontology or a knowledge graph, in the RDF family (an
 * OWL or RDFS vocabulary with the rows as triples of the W3C Direct Mapping, SHACL shapes, an
 * R2RML mapping), as a property graph (Cypher, GraphML, GEXF, CSV for bulk import, JSON, DOT), or
 * as an Apache Ossie semantic model (formerly OSI).
 */
export const RDF_FORMATS = ['owl', 'rdfs', 'shacl', 'r2rml'] as const
export const GRAPH_FORMATS = ['cypher', 'graphml', 'gexf', 'csv', 'jgf', 'cytoscape', 'dot'] as const
export const SEMANTIC_FORMATS = ['ossie'] as const
export type RdfFormat = (typeof RDF_FORMATS)[number]
export type GraphFormat = (typeof GRAPH_FORMATS)[number]
export type SemanticFormat = (typeof SEMANTIC_FORMATS)[number]
export type Format = RdfFormat | GraphFormat | SemanticFormat

export interface ExportOptions extends TypeOptions {
  format: Format
  /** `schema`: the ontology / graph schema; `data`: the rows too (owl, rdfs and the graph formats but dot) */
  content: 'schema' | 'data'
  serialization: Serialization
  baseIri: string
  junctionAsEdges: boolean
  cypherDialect: CypherDialect
  /** the Ossie semantic model: the version of the specification and JSON or YAML */
  ossieVersion: OssieVersion
  ossieSyntax: OssieSyntax
}

export const isRdfFormat = (f: Format): f is RdfFormat => (RDF_FORMATS as readonly string[]).includes(f)
/** The formats that describe the schema only, whatever `content` says. */
export const schemaOnly = (f: Format) => f === 'shacl' || f === 'r2rml' || f === 'dot' || f === 'ossie'

/** A request the export cannot serve; the message is for the user. */
export class GraphExportError extends Error {}

export interface ExportPlan {
  /** the extension of the file */
  extension: string
  mimeType: string
  /** several files in one ZIP archive */
  zip: boolean
  /** what the export leaves out or approximates */
  warnings: string[]
}

const GRAPH_FILES: Record<GraphFormat, { ext: string; mime: string }> = {
  cypher: { ext: 'cypher', mime: 'application/x-cypher-query' },
  graphml: { ext: 'graphml', mime: 'application/graphml+xml' },
  gexf: { ext: 'gexf', mime: 'application/gexf+xml' },
  csv: { ext: 'zip', mime: 'application/zip' },
  jgf: { ext: 'json', mime: 'application/json' },
  cytoscape: { ext: 'json', mime: 'application/json' },
  dot: { ext: 'dot', mime: 'text/vnd.graphviz' },
}

const rdfOptions = (o: ExportOptions): RdfOptions => ({
  baseIri: o.baseIri,
  tinyintAsBoolean: o.tinyintAsBoolean,
  binaryAs: o.binaryAs,
})

/** Checks the request against the schema and says what the file will be. */
export function planExport(schema: GSchema, o: ExportOptions): ExportPlan {
  if (schema.tables.length === 0) throw new GraphExportError('No tables selected.')
  const data = o.content === 'data' && !schemaOnly(o.format)
  const warnings: string[] = []
  if (o.format === 'ossie') {
    const warnings: string[] = []
    for (const r of ossieRelations(schema))
      if (r.skipped !== null)
        warnings.push(`The relation ${r.rel.table}.${r.rel.name} is not exported: ${r.skipped}.`)
    for (const g of ossieNameClashes(schema))
      warnings.push(`Ossie names do not tell upper case from lower case: ${g.join(', ')} are one name.`)
    return o.ossieSyntax === 'json'
      ? { extension: 'json', mimeType: 'application/json', zip: false, warnings }
      : { extension: 'yaml', mimeType: 'application/yaml', zip: false, warnings }
  }
  const keyless = schema.tables.filter((t) => t.primaryKey.length === 0).map((t) => t.name)
  const skipped = usableRelations(schema).filter((u) => u.skipped !== null)
  if (isRdfFormat(o.format)) {
    const problem = baseIriProblem(o.baseIri)
    if (problem !== null) throw new GraphExportError(problem)
    if (o.serialization === 'rdfxml' && (o.format === 'owl' || o.format === 'rdfs')) {
      const ro = rdfOptions(o)
      const bad: string[] = []
      for (const t of schema.tables) {
        for (const c of t.columns)
          if (splitQName(columnIri(ro, t.name, c.name)) === null) bad.push(`${t.name}.${c.name}`)
      }
      for (const r of schema.relations)
        if (splitQName(refIri(ro, r)) === null) bad.push(`${r.table}.${r.name}`)
      if (bad.length > 0)
        throw new GraphExportError(
          `RDF/XML cannot name these as properties (a property name must end with a letter or an underscore followed by letters, digits, '-', '.' or '_'): ${bad.join(', ')}. Choose another serialization.`,
        )
    }
    if (data && keyless.length > 0)
      warnings.push(`Rows of tables without a primary key are blank nodes: ${keyless.join(', ')}.`)
    if (o.format !== 'owl' && o.format !== 'rdfs' ? skipped.length > 0 : data && skipped.length > 0) {
      for (const s of skipped)
        warnings.push(`The relation ${s.rel.table}.${s.rel.name} links no rows: ${s.skipped}.`)
    }
    const s = SERIALIZATIONS[o.serialization]
    return { extension: s.ext, mimeType: s.mime, zip: false, warnings }
  }
  if (o.format === 'dot' && o.content === 'data') warnings.push('DOT draws the schema only.')
  if (data) {
    const plan = dataPlan(schema, o)
    for (const s of plan.skipped)
      warnings.push(`The relation ${s.rel.table}.${s.rel.name} is not exported: ${s.reason}.`)
    if (keyless.length > 0)
      warnings.push(
        `Rows of tables without a primary key get a generated ${'_rowid'} property: ${keyless.join(', ')}.`,
      )
    if (plan.junctions.length > 0)
      warnings.push(
        `Junction tables are written as edges: ${plan.junctions.map((j) => j.table.name).join(', ')}.`,
      )
  }
  const f = GRAPH_FILES[o.format]
  return { extension: f.ext, mimeType: f.mime, zip: o.format === 'csv', warnings }
}

/** Where the rows come from. Implemented by the server on the user's connection; faked in tests. */
export interface RowSource {
  /**
   * The rows of a table, values in column order (geometry as WKT). `ordinal` numbers the rows of a
   * table without a primary key from 1, in an order `refs` repeats.
   */
  rows(table: GTable): AsyncIterable<{ ordinal: number; values: Cell[] }>
  /**
   * The rows of `rel.table` whose referenced row exists: the child's primary key values (or its
   * ordinal when the table has no primary key) and the parent's primary key values.
   */
  refs(rel: GRelation): AsyncIterable<{ child: Cell[] | number; parent: Cell[] }>
  /** The rows of a junction table whose two referenced rows exist: both parents' primary key values. */
  junction(table: GTable, a: GRelation, b: GRelation): AsyncIterable<{ a: Cell[]; b: Cell[] }>
}

/** A piece of the export: `file` names the archive entry it belongs to (null: the single file). */
export interface Part {
  file: string | null
  text: string
}

const CHUNK = 64 * 1024

/** Generates the export. `source` is read only when the rows are written. */
export async function* generate(schema: GSchema, o: ExportOptions, source: RowSource): AsyncGenerator<Part> {
  planExport(schema, o)
  const data = o.content === 'data' && !schemaOnly(o.format)
  let buf = ''
  let file: string | null = null
  function* push(text: string, f: string | null = null): Generator<Part> {
    if (f !== file) {
      if (buf !== '') yield { file, text: buf }
      buf = ''
      file = f
    }
    buf += text
    if (buf.length >= CHUNK) {
      yield { file, text: buf }
      buf = ''
    }
  }

  if (isRdfFormat(o.format)) {
    const ro = rdfOptions(o)
    const prefixes = {
      owl: ['rdf', 'rdfs', 'owl', 'xsd', 'geo'],
      rdfs: ['rdf', 'rdfs', 'xsd', 'geo'],
      shacl: ['rdf', 'rdfs', 'sh', 'xsd', 'geo'],
      r2rml: ['rdf', 'rr', 'xsd', 'geo'],
    } as const
    const w = createRdfWriter(o.serialization, [...prefixes[o.format]])
    yield* push(w.begin())
    if (o.format === 'shacl') for (const t of shaclTriples(schema, ro)) yield* push(w.write(t))
    else if (o.format === 'r2rml') for (const t of r2rmlTriples(schema, ro)) yield* push(w.write(t))
    else {
      for (const t of vocabularyTriples(schema, ro, o.format)) yield* push(w.write(t))
      if (data) {
        const namer = new RowNamer(schema, ro)
        const byName = new Map(schema.tables.map((t) => [t.name, t]))
        const node = (t: GTable, key: Cell[] | number) =>
          typeof key === 'number' ? namer.blank(t, key) : namer.keyed(t, key)
        for (const table of schema.tables) {
          const pk = table.primaryKey.map((name) => table.columns.findIndex((c) => c.name === name))
          for await (const row of source.rows(table)) {
            const s =
              pk.length === 0
                ? namer.blank(table, row.ordinal)
                : namer.keyed(
                    table,
                    pk.map((i) => row.values[i] ?? null),
                  )
            yield* push(w.write(rowTriples(table, s, row.values, ro)))
          }
        }
        for (const { rel, skipped } of usableRelations(schema)) {
          if (skipped !== null) continue
          const child = byName.get(rel.table) as GTable
          const parent = byName.get(rel.refTable) as GTable
          const p = refIri(ro, rel)
          for await (const r of source.refs(rel))
            yield* push(w.write([{ s: node(child, r.child), p, o: node(parent, r.parent) }]))
        }
      }
    }
    yield* push(w.end())
    if (buf !== '') yield { file, text: buf }
    return
  }

  if (o.format === 'dot') {
    yield { file: null, text: schemaDot(schema) }
    return
  }
  if (o.format === 'ossie') {
    yield {
      file: null,
      text: ossieText(schema, {
        version: o.ossieVersion,
        syntax: o.ossieSyntax,
        tinyintAsBoolean: o.tinyintAsBoolean,
      }),
    }
    return
  }

  const sink: PgSink =
    o.format === 'cypher'
      ? new CypherSink(o.cypherDialect)
      : o.format === 'graphml'
        ? new GraphMlSink()
        : o.format === 'gexf'
          ? new GexfSink()
          : o.format === 'csv'
            ? new CsvSink()
            : o.format === 'jgf'
              ? new JgfSink()
              : new CytoscapeSink()
  // a sink of several files names the file after it has written: read `file` after each call
  function* out(text: string): Generator<Part> {
    yield* push(text, sink.file)
  }

  if (!data) {
    const g = schemaGraph(schema)
    yield* out(sink.begin(g.model))
    for (const n of g.nodes) yield* out(sink.node(n.type, n.id, n.values))
    for (const e of g.edges) yield* out(sink.edge(e.type, e.from, e.to, e.values))
    yield* out(sink.end())
    if (buf !== '') yield { file, text: buf }
    return
  }

  const plan = dataPlan(schema, o)
  const byName = new Map<string, DataTable>(plan.tables.map((t) => [t.table.name, t]))
  yield* out(sink.begin(plan.model))
  for (const t of plan.tables) {
    if (t.junction !== null) continue
    const cols = t.table.columns
    const types = t.node.properties
    const pk = t.table.primaryKey.map((name) => cols.findIndex((c) => c.name === name))
    for await (const row of source.rows(t.table)) {
      const values: PgValue[] = cols.map((c, i) =>
        propertyValue(c, types[i]?.type ?? 'string', row.values[i] ?? null, o),
      )
      let key: Cell[] | number
      if (pk.length === 0) {
        key = row.ordinal
        values.push({ type: 'long', text: String(row.ordinal) })
      } else key = pk.map((i) => row.values[i] ?? null)
      yield* out(sink.node(t.node, nodeId(t.table, key, o), values))
    }
  }
  const end = (t: DataTable, key: Cell[] | number) => ({
    id: nodeId(t.table, key, o),
    key: keyValues(t, key, o),
  })
  for (const { rel, edge } of plan.edges) {
    const child = byName.get(rel.table) as DataTable
    const parent = byName.get(rel.refTable) as DataTable
    for await (const r of source.refs(rel))
      yield* out(
        sink.edge(
          edge,
          end(child, r.child),
          end(parent, r.parent),
          edge.properties.length > 0 ? [{ type: 'boolean', text: 'true' }] : [],
        ),
      )
  }
  for (const j of plan.junctions) {
    const a = byName.get(j.a.refTable) as DataTable
    const b = byName.get(j.b.refTable) as DataTable
    for await (const r of source.junction(j.table, j.a, j.b))
      yield* out(sink.edge(j.edge, end(a, r.a), end(b, r.b), []))
  }
  yield* out(sink.end())
  if (buf !== '') yield { file, text: buf }
}
