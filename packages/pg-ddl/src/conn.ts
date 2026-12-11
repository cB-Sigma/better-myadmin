/**
 * The connection the snapshot reads through: one statement with text parameters, rows as arrays of
 * the server's text. node-postgres with `rowMode: 'array'` and raw-text type parsers fits, and so
 * will the PostgreSQL engine's session.
 */
export interface DdlConnection {
  query(text: string, values?: Array<string | null>): Promise<Array<Array<string | null>>>
}

/** The rows of a query as objects, sent back by the server as one JSON document. */
export async function jsonRows<T>(
  conn: DdlConnection,
  sql: string,
  values: Array<string | null> = [],
): Promise<T[]> {
  const rows = await conn.query(
    `SELECT coalesce(pg_catalog.json_agg(pg_catalog.row_to_json(q)), '[]')::pg_catalog.text FROM (${sql}) q`,
    values,
  )
  return JSON.parse(rows[0]?.[0] ?? '[]', (key, value: unknown) =>
    typeof value === 'string' && OID_KEYS.has(key) && /^\d+$/.test(value) ? Number(value) : value,
  ) as T[]
}

/** The keys the catalog queries give OIDs under: JSON carries an oid as a string, the model as a number. */
const OID_KEYS = new Set([
  'oid',
  'relid',
  'typid',
  'parent',
  'indid',
  'reltype',
  'typrelid',
  'elem',
  'range',
  'ext',
  'o',
  'ro',
  'server_oid',
  'schema_oid',
  'attrdef_oid',
  'umuser',
  'family',
  'class',
  'tgparent',
])

/** PostgreSQL majors the catalog queries are written for. */
export const MIN_VERSION = 150000

export class PgVersion {
  constructor(readonly num: number) {}
  get major(): number {
    return Math.floor(this.num / 10000)
  }
  atLeast(major: number): boolean {
    return this.num >= major * 10000
  }
}
