import { type CapabilitySet, searchKindsOf } from '@bettermyadmin/engine-api'
import type { Catalog, DefinitionsPort, Session } from '@bettermyadmin/engine-api/server'
import {
  type Conn,
  MysqlEngineError,
  MysqlSession,
  type ResultSet,
  T,
  USER_STATEMENT,
  createMysqlCatalog,
  createMysqlDefinitionsPort,
  mysqlCapabilitiesOf,
  mysqlDescriptor,
} from '@bettermyadmin/engine-mysql'
import type { Translator } from '@bettermyadmin/i18n'
import { backquote } from '@bettermyadmin/sql-gen'
import { parseAnalyze, replaceClause, splitSql } from '@bettermyadmin/sql-lexer'
import type { AppConfig, ServerConfig } from '../config.ts'
import { UnsupportedError } from '../engines/http.ts'
import { MysqlError, NotFoundError, ValidationError } from '../http/errors.ts'
import { NavDbi } from '../navigation/dbi.ts'
import { isAppendLimitClause, isSuperUser } from '../query/pipeline.ts'
import { databaseList } from '../server-admin/databases.ts'
import { mysqlFace } from './mcp.ts'
import {
  type ObjectPlaces,
  databaseRef,
  definitionOf,
  listObjects,
  relationOf,
  triggerOf,
} from './objects.ts'
import { AGENT_MAX_ROWS, type AgentOps, type AgentProfile } from './ops.ts'

/**
 * The agent API's operations on a MySQL or MariaDB server (docs/features/16-agent-api.md): plain
 * JSON for programs, on the request's own connection, so the MySQL user's privileges decide what
 * each one may see and do. These are the MySQL page services' statements and rules (the SQL box's
 * LIMIT, `only_db`, AllowUserDropDatabase); every other engine is served by `neutral.ts`.
 *
 * What a database holds beside its tables, the statements that make an object, and the foreign
 * keys and triggers of a table are read through the MySQL engine's catalogue and its `definitions`
 * port (`objects.ts`), on the same connection: the engine writes those statements, not this file.
 */
export interface AgentCtx {
  cfg: AppConfig
  server: ServerConfig
  serverIndex: number
  conn: Conn
  tr: Translator
}

/** A cell: text, a number kept as text (exact), null, or bytes that are not text. */
type AgentValue = string | null | { base64: string }

const BINARY_TYPES = new Set<number>([
  T.TINY_BLOB,
  T.MEDIUM_BLOB,
  T.LONG_BLOB,
  T.BLOB,
  T.VAR_STRING,
  T.STRING,
  T.VARCHAR,
  T.BIT,
  T.GEOMETRY,
])

function cells(set: ResultSet): { columns: Array<{ name: string; type: number }>; rows: AgentValue[][] } {
  // the binary character set (63) on a string / blob type: bytes, not text
  const binary = set.fields.map((f) => f.charsetNr === 63 && BINARY_TYPES.has(f.type))
  return {
    columns: set.fields.map((f) => ({ name: f.name, type: f.type })),
    rows: set.rows.map((row) =>
      row.map((v, i) =>
        v === null || v === undefined
          ? null
          : binary[i]
            ? { base64: v.toString('base64') }
            : v.toString('utf8'),
      ),
    ),
  }
}

const rowsOf = (set: ResultSet | undefined): Array<Record<string, string | null>> =>
  set === undefined
    ? []
    : set.rows.map((row) =>
        Object.fromEntries(
          set.fields.map((f, i) => [
            f.name,
            row[i] === null || row[i] === undefined ? null : row[i]!.toString('utf8'),
          ]),
        ),
      )

function groupBy<T>(xs: T[], key: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>()
  for (const x of xs) {
    const k = key(x)
    const list = m.get(k)
    if (list === undefined) m.set(k, [x])
    else list.push(x)
  }
  return m
}

/** The databases the user may see, after only_db / hide_db (ListDatabase, as the navigation). */
export async function listDatabases(ctx: AgentCtx): Promise<string[]> {
  return databaseList({
    cfg: ctx.cfg,
    server: ctx.server,
    serverIndex: ctx.serverIndex,
    conn: ctx.conn,
    dbi: new NavDbi(ctx.conn, {}),
    tr: ctx.tr,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    versionInt: ctx.conn.serverInfo?.versionInt ?? 0,
    isMariaDb: ctx.conn.serverInfo?.isMariaDb ?? false,
  })
}

export interface AgentTable {
  name: string
  type: 'table' | 'view'
  engine: string | null
  /** the storage engine's estimate (exact for MyISAM), null for views */
  rows: string | null
  comment: string
}

/** SHOW TABLE STATUS of a database. */
export async function listTables(ctx: AgentCtx, db: string): Promise<AgentTable[]> {
  const r = await ctx.conn.query(`SHOW TABLE STATUS FROM ${backquote(db)}`, 'agent.tables')
  return rowsOf(r.resultSets[0]).map((t) => {
    const view = t.Engine === null && (t.Comment ?? '').toUpperCase() === 'VIEW'
    return {
      name: t.Name ?? '',
      type: view ? 'view' : 'table',
      engine: t.Engine ?? null,
      rows: view ? null : (t.Rows ?? null),
      comment: view ? '' : (t.Comment ?? ''),
    }
  })
}

/** The MySQL engine's catalogue and definitions, read on the request's connection. */
const CATALOG: Catalog = createMysqlCatalog()
const DEFINITIONS: DefinitionsPort = createMysqlDefinitionsPort()

const capabilitiesOf = (ctx: AgentCtx): CapabilitySet => mysqlCapabilitiesOf(ctx.conn.serverInfo)

const placesOf = (ctx: AgentCtx): ObjectPlaces => ({
  catalog: CATALOG,
  serverIndex: ctx.serverIndex,
  top: 'database',
  owner: null,
  containers: mysqlDescriptor.containers,
  objectKinds: searchKindsOf(mysqlDescriptor, capabilitiesOf(ctx)),
})

/**
 * The request's connection as the engine's ports take it. What the engine itself refuses (a
 * reference it cannot read) is the request's fault; what the server refuses is thrown as it is.
 */
async function withEngine<T>(ctx: AgentCtx, db: string, fn: (s: Session) => Promise<T>): Promise<T> {
  const s = new MysqlSession(ctx.conn, { level: 'server' }, ctx.serverIndex)
  try {
    if (!(await CATALOG.exists(s, databaseRef(placesOf(ctx), db))))
      throw new NotFoundError(`Unknown database: ${db}`)
    return await fn(s)
  } catch (e) {
    if (e instanceof MysqlEngineError)
      throw e.engineError.kind === 'not-found' ? new NotFoundError(e.message) : new ValidationError(e.message)
    throw e
  }
}

/**
 * A table's columns, indexes and CREATE statement, with its foreign keys (its own and those that
 * reference it), check constraints and triggers as the engine's catalogue describes them.
 */
export async function describeTable(ctx: AgentCtx, db: string, table: string) {
  const name = `${backquote(db)}.${backquote(table)}`
  const columns = rowsOf(
    (await ctx.conn.query(`SHOW FULL COLUMNS FROM ${name}`, 'agent.columns')).resultSets[0],
  )
  const indexes = rowsOf((await ctx.conn.query(`SHOW INDEX FROM ${name}`, 'agent.indexes')).resultSets[0])
  const create = (await ctx.conn.query(`SHOW CREATE TABLE ${name}`, 'agent.create')).resultSets[0]
  const createRow = create?.rows[0]
  const places = placesOf(ctx)
  const d = await withEngine(ctx, db, async (s) => {
    const found = await CATALOG.resolveContainer?.(s, databaseRef(places, db), table)
    return found === null || found === undefined ? null : CATALOG.describe(s, found)
  })
  return {
    database: db,
    table,
    columns: columns.map((c) => ({
      name: c.Field ?? '',
      type: c.Type ?? '',
      nullable: c.Null === 'YES',
      key: c.Key ?? '',
      default: c.Default ?? null,
      extra: c.Extra ?? '',
      collation: c.Collation ?? null,
      comment: c.Comment ?? '',
    })),
    indexes: [...groupBy(indexes, (i) => i.Key_name ?? '')].map(([key, parts]) => ({
      name: key,
      unique: parts[0]?.Non_unique === '0',
      type: parts[0]?.Index_type ?? '',
      columns: parts
        .sort((a, b) => Number(a.Seq_in_index) - Number(b.Seq_in_index))
        .map((p) => p.Column_name ?? p.Expression ?? ''),
    })),
    ...(d === null
      ? {}
      : {
          foreignKeys: d.relations.map((r) => relationOf(places, r, r.target)),
          referencedBy: d.referencedBy.map((r) => relationOf(places, r, r.source ?? d.ref)),
          checks: d.checks.map((k) => ({ name: k.name, expression: k.expression })),
          triggers: (d.triggers ?? []).map(triggerOf),
        }),
    create: createRow?.[1]?.toString('utf8') ?? '',
  }
}

export interface AgentStatement {
  sql: string
  /** the result set: its columns and rows (at most maxRows; `truncated` when there were more) */
  columns?: Array<{ name: string; type: number }>
  rows?: AgentValue[][]
  truncated?: boolean
  affectedRows?: number
  insertId?: string
  warnings?: number
  error?: { errno: number; sqlState: string; message: string }
  ms: number
}

/**
 * Runs SQL as the SQL box does (split on the delimiter, `USE db` first, a SELECT without LIMIT gets
 * one), stopping at the first error. Each statement runs with the user's privileges; DROP DATABASE
 * follows AllowUserDropDatabase like the SQL box.
 */
export async function runAgentQuery(
  ctx: AgentCtx,
  input: { sql: string; db?: string | undefined; maxRows?: number | undefined },
): Promise<{ statements: AgentStatement[] }> {
  const maxRows = Math.min(Math.max(1, Math.floor(input.maxRows ?? ctx.cfg.MaxRows)), AGENT_MAX_ROWS)
  const queries = splitSql(input.sql)
  if (queries.length === 0) throw new ValidationError('No SQL query given.')
  if (input.db !== undefined && input.db !== '' && !(await ctx.conn.selectDb(input.db, 'agent.use')))
    throw new ValidationError(`Unknown database: ${input.db}`)
  const opts = ctx.conn.serverInfo?.context !== undefined ? { context: ctx.conn.serverInfo.context } : {}
  const out: AgentStatement[] = []
  for (const q of queries) {
    const [info] = parseAnalyze(q, input.db ?? '', true, opts)
    if (!ctx.cfg.AllowUserDropDatabase && info.flags.dropDatabase && !(await isSuperUser(ctx.conn))) {
      out.push({
        sql: q,
        ms: 0,
        error: { errno: 0, sqlState: '', message: '"DROP DATABASE" statements are disabled.' },
      })
      break
    }
    // one row more than asked tells whether there were more
    const limited =
      isAppendLimitClause(info, maxRows) && info.statement !== null && info.parser.list !== null
        ? replaceClause(info.statement, info.parser.list, `LIMIT ${maxRows + 1}`)
        : q
    try {
      const r = await ctx.conn.query(limited, USER_STATEMENT)
      const st: AgentStatement = { sql: q, ms: Math.round(r.ms * 1000) / 1000 }
      const set = r.resultSets[0]
      if (set !== undefined) {
        const c = cells(set)
        st.columns = c.columns
        st.truncated = c.rows.length > maxRows
        st.rows = c.rows.slice(0, maxRows)
      }
      if (r.header !== null) {
        st.affectedRows = r.header.affectedRows
        if (r.header.insertId !== '0') st.insertId = r.header.insertId
        st.warnings = r.header.warningStatus
      }
      out.push(st)
    } catch (e) {
      if (!(e instanceof MysqlError)) throw e
      out.push({
        sql: q,
        ms: 0,
        error: {
          errno: Number(e.extra.errno ?? 0),
          sqlState: String(e.extra.sqlstate ?? ''),
          message: e.message,
        },
      })
      break
    }
  }
  return { statements: out }
}

/** EXPLAIN of one statement (the server's tabular plan). */
export async function explain(ctx: AgentCtx, input: { sql: string; db?: string | undefined }) {
  const [q] = splitSql(input.sql)
  if (q === undefined) throw new ValidationError('No SQL query given.')
  return (
    await runAgentQuery(ctx, { sql: `EXPLAIN ${q}`, ...(input.db !== undefined ? { db: input.db } : {}) })
  ).statements[0]!
}

const notHere = (what: string, capability: string) =>
  new UnsupportedError(`${what} is not available on a MySQL or MariaDB server.`, capability)

/** The operations on the request's connection. */
export function mysqlAgent(ctx: AgentCtx): AgentOps {
  const places = placesOf(ctx)
  const profile: AgentProfile = {
    label: 'MySQL',
    accounts: true,
    schemas: false,
    querySchema: false,
    readOnly: false,
    explain: true,
    analyze: false,
    kinds: mysqlDescriptor.containers,
    objectKinds: places.objectKinds,
    definitions: true,
  }
  return {
    profile,
    mcp: mysqlFace(profile),
    listDatabases: () => listDatabases(ctx),
    listSchemas: () => Promise.reject(notHere('A list of schemas', 'schemas')),
    listTables: async (db, schema) => {
      if (schema !== undefined) throw notHere('A schema', 'schemas')
      return { tables: await listTables(ctx, db) }
    },
    describeTable: async (db, table, schema) => {
      if (schema !== undefined) throw notHere('A schema', 'schemas')
      return describeTable(ctx, db, table)
    },
    listObjects: async (db, schema, kind) => {
      if (schema !== undefined) throw notHere('A schema', 'schemas')
      return withEngine(ctx, db, (s) => listObjects(places, s, db, undefined, kind))
    },
    definition: async (db, kind, name, schema) => {
      if (schema !== undefined) throw notHere('A schema', 'schemas')
      return withEngine(ctx, db, (s) => definitionOf(places, DEFINITIONS, s, db, undefined, kind, name))
    },
    query: async (input) => {
      if (input.schema !== undefined) throw notHere('A schema', 'schemas')
      // never run as if it had not been asked for
      if (input.readOnly === true) throw notHere('A read-only query', 'query.readOnly')
      return runAgentQuery(ctx, input)
    },
    explain: async (input) => {
      if (input.schema !== undefined) throw notHere('A schema', 'schemas')
      if (input.analyze === true) throw notHere('EXPLAIN ANALYZE through this API', 'query.explain')
      return explain(ctx, input)
    },
  }
}
