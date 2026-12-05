import {
  type GColumn,
  type GRelation,
  type GSchema,
  type TypeOptions,
  columnKind,
  isUniqueTarget,
} from '../model.ts'
import { INFERRED_NOTE } from '../rdf/mapping.ts'
import { type YamlValue, toYaml } from './yaml.ts'

/**
 * Apache Ossie (formerly Open Semantic Interchange, OSI) semantic model of a database: tables as
 * datasets, columns as fields, keys, and relations as relationships. https://github.com/apache/ossie
 *
 * Two versions of the core specification are written:
 * - `0.1.1`, the released one (2025-12-11): a `semantic_model` list, expressions per dialect;
 * - `0.3.0.dev0`, the draft in development as of apache/ossie 10eaa49 (2026-12-05): the model at the
 *   document root, `expression.sql`, `datatype`, `cardinality`. The draft changes without notice.
 *
 * A database schema holds no metrics, so the document has none: they are for the user to add.
 */
export const OSSIE_VERSIONS = ['0.1.1', '0.3.0.dev0'] as const
export type OssieVersion = (typeof OSSIE_VERSIONS)[number]
export const OSSIE_SYNTAXES = ['yaml', 'json'] as const
export type OssieSyntax = (typeof OSSIE_SYNTAXES)[number]

export interface OssieOptions extends Pick<TypeOptions, 'tinyintAsBoolean'> {
  version: OssieVersion
  syntax: OssieSyntax
}

/**
 * Words an expression cannot use as a bare column name: the keywords of the Ossie expression
 * grammar and the reserved words of standard SQL a column is likely to be called.
 */
const KEYWORDS = new Set(
  `ALL ALTER AND ANY AS ASC BETWEEN BOTH BY CASE CAST CHECK COLUMN CONSTRAINT CREATE CROSS CURRENT
  CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP CURRENT_USER DATE DAY DEFAULT DELETE DESC DISTINCT DROP
  ELSE END ESCAPE EXCEPT EXISTS EXTRACT FALSE FETCH FILTER FIRST FOLLOWING FOR FOREIGN FROM FULL GRANT
  GROUP HAVING HOUR ILIKE IN INNER INSERT INTERSECT INTERVAL INTO IS JOIN LAST LEADING LEFT LIKE LIMIT
  MINUTE MONTH NATURAL NOT NULL NULLS OFFSET ON ONLY OR ORDER OUTER OVER PARTITION POSITION PRECEDING
  PRIMARY RANGE REFERENCES RIGHT ROW ROWS SECOND SELECT SESSION_USER SET SOME TABLE THEN TIME TIMESTAMP
  TIMESTAMP_NTZ TO TRAILING TRUE TRY_CAST UNBOUNDED UNION UNIQUE UPDATE USER USING VALUES WHEN WHERE
  WINDOW WITH WITHIN YEAR`.split(/\s+/),
)

/**
 * A table or column name in an Ossie expression: a regular identifier as it is, anything else
 * between double quotes (the quote character of the Ossie expression language and of ANSI SQL).
 */
export const ossieName = (name: string): string =>
  /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !KEYWORDS.has(name.toUpperCase())
    ? name
    : `"${name.replace(/"/g, '""')}"`

type OssieType =
  | 'String'
  | 'Integer'
  | 'Decimal'
  | 'Float'
  | 'Boolean'
  | 'Date'
  | 'Time'
  | 'DateTime'
  | 'DateTimeTz'
  | 'Opaque'

/**
 * The logical data type of a column (0.3.0.dev0). TIMESTAMP is an instant (stored in UTC) and
 * DATETIME a civil date and time; BIT, binary, JSON and spatial types are outside the vocabulary.
 */
export function ossieType(col: GColumn, o: Pick<TypeOptions, 'tinyintAsBoolean'>): OssieType {
  switch (columnKind(col, { tinyintAsBoolean: o.tinyintAsBoolean, binaryAs: 'hex' })) {
    case 'int':
    case 'year':
      return 'Integer'
    case 'bool':
      return 'Boolean'
    case 'decimal':
      return 'Decimal'
    case 'float':
      return 'Float'
    case 'date':
      return 'Date'
    case 'datetime':
      return col.dataType.toLowerCase() === 'timestamp' ? 'DateTimeTz' : 'DateTime'
    case 'time':
      return 'Time'
    case 'string':
    case 'enum':
    case 'set':
      return 'String'
    default:
      return 'Opaque'
  }
}

const sameSet = (a: string[], b: string[]) =>
  a.length === b.length && [...a].sort().join('\0') === [...b].sort().join('\0')

export interface OssieRelation {
  rel: GRelation
  /** the name of the relationship in the document; null when the relation is left out */
  name: string | null
  /** why it is left out */
  skipped: string | null
}

/**
 * The relations a relationship can stand for, with their names. A relationship says that a row of
 * `from` matches at most one row of `to` (many-to-many is not supported), so the referenced columns
 * must be the primary key or a unique key. Names are unique in the model whatever their case: a
 * constraint name used twice (MariaDB allows it in two tables) gets its table in front.
 */
export function ossieRelations(schema: GSchema): OssieRelation[] {
  const byName = new Map(schema.tables.map((t) => [t.name, t]))
  const used = new Set<string>()
  return schema.relations.map((rel) => {
    const parent = byName.get(rel.refTable)
    if (!byName.has(rel.table) || parent === undefined)
      return { rel, name: null, skipped: 'a table of the relation is not in the export' }
    if (!isUniqueTarget(parent, rel.refColumns))
      return {
        rel,
        name: null,
        skipped: `${rel.refColumns.join(', ')} is not a unique key of ${parent.name}`,
      }
    let name = rel.name
    if (used.has(name.toLowerCase())) name = `${rel.table}_${rel.name}`
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${rel.table}_${rel.name}_${n}`
    used.add(name.toLowerCase())
    return { rel, name, skipped: null }
  })
}

/** Dataset names that differ only in case: Ossie resolves names without regard to case. */
export function ossieNameClashes(schema: GSchema): string[][] {
  const groups = new Map<string, string[]>()
  for (const t of schema.tables) {
    const k = t.name.toLowerCase()
    groups.set(k, [...(groups.get(k) ?? []), t.name])
  }
  return [...groups.values()].filter((g) => g.length > 1)
}

type Doc = { [key: string]: YamlValue }

/** The document as a plain value: what the JSON form holds and the YAML form reads back as. */
export function ossieDocument(schema: GSchema, o: OssieOptions): Doc {
  const draft = o.version === '0.3.0.dev0'
  const expression = (column: string): Doc =>
    draft
      ? { sql: ossieName(column) }
      : { dialects: [{ dialect: 'ANSI_SQL', expression: ossieName(column) }] }

  const datasets = schema.tables.map((t) => {
    const d: Doc = { name: t.name, source: `${ossieName(schema.db)}.${ossieName(t.name)}` }
    if (t.primaryKey.length > 0) d.primary_key = [...t.primaryKey]
    if (t.uniqueKeys.length > 0) d.unique_keys = t.uniqueKeys.map((k) => [...k])
    if (t.comment !== '') d.description = t.comment
    d.fields = t.columns.map((c) => {
      const f: Doc = { name: c.name, expression: expression(c.name) }
      const type = ossieType(c, o)
      // 0.1.1 has no data type: mark the columns that hold a date. The draft derives it from `datatype`.
      if (!draft && (type === 'Date' || type === 'DateTime' || type === 'DateTimeTz'))
        f.dimension = { is_time: true }
      if (c.comment !== '') f.description = c.comment
      if (draft) f.datatype = type
      return f
    })
    return d
  })

  const byName = new Map(schema.tables.map((t) => [t.name, t]))
  const relationships: Doc[] = []
  for (const { rel, name } of ossieRelations(schema)) {
    if (name === null) continue
    const r: Doc = {
      name,
      from: rel.table,
      to: rel.refTable,
      from_columns: [...rel.columns],
      to_columns: [...rel.refColumns],
    }
    const child = byName.get(rel.table)
    // each referenced row has at most one referencing row when the referencing columns are a key
    if (
      draft &&
      child !== undefined &&
      [child.primaryKey, ...child.uniqueKeys].some((k) => k.length > 0 && sameSet(k, rel.columns))
    )
      r.cardinality = 'OneToOne'
    // the specification's free-text context of a relationship says that this one is not declared
    if (rel.kind === 'inferred') r.ai_context = INFERRED_NOTE
    relationships.push(r)
  }

  const model: Doc = { name: schema.db, datasets }
  if (relationships.length > 0) model.relationships = relationships
  return draft ? { version: o.version, ...model } : { version: o.version, semantic_model: [model] }
}

/** The file: YAML with a short header, or JSON. */
export function ossieText(schema: GSchema, o: OssieOptions): string {
  const doc = ossieDocument(schema, o)
  if (o.syntax === 'json') return `${JSON.stringify(doc, null, 2)}\n`
  return toYaml(doc, [
    `Apache Ossie semantic model ${o.version} of the database ${schema.db.replace(/[\r\n]+/g, ' ')}.`,
    'Datasets, fields, keys and relationships come from the schema. Metrics are not part of a',
    'database schema: add them under "metrics".',
  ])
}
