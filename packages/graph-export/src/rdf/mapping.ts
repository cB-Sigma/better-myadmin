import {
  type Cell,
  type ColumnKind,
  type GColumn,
  type GRelation,
  type GSchema,
  type GTable,
  type TypeOptions,
  type TypedValue,
  columnKind,
  enumValues,
  isUnsigned,
  keyText,
  pct,
  typedValue,
  usableRelations,
} from '../model.ts'
import { NS, RDF_TYPE, type Term, type Triple, bnode, iri, lit, rdfList } from './terms.ts'

/**
 * The RDF view of a database, after the W3C Direct Mapping of Relational Data to RDF
 * (https://www.w3.org/TR/rdb-direct-mapping/): the IRIs of tables, columns, references and rows,
 * the datatypes of column values, and the documents built on them (an OWL or RDFS vocabulary,
 * SHACL shapes, an R2RML mapping, the rows as triples).
 */
export interface RdfOptions extends TypeOptions {
  /** ends with `/`; every IRI of the export starts with it */
  baseIri: string
}

/** Why a base IRI cannot be used, or null. */
export function baseIriProblem(base: string): string | null {
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(base))
    return 'The base IRI must be absolute (for example http://example.org/shop/).'
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what an IRI may not hold
  if (/[\u0000- <>"{}|^`\\]/.test(base)) return 'The base IRI contains a character an IRI cannot hold.'
  if (!base.endsWith('/')) return 'The base IRI must end with a slash.'
  return null
}

export const tableIri = (o: RdfOptions, table: string) => `${o.baseIri}${pct(table)}`
export const columnIri = (o: RdfOptions, table: string, column: string) =>
  `${o.baseIri}${pct(table)}#${pct(column)}`
/** the rdfs:comment of the property of an inferred relation */
export const INFERRED_NOTE = 'Inferred relation: not declared as a foreign key in the database.'

export const refIri = (o: RdfOptions, rel: GRelation) =>
  `${o.baseIri}${pct(rel.table)}#ref-${rel.columns.map(pct).join(';')}`
/** shapes and triples maps live next to the data, outside its namespace */
const sibling = (o: RdfOptions, suffix: string) => `${o.baseIri.slice(0, -1)}-${suffix}/`
export const shapeIri = (o: RdfOptions, table: string) => `${sibling(o, 'shapes')}${pct(table)}`
export const mapIri = (o: RdfOptions, table: string) => `${sibling(o, 'mapping')}${pct(table)}`

const XSD: Record<TypedValue['kind'], string | undefined> = {
  int: `${NS.xsd}integer`,
  bool: `${NS.xsd}boolean`,
  decimal: `${NS.xsd}decimal`,
  float: `${NS.xsd}double`,
  date: `${NS.xsd}date`,
  datetime: `${NS.xsd}dateTime`,
  time: `${NS.xsd}time`,
  year: `${NS.xsd}gYear`,
  string: undefined,
  binary: undefined,
  json: `${NS.rdf}JSON`,
  geometry: `${NS.geo}wktLiteral`,
}

/** The datatype IRI of a column's values (undefined: xsd:string). */
export function columnDatatype(col: GColumn, o: RdfOptions): string | undefined {
  const kind: ColumnKind = columnKind(col, o)
  if (kind === 'binary') return o.binaryAs === 'hex' ? `${NS.xsd}hexBinary` : `${NS.xsd}base64Binary`
  if (kind === 'bit') return XSD.int
  if (kind === 'enum' || kind === 'set') return undefined
  return XSD[kind]
}

function literal(col: GColumn, cell: Buffer, o: RdfOptions): Term {
  const v = typedValue(col, cell, o)
  if (v.kind === 'binary') return lit(v.text, columnDatatype(col, o))
  return lit(v.text, XSD[v.kind])
}

const label = (text: string): Term => lit(text)

// ------------------------------------------------------------------ vocabulary (OWL / RDFS)

export type Vocabulary = 'owl' | 'rdfs'

/** The classes and properties of the schema: a class per table, a property per column and reference. */
export function* vocabularyTriples(schema: GSchema, o: RdfOptions, vocab: Vocabulary): Generator<Triple[]> {
  const owl = vocab === 'owl'
  let n = 0
  const fresh = () => `k${++n}`
  if (owl) {
    const onto = iri(o.baseIri)
    yield [
      { s: onto, p: RDF_TYPE, o: iri(`${NS.owl}Ontology`) },
      { s: onto, p: `${NS.rdfs}label`, o: label(schema.db) },
    ]
  }
  for (const table of schema.tables) {
    const cls = iri(tableIri(o, table.name))
    const out: Triple[] = [
      { s: cls, p: RDF_TYPE, o: iri(owl ? `${NS.owl}Class` : `${NS.rdfs}Class`) },
      { s: cls, p: `${NS.rdfs}label`, o: label(table.name) },
    ]
    if (table.comment !== '') out.push({ s: cls, p: `${NS.rdfs}comment`, o: label(table.comment) })
    if (owl) out.push({ s: cls, p: `${NS.rdfs}isDefinedBy`, o: iri(o.baseIri) })
    if (owl && table.primaryKey.length > 0) {
      const list: Triple[] = []
      const head = rdfList(
        table.primaryKey.map((c) => iri(columnIri(o, table.name, c))),
        fresh,
        list,
      )
      out.push({ s: cls, p: `${NS.owl}hasKey`, o: head })
      yield out
      yield list
    } else yield out

    for (const col of table.columns) {
      const prop = iri(columnIri(o, table.name, col.name))
      const t: Triple[] = [
        { s: prop, p: RDF_TYPE, o: iri(owl ? `${NS.owl}DatatypeProperty` : `${NS.rdf}Property`) },
      ]
      if (owl) t.push({ s: prop, p: RDF_TYPE, o: iri(`${NS.owl}FunctionalProperty`) })
      t.push(
        { s: prop, p: `${NS.rdfs}label`, o: label(col.name) },
        { s: prop, p: `${NS.rdfs}domain`, o: cls },
        { s: prop, p: `${NS.rdfs}range`, o: iri(columnDatatype(col, o) ?? `${NS.xsd}string`) },
      )
      if (col.comment !== '') t.push({ s: prop, p: `${NS.rdfs}comment`, o: label(col.comment) })
      yield t
    }
  }
  const tables = new Set(schema.tables.map((t) => t.name))
  for (const rel of schema.relations) {
    if (!tables.has(rel.table) || !tables.has(rel.refTable)) continue
    const prop = iri(refIri(o, rel))
    const t: Triple[] = [
      { s: prop, p: RDF_TYPE, o: iri(owl ? `${NS.owl}ObjectProperty` : `${NS.rdf}Property`) },
    ]
    if (owl) t.push({ s: prop, p: RDF_TYPE, o: iri(`${NS.owl}FunctionalProperty`) })
    t.push(
      { s: prop, p: `${NS.rdfs}label`, o: label(rel.name) },
      { s: prop, p: `${NS.rdfs}domain`, o: iri(tableIri(o, rel.table)) },
      { s: prop, p: `${NS.rdfs}range`, o: iri(tableIri(o, rel.refTable)) },
    )
    if (rel.kind === 'inferred') t.push({ s: prop, p: `${NS.rdfs}comment`, o: label(INFERRED_NOTE) })
    yield t
  }
}

// ------------------------------------------------------------------ SHACL

/** A node shape per table: what a row's node must look like. */
export function* shaclTriples(schema: GSchema, o: RdfOptions): Generator<Triple[]> {
  let n = 0
  const fresh = () => `s${++n}`
  const sh = (name: string) => `${NS.sh}${name}`
  const int = (v: number) => lit(String(v), `${NS.xsd}integer`)
  const usable = usableRelations(schema)
  for (const table of schema.tables) {
    const shape = iri(shapeIri(o, table.name))
    const head: Triple[] = [
      { s: shape, p: RDF_TYPE, o: iri(sh('NodeShape')) },
      { s: shape, p: sh('targetClass'), o: iri(tableIri(o, table.name)) },
      { s: shape, p: `${NS.rdfs}label`, o: label(table.name) },
    ]
    if (table.comment !== '') head.push({ s: shape, p: `${NS.rdfs}comment`, o: label(table.comment) })
    const props: Triple[][] = []
    for (const col of table.columns) {
      const p = bnode(fresh())
      head.push({ s: shape, p: sh('property'), o: p })
      const t: Triple[] = [
        { s: p, p: sh('path'), o: iri(columnIri(o, table.name, col.name)) },
        { s: p, p: sh('name'), o: label(col.name) },
      ]
      if (col.comment !== '') t.push({ s: p, p: sh('description'), o: label(col.comment) })
      t.push({ s: p, p: sh('datatype'), o: iri(columnDatatype(col, o) ?? `${NS.xsd}string`) })
      if (!col.nullable) t.push({ s: p, p: sh('minCount'), o: int(1) })
      t.push({ s: p, p: sh('maxCount'), o: int(1) })
      const kind = columnKind(col, o)
      if (kind === 'string' && col.maxLength !== null && col.maxLength > 0)
        t.push({ s: p, p: sh('maxLength'), o: int(col.maxLength) })
      if (kind === 'int' && isUnsigned(col)) t.push({ s: p, p: sh('minInclusive'), o: int(0) })
      const lists: Triple[] = []
      if (kind === 'enum') {
        // '' is what MySQL stores for a value outside the list (non-strict mode)
        const values = enumValues(col)
        t.push({
          s: p,
          p: sh('in'),
          o: rdfList(
            values.map((v) => lit(v)),
            fresh,
            lists,
          ),
        })
      }
      props.push(t, lists)
    }
    for (const { rel, skipped } of usable) {
      if (rel.table !== table.name || skipped !== null) continue
      const p = bnode(fresh())
      head.push({ s: shape, p: sh('property'), o: p })
      const t: Triple[] = [
        { s: p, p: sh('path'), o: iri(refIri(o, rel)) },
        { s: p, p: sh('name'), o: label(rel.name) },
        { s: p, p: sh('class'), o: iri(tableIri(o, rel.refTable)) },
        { s: p, p: sh('nodeKind'), o: iri(sh('IRI')) },
        { s: p, p: sh('maxCount'), o: int(1) },
      ]
      props.push(t)
    }
    yield head
    for (const t of props) if (t.length > 0) yield t
  }
}

// ------------------------------------------------------------------ R2RML

/**
 * A table or column name as R2RML wants it: an SQL identifier, delimited with double quotes when it
 * is not a regular one. (Processors turn the delimiters into the backticks MySQL expects.)
 */
const sqlName = (name: string) =>
  /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`
/** In a template, `{`, `}` and `\` of a column name are escaped with a backslash. */
const templateRef = (name: string) => `{${sqlName(name).replace(/[\\{}]/g, '\\$&')}}`

/** The row IRI template of a table (`base/T/id={id}`); the base and the names hold no brace. */
function subjectTemplate(o: RdfOptions, table: GTable): string {
  const key = table.primaryKey.map((c) => `${pct(c)}=${templateRef(c)}`).join(';')
  return `${tableIri(o, table.name)}/${key}`
}

/** A TriplesMap per table that yields the triples of the data export from the live database. */
export function* r2rmlTriples(schema: GSchema, o: RdfOptions): Generator<Triple[]> {
  let n = 0
  const fresh = () => `m${++n}`
  const rr = (name: string) => `${NS.rr}${name}`
  const usable = usableRelations(schema)
  for (const table of schema.tables) {
    const map = iri(mapIri(o, table.name))
    const logical = bnode(fresh())
    const subject = bnode(fresh())
    const head: Triple[] = [
      { s: map, p: RDF_TYPE, o: iri(rr('TriplesMap')) },
      { s: map, p: rr('logicalTable'), o: logical },
      { s: map, p: rr('subjectMap'), o: subject },
    ]
    const rest: Triple[][] = [[{ s: logical, p: rr('tableName'), o: lit(sqlName(table.name)) }]]
    const sm: Triple[] = []
    if (table.primaryKey.length > 0)
      sm.push({ s: subject, p: rr('template'), o: lit(subjectTemplate(o, table)) })
    else {
      // no key: a blank node per distinct row, named by all of its columns
      sm.push(
        { s: subject, p: rr('template'), o: lit(table.columns.map((c) => templateRef(c.name)).join('_')) },
        { s: subject, p: rr('termType'), o: iri(rr('BlankNode')) },
      )
    }
    sm.push({ s: subject, p: rr('class'), o: iri(tableIri(o, table.name)) })
    rest.push(sm)
    for (const col of table.columns) {
      const pom = bnode(fresh())
      const om = bnode(fresh())
      head.push({ s: map, p: rr('predicateObjectMap'), o: pom })
      const t: Triple[] = [
        { s: pom, p: rr('predicate'), o: iri(columnIri(o, table.name, col.name)) },
        { s: pom, p: rr('objectMap'), o: om },
      ]
      const t2: Triple[] = [{ s: om, p: rr('column'), o: lit(sqlName(col.name)) }]
      const dt = columnDatatype(col, o)
      if (dt !== undefined) t2.push({ s: om, p: rr('datatype'), o: iri(dt) })
      rest.push(t, t2)
    }
    for (const { rel, skipped } of usable) {
      if (rel.table !== table.name || skipped !== null) continue
      const pom = bnode(fresh())
      const om = bnode(fresh())
      head.push({ s: map, p: rr('predicateObjectMap'), o: pom })
      const t: Triple[] = [
        { s: pom, p: rr('predicate'), o: iri(refIri(o, rel)) },
        { s: pom, p: rr('objectMap'), o: om },
      ]
      const t2: Triple[] = [{ s: om, p: rr('parentTriplesMap'), o: iri(mapIri(o, rel.refTable)) }]
      const joins: Triple[][] = []
      rel.columns.forEach((c, i) => {
        const j = bnode(fresh())
        t2.push({ s: om, p: rr('joinCondition'), o: j })
        joins.push([
          { s: j, p: rr('child'), o: lit(sqlName(c)) },
          { s: j, p: rr('parent'), o: lit(sqlName(rel.refColumns[i] ?? '')) },
        ])
      })
      rest.push(t, t2, ...joins)
    }
    yield head
    yield* rest
  }
}

// ------------------------------------------------------------------ data

/** Names the nodes of a table's rows. */
export class RowNamer {
  readonly #o: RdfOptions
  readonly #tableIndex: Map<string, number>
  constructor(schema: GSchema, o: RdfOptions) {
    this.#o = o
    this.#tableIndex = new Map(schema.tables.map((t, i) => [t.name, i]))
  }

  /** The node of a row with a primary key, from the key values in key order. */
  keyed(table: GTable, key: Cell[]): Term {
    const cols = table.primaryKey.map((name) => table.columns.find((c) => c.name === name) as GColumn)
    const parts = cols.map((c, i) => `${pct(c.name)}=${pct(keyText(c, key[i] ?? null, this.#o))}`)
    return iri(`${tableIri(this.#o, table.name)}/${parts.join(';')}`)
  }

  /** The blank node of a row of a table without a primary key (`ordinal`: its number, from 1). */
  blank(table: GTable, ordinal: number): Term {
    return bnode(`r${this.#tableIndex.get(table.name) ?? 0}_${ordinal}`)
  }
}

/** The triples of one row: its class and a literal per non-NULL column. */
export function rowTriples(table: GTable, node: Term, values: Cell[], o: RdfOptions): Triple[] {
  const out: Triple[] = [{ s: node, p: RDF_TYPE, o: iri(tableIri(o, table.name)) }]
  table.columns.forEach((col, i) => {
    const cell = values[i] ?? null
    if (cell !== null) out.push({ s: node, p: columnIri(o, table.name, col.name), o: literal(col, cell, o) })
  })
  return out
}
