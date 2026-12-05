import {
  type Cell,
  type GColumn,
  type GRelation,
  type GSchema,
  type GTable,
  type TypeOptions,
  type TypedValue,
  columnKind,
  isUnsigned,
  junctionOf,
  keyText,
  pct,
  typedValue,
  usableRelations,
} from '../model.ts'

/**
 * The property-graph view of a database: a node per row labelled with its table, an edge per
 * reference, the columns as properties. The schema-only export writes the same shapes for the
 * tables themselves (Table and Column nodes, HAS_COLUMN and REFERENCES edges).
 */
export type PgType = 'long' | 'double' | 'boolean' | 'string' | 'date' | 'datetime' | 'time'

export interface PgProperty {
  name: string
  type: PgType
}

export interface PgNodeType {
  label: string
  properties: PgProperty[]
  /** the properties that identify a node (`_rowid` for a table without a primary key) */
  key: string[]
}

export interface PgEdgeType {
  type: string
  from: PgNodeType
  to: PgNodeType
  properties: PgProperty[]
}

export interface PgModel {
  name: string
  nodeTypes: PgNodeType[]
  edgeTypes: PgEdgeType[]
}

/** A property value: null when the row has none (NULL). */
export type PgValue = { type: PgType; text: string } | null

/** One end of an edge: the node's id and the values of its key properties. */
export interface PgEnd {
  id: string
  key: PgValue[]
}

/** Writes one property-graph format; every method returns the text to append to `file`. */
export interface PgSink {
  /** the file the next text belongs to (formats of several files), else null */
  readonly file: string | null
  begin(model: PgModel): string
  node(type: PgNodeType, id: string, values: PgValue[]): string
  edge(type: PgEdgeType, from: PgEnd, to: PgEnd, values: PgValue[]): string
  end(): string
}

export const ROWID = '_rowid'

/** The static type of a column's property. */
export function propertyType(col: GColumn, opts: TypeOptions): PgType {
  switch (columnKind(col, opts)) {
    case 'int':
      return /^bigint/i.test(col.type) && isUnsigned(col) ? 'string' : 'long'
    case 'year':
      return 'long'
    case 'bit': {
      const m = /^bit\((\d+)\)/i.exec(col.type)
      return m !== null && Number(m[1]) <= 63 ? 'long' : 'string'
    }
    case 'bool':
      return 'boolean'
    case 'float':
      return 'double'
    case 'decimal':
      // a double holds 15 significant digits exactly; wider decimals stay text
      return col.precision !== null && col.precision <= 15 ? 'double' : 'string'
    case 'date':
      return 'date'
    case 'datetime':
      return 'datetime'
    case 'time':
      return 'time'
    default:
      return 'string'
  }
}

const FITS: Record<PgType, Array<TypedValue['kind']>> = {
  long: ['int', 'year'],
  double: ['float', 'decimal', 'int'],
  boolean: ['bool'],
  date: ['date'],
  datetime: ['datetime'],
  time: ['time'],
  string: [],
}

/**
 * The property value of a cell. A value that does not fit the column's type (a zero date, a TIME
 * beyond 24 hours) is carried as text: the formats with typed columns leave such a value out.
 */
export function propertyValue(col: GColumn, type: PgType, cell: Cell, opts: TypeOptions): PgValue {
  if (cell === null) return null
  const v = typedValue(col, cell, opts)
  if (type === 'string') return { type: 'string', text: v.text }
  return FITS[type].includes(v.kind) ? { type, text: v.text } : { type: 'string', text: v.text }
}

export interface DataTable {
  table: GTable
  node: PgNodeType
  /** written as edges, not nodes */
  junction: [GRelation, GRelation] | null
}

export interface DataPlan {
  model: PgModel
  tables: DataTable[]
  /** the references written as edges, with their edge type */
  edges: Array<{ rel: GRelation; edge: PgEdgeType }>
  junctions: Array<{ table: GTable; a: GRelation; b: GRelation; edge: PgEdgeType }>
  skipped: Array<{ rel: GRelation; reason: string }>
}

/** The node and edge types of the data export. */
export function dataPlan(schema: GSchema, opts: TypeOptions & { junctionAsEdges: boolean }): DataPlan {
  const tables: DataTable[] = schema.tables.map((table) => {
    const properties = table.columns.map((c) => ({ name: c.name, type: propertyType(c, opts) }))
    const keyless = table.primaryKey.length === 0
    if (keyless) properties.push({ name: ROWID, type: 'long' })
    return {
      table,
      node: { label: table.name, properties, key: keyless ? [ROWID] : table.primaryKey },
      junction: opts.junctionAsEdges ? junctionOf(table, schema) : null,
    }
  })
  const byName = new Map(tables.map((t) => [t.table.name, t]))
  const edges: DataPlan['edges'] = []
  const junctions: DataPlan['junctions'] = []
  const skipped: DataPlan['skipped'] = []
  const usable = new Map(usableRelations(schema).map((u) => [u.rel, u.skipped]))
  for (const t of tables) {
    if (t.junction === null) continue
    const [a, b] = t.junction
    const reason = usable.get(a) ?? usable.get(b) ?? null
    const from = byName.get(a.refTable)
    const to = byName.get(b.refTable)
    if (
      reason !== null ||
      from === undefined ||
      to === undefined ||
      from.junction !== null ||
      to.junction !== null
    ) {
      t.junction = null
      continue
    }
    junctions.push({
      table: t.table,
      a,
      b,
      edge: { type: t.table.name, from: from.node, to: to.node, properties: [] },
    })
  }
  for (const rel of schema.relations) {
    const child = byName.get(rel.table)
    const parent = byName.get(rel.refTable)
    if (child === undefined || parent === undefined) continue
    if (child.junction !== null) continue
    const reason = usable.get(rel) ?? null
    if (reason !== null) {
      skipped.push({ rel, reason })
      continue
    }
    edges.push({
      rel,
      edge: {
        type: rel.name,
        from: child.node,
        to: parent.node,
        // the edges of an inferred relation say so
        properties: rel.kind === 'inferred' ? [{ name: 'inferred', type: 'boolean' }] : [],
      },
    })
  }
  return {
    model: {
      name: schema.db,
      nodeTypes: tables.filter((t) => t.junction === null).map((t) => t.node),
      edgeTypes: [...edges.map((e) => e.edge), ...junctions.map((j) => j.edge)],
    },
    tables,
    edges,
    junctions,
    skipped,
  }
}

/** The id of a row's node: `<table>/<key values>`, or `<table>/_<n>` without a primary key. */
export function nodeId(table: GTable, key: Cell[] | number, opts: TypeOptions): string {
  if (typeof key === 'number') return `${pct(table.name)}/_${key}`
  const cols = table.primaryKey.map((name) => table.columns.find((c) => c.name === name) as GColumn)
  return `${pct(table.name)}/${cols.map((c, i) => pct(keyText(c, key[i] ?? null, opts))).join(';')}`
}

/** The values of a node's key properties, for the formats that match nodes by them. */
export function keyValues(t: DataTable, key: Cell[] | number, opts: TypeOptions): PgValue[] {
  if (typeof key === 'number') return [{ type: 'long', text: String(key) }]
  return t.table.primaryKey.map((name, i) => {
    const col = t.table.columns.find((c) => c.name === name) as GColumn
    const type = t.node.properties.find((p) => p.name === name)?.type ?? 'string'
    return propertyValue(col, type, key[i] ?? null, opts)
  })
}

// ------------------------------------------------------------------ the schema as a graph

const str = (text: string): PgValue => ({ type: 'string', text })

export interface SchemaGraph {
  model: PgModel
  nodes: Array<{ type: PgNodeType; id: string; values: PgValue[] }>
  edges: Array<{ type: PgEdgeType; from: PgEnd; to: PgEnd; values: PgValue[] }>
}

/** Table and Column nodes, HAS_COLUMN and REFERENCES edges. */
export function schemaGraph(schema: GSchema): SchemaGraph {
  const tableType: PgNodeType = {
    label: 'Table',
    key: ['name'],
    properties: [
      { name: 'name', type: 'string' },
      { name: 'kind', type: 'string' },
      { name: 'comment', type: 'string' },
      { name: 'primaryKey', type: 'string' },
    ],
  }
  const columnType: PgNodeType = {
    label: 'Column',
    key: ['id'],
    properties: [
      { name: 'id', type: 'string' },
      { name: 'table', type: 'string' },
      { name: 'name', type: 'string' },
      { name: 'position', type: 'long' },
      { name: 'type', type: 'string' },
      { name: 'nullable', type: 'boolean' },
      { name: 'key', type: 'string' },
      { name: 'comment', type: 'string' },
    ],
  }
  const hasColumn: PgEdgeType = { type: 'HAS_COLUMN', from: tableType, to: columnType, properties: [] }
  const references: PgEdgeType = {
    type: 'REFERENCES',
    from: tableType,
    to: tableType,
    properties: [
      { name: 'name', type: 'string' },
      { name: 'kind', type: 'string' },
      { name: 'columns', type: 'string' },
      { name: 'refColumns', type: 'string' },
    ],
  }
  const nodes: SchemaGraph['nodes'] = []
  const edges: SchemaGraph['edges'] = []
  const tableEnd = (name: string): PgEnd => ({ id: `table/${pct(name)}`, key: [str(name)] })
  for (const t of schema.tables) {
    nodes.push({
      type: tableType,
      id: tableEnd(t.name).id,
      values: [
        str(t.name),
        str(t.view ? 'view' : 'table'),
        t.comment === '' ? null : str(t.comment),
        t.primaryKey.length === 0 ? null : str(t.primaryKey.join(', ')),
      ],
    })
  }
  for (const t of schema.tables) {
    t.columns.forEach((c, i) => {
      const id = `${t.name}.${c.name}`
      const unique = t.uniqueKeys.some((k) => k.length === 1 && k[0] === c.name)
      nodes.push({
        type: columnType,
        id: `column/${pct(t.name)}/${pct(c.name)}`,
        values: [
          str(id),
          str(t.name),
          str(c.name),
          { type: 'long', text: String(i + 1) },
          str(c.type),
          { type: 'boolean', text: c.nullable ? 'true' : 'false' },
          t.primaryKey.includes(c.name) ? str('PRI') : unique ? str('UNI') : null,
          c.comment === '' ? null : str(c.comment),
        ],
      })
    })
  }
  for (const t of schema.tables) {
    for (const c of t.columns) {
      edges.push({
        type: hasColumn,
        from: tableEnd(t.name),
        to: { id: `column/${pct(t.name)}/${pct(c.name)}`, key: [str(`${t.name}.${c.name}`)] },
        values: [],
      })
    }
  }
  const names = new Set(schema.tables.map((t) => t.name))
  for (const r of schema.relations) {
    if (!names.has(r.table) || !names.has(r.refTable)) continue
    edges.push({
      type: references,
      from: tableEnd(r.table),
      to: tableEnd(r.refTable),
      values: [str(r.name), str(r.kind), str(r.columns.join(', ')), str(r.refColumns.join(', '))],
    })
  }
  return {
    model: { name: schema.db, nodeTypes: [tableType, columnType], edgeTypes: [hasColumn, references] },
    nodes,
    edges,
  }
}
