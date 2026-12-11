import pg from 'pg'
import { PG_ROLES, type PgRole, pgTarget } from './target.ts'

/**
 * node-postgres configured the way the PostgreSQL engine will use it (docs/architecture/18-multi-engine.md,
 * "Driver"): every value is the server's own text, never a JavaScript number, Date or parsed JSON.
 * `rowMode: 'array'` (see {@link rawQuery}) keeps columns with the same name apart.
 */
export const RAW_TEXT_TYPES: pg.CustomTypesConfig = {
  // text format: the bytes as sent; this helper never asks for the binary format
  getTypeParser: () => (value: string | Buffer) =>
    typeof value === 'string' ? value : value.toString('utf8'),
}

export interface ConnectOptions {
  /** default: the maintenance database `postgres` */
  database?: string
  /** a tier of docker/seed/pg/10-roles.sql; default `super` */
  role?: PgRole
  applicationName?: string
}

export async function connect(opts: ConnectOptions = {}): Promise<pg.Client> {
  const target = pgTarget()
  const role = PG_ROLES[opts.role ?? 'super']
  const client = new pg.Client({
    host: target.host,
    port: target.port,
    user: role.user,
    password: role.password,
    database: opts.database ?? 'postgres',
    application_name: opts.applicationName ?? 'bma-tests',
    types: RAW_TEXT_TYPES,
  })
  // a terminated backend (DROP DATABASE … WITH (FORCE)) must not crash the worker
  client.on('error', () => {})
  await client.connect()
  return client
}

export interface RawField {
  name: string
  /** pg_class oid of the column's table, 0 for an expression */
  tableID: number
  /** pg_attribute.attnum in that table, 0 for an expression */
  columnID: number
  dataTypeID: number
  dataTypeModifier: number
}

export interface RawResult {
  fields: RawField[]
  /** one array per row, in column order; null is SQL NULL, anything else the server's text */
  rows: Array<Array<string | null>>
  command: string
  rowCount: number | null
}

const raw = (r: pg.QueryArrayResult<Array<string | null>>): RawResult => ({
  fields: r.fields.map((f) => ({
    name: f.name,
    tableID: f.tableID,
    columnID: f.columnID,
    dataTypeID: f.dataTypeID,
    dataTypeModifier: f.dataTypeModifier,
  })),
  rows: r.rows,
  command: r.command,
  rowCount: r.rowCount,
})

/** One statement; with `values` through the extended protocol (text parameters). */
export async function rawQuery(
  client: pg.Client,
  text: string,
  values?: Array<string | null>,
): Promise<RawResult> {
  const config =
    values === undefined ? { text, rowMode: 'array' as const } : { text, values, rowMode: 'array' as const }
  return raw(await client.query<Array<string | null>>(config))
}

/**
 * A script through the simple protocol: one result per statement, in order. The statements run in
 * one implicit transaction, as the server does for any multi-statement simple query.
 */
export async function rawScript(client: pg.Client, text: string): Promise<RawResult[]> {
  // node-postgres resolves with an array of results when the text held several statements
  const r: unknown = await client.query<Array<string | null>>({ text, rowMode: 'array' })
  const list = (Array.isArray(r) ? r : [r]) as Array<pg.QueryArrayResult<Array<string | null>>>
  return list.map(raw)
}

/** `server_version_num`, e.g. 170004. */
export async function serverVersionNum(client: pg.Client): Promise<number> {
  const r = await rawQuery(client, "SELECT current_setting('server_version_num')")
  return Number(r.rows[0]![0])
}

/** `"name"`, with embedded quotes doubled (what quote_ident does for a name that needs quoting). */
export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}
