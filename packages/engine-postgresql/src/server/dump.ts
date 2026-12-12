/**
 * Export and import (`engine.feature('nativeDump')`) over @bettermyadmin/pg-dump: a database, some
 * of its schemas or some of its tables as a script psql loads, such a script (or pg_dump's plain
 * format) loaded statement by statement, and the rows of one table or one query as CSV or COPY's
 * text format in both directions. Everything streams: neither a dump nor an upload is held in memory.
 *
 * Each call needs a session of its own (`Connector.openDedicated`): a dump holds one transaction
 * for its whole length, and COPY occupies the connection.
 */
import { randomBytes } from 'node:crypto'
import type { Cell, EngineError, ObjectRef, PropertySpec, ResultItem } from '@bettermyadmin/engine-api'
import type {
  BulkExportRequest,
  BulkFormat,
  BulkImportRequest,
  BulkImportResult,
  DumpRequest,
  ImportOptions,
  NativeDumpPort,
  OutputHandler,
  Session,
} from '@bettermyadmin/engine-api/server'
import {
  type DataFormat,
  type DataSource,
  type DumpOptions,
  LoadError,
  type LoadIssue,
  type RelationName,
  dump,
  dumpGlobals,
  exportQuery,
  exportStatement,
  load,
  pgConnection,
} from '@bettermyadmin/pg-dump'
import { classify, quoteIdentAlways, quoteLiteral, quoteQualifiedAlways } from '@bettermyadmin/pg-sql'
import { PG_SQL } from '../descriptor/index.ts'
import { rethrowNeutral, run } from './admin/run.ts'
import { ENGINE, PgEngineError, kindOfSqlState } from './errors.ts'
import { GEOJSON_FORMAT, writeGeoJson } from './geojson.ts'
import { flag, readOptions } from './options.ts'
import { type PgSession, pg } from './session.ts'

const refuse = (message: string): never => {
  throw new PgEngineError('other', message)
}

const RELATION_KINDS = new Set(['table', 'view', 'matview', 'sequence', 'foreign-table'])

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
  flag('owner', 'Ownership (ALTER … OWNER TO)', { default: 'true', group: 'Structure' }),
  flag('privileges', 'Privileges (GRANT, REVOKE)', { default: 'true', group: 'Structure' }),
  flag('comments', 'Comments', { default: 'true', group: 'Structure' }),
  flag('drop', 'DROP … IF EXISTS before each CREATE', { default: 'false', group: 'Structure' }),
  flag('ifNotExists', 'CREATE … IF NOT EXISTS', { default: 'false', group: 'Structure' }),
  flag('transaction', 'Wrap the script in one transaction', { default: 'false' }),
  {
    name: 'data',
    label: 'Rows as',
    type: 'select',
    options: [
      { value: 'copy', label: 'COPY blocks' },
      { value: 'insert', label: 'INSERT statements' },
    ],
    default: 'copy',
    group: 'Data',
  },
  { name: 'rowsPerInsert', label: 'Rows per INSERT', type: 'integer', default: '1', group: 'Data' },
  flag('columnNames', 'Name the columns in INSERT', { default: 'false', group: 'Data' }),
  flag('onConflictDoNothing', 'ON CONFLICT DO NOTHING', { default: 'false', group: 'Data' }),
  flag('disableTriggers', 'Disable triggers while loading (data only; needs a superuser)', {
    default: 'false',
    group: 'Data',
  }),
  flag('truncate', 'Empty the tables first (data only)', { default: 'false', group: 'Data' }),
]

const IMPORT_OPTIONS: readonly PropertySpec[] = [
  flag('singleTransaction', 'Run everything in one transaction, rolled back on an error', {
    default: 'false',
  }),
  flag('ignoreConnect', 'Ignore \\connect and stay in this database', { default: 'false' }),
  flag('ignoreOtherCommands', 'Skip backslash commands a dump does not hold', { default: 'false' }),
]

const formatOptions = (csv: boolean): PropertySpec[] => [
  flag('header', 'First line holds the column names', { default: csv ? 'true' : 'false' }),
  {
    name: 'delimiter',
    label: 'Delimiter',
    type: 'text',
    default: csv ? ',' : '\t',
    help: 'One character',
  },
  { name: 'nullString', label: 'NULL is written as', type: 'text', default: csv ? '' : '\\N' },
  ...(csv
    ? ([
        { name: 'quote', label: 'Quote character', type: 'text', default: '"' },
        { name: 'escape', label: 'Escape character', type: 'text', default: '"' },
        flag('forceQuote', 'Quote every value (export)', { default: 'false' }),
      ] satisfies PropertySpec[])
    : []),
  { name: 'encoding', label: 'Encoding', type: 'text', default: 'UTF8' },
]

const BULK_FORMATS: readonly BulkFormat[] = [
  { id: 'csv', label: 'CSV', options: formatOptions(true) },
  { id: 'text', label: 'COPY text (tab-separated)', options: formatOptions(false) },
]

/** What a list of references selects in the session's database. */
export function dumpScope(
  s: { serverIndex: number; database: string },
  objects: readonly ObjectRef[],
): { schemas?: string[]; tables?: RelationName[] } {
  const schemas: string[] = []
  const tables: RelationName[] = []
  let whole = objects.length === 0
  for (const ref of objects) {
    if (ref.server !== s.serverIndex) refuse('The reference belongs to another server')
    const [db, schema, relation, ...rest] = ref.path
    if (db === undefined || db.kind !== 'database' || rest.length > 0) {
      return refuse('An export takes a database, schemas or tables')
    }
    if (db.name !== s.database) {
      refuse(`This connection is to the database "${s.database}"; "${db.name}" needs a connection of its own`)
    }
    if (schema === undefined) whole = true
    else if (schema.kind !== 'schema') refuse('An export takes a database, schemas or tables')
    else if (relation === undefined) schemas.push(schema.name)
    else if (!RELATION_KINDS.has(relation.kind)) refuse(`A ${relation.kind} cannot be exported on its own`)
    else tables.push({ schema: schema.name, name: relation.name })
  }
  if (whole) return {}
  if (schemas.length > 0 && tables.length > 0) {
    return refuse('An export takes either schemas or tables, not both')
  }
  return tables.length > 0 ? { tables } : { schemas }
}

/** The options of a dump from the cells of a request. */
export function dumpOptions(given: Readonly<Record<string, Cell>>): DumpOptions {
  const o = readOptions(EXPORT_OPTIONS, given)
  const out: DumpOptions = {}
  if (typeof o.content === 'string') out.content = o.content as NonNullable<DumpOptions['content']>
  for (const name of [
    'owner',
    'privileges',
    'comments',
    'drop',
    'ifNotExists',
    'transaction',
    'disableTriggers',
    'truncate',
  ] as const) {
    const v = o[name]
    if (typeof v === 'boolean') out[name] = v
  }
  if (typeof o.data === 'string') out.data = o.data as NonNullable<DumpOptions['data']>
  const insert: NonNullable<DumpOptions['insert']> = {}
  if (typeof o.rowsPerInsert === 'number') {
    if (o.rowsPerInsert < 1 || o.rowsPerInsert > 100000) refuse('Rows per INSERT is between 1 and 100000')
    insert.rowsPerInsert = o.rowsPerInsert
  }
  if (typeof o.columnNames === 'boolean') insert.columnNames = o.columnNames
  if (typeof o.onConflictDoNothing === 'boolean') insert.onConflictDoNothing = o.onConflictDoNothing
  if (Object.keys(insert).length > 0) out.insert = insert
  if ((out.disableTriggers || out.truncate) && out.content !== 'data') {
    refuse('Disabling triggers and emptying the tables belong to a data-only export')
  }
  return out
}

const oneCharacter = (name: string, value: string): string => {
  // COPY takes a single one-byte character here
  if ([...value].length !== 1 || Buffer.byteLength(value) !== 1 || value === '\n' || value === '\r') {
    refuse(`The option "${name}" is one single-byte character`)
  }
  return value
}

/** The format of a bulk export or import from the cells of a request. */
export function bulkFormat(
  id: string,
  given: Readonly<Record<string, Cell>> | undefined,
): DataFormat & { format: 'csv' | 'text' } {
  const spec = BULK_FORMATS.find((f) => f.id === id)
  if (spec === undefined) return refuse(`There is no format "${id}" here`)
  const o = readOptions(spec.options, given)
  const out: DataFormat & { format: 'csv' | 'text' } = { format: id as 'csv' | 'text' }
  if (typeof o.header === 'boolean') out.header = o.header
  if (typeof o.delimiter === 'string') out.delimiter = oneCharacter('delimiter', o.delimiter)
  if (typeof o.nullString === 'string') out.nullString = o.nullString
  if (typeof o.quote === 'string') out.quote = oneCharacter('quote', o.quote)
  if (typeof o.escape === 'string') out.escape = oneCharacter('escape', o.escape)
  if (typeof o.forceQuote === 'boolean') out.forceQuote = o.forceQuote
  if (typeof o.encoding === 'string') {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(o.encoding)) refuse('The encoding is a name such as UTF8 or LATIN1')
    out.encoding = o.encoding
  }
  return out
}

function tableOf(s: PgSession, ref: ObjectRef): RelationName {
  if (ref.server !== s.serverIndex) refuse('The reference belongs to another server')
  const [db, schema, relation, ...rest] = ref.path
  if (
    db === undefined ||
    schema === undefined ||
    relation === undefined ||
    rest.length > 0 ||
    db.kind !== 'database' ||
    schema.kind !== 'schema' ||
    !RELATION_KINDS.has(relation.kind)
  ) {
    return refuse('The reference does not name a table')
  }
  if (db.name !== s.database) {
    refuse(`This connection is to the database "${s.database}"; "${db.name}" needs a connection of its own`)
  }
  return { schema: schema.name, name: relation.name }
}

/** `COPY … FROM STDIN` for a bulk import. */
export function copyFromStatement(
  table: RelationName,
  fields: readonly string[] | undefined,
  format: DataFormat & { format: 'csv' | 'text' },
): string {
  if (format.forceQuote) refuse('Quoting every value is an option of an export')
  const columns = fields?.length ? ` (${fields.map(quoteIdentAlways).join(', ')})` : ''
  const options = [`FORMAT ${format.format}`]
  if (format.header ?? format.format === 'csv') options.push('HEADER true')
  if (format.delimiter !== undefined) options.push(`DELIMITER ${quoteLiteral(format.delimiter)}`)
  if (format.nullString !== undefined) options.push(`NULL ${quoteLiteral(format.nullString)}`)
  if (format.format === 'csv') {
    if (format.quote !== undefined) options.push(`QUOTE ${quoteLiteral(format.quote)}`)
    if (format.escape !== undefined) options.push(`ESCAPE ${quoteLiteral(format.escape)}`)
  }
  if (format.encoding !== undefined) options.push(`ENCODING ${quoteLiteral(format.encoding)}`)
  return `COPY ${quoteQualifiedAlways(table.schema, table.name)}${columns} FROM STDIN WITH (${options.join(', ')})`
}

function issueError(issue: LoadIssue): EngineError {
  const state = issue.code !== undefined && /^[0-9A-Z]{5}$/.test(issue.code) ? issue.code : null
  return {
    engine: ENGINE,
    kind: state === null ? 'other' : kindOfSqlState(state),
    message: issue.message,
    detail: issue.detail ?? null,
    hint: issue.hint ?? null,
    code: state,
    sqlState: state,
    position: issue.position !== undefined ? issue.position - 1 : null,
    line: null,
    statement: issue.statement,
    docUrl: null,
  }
}

const aborted = (signal: AbortSignal | undefined) => {
  if (signal?.aborted) {
    throw new PgEngineError('cancelled', 'The operation was cancelled')
  }
}

const GLOBALS_OPTIONS: readonly PropertySpec[] = [
  flag('roles', 'Roles, their settings and memberships', { default: 'true' }),
  flag('tablespaces', 'Tablespaces', { default: 'true' }),
  flag('passwords', 'Password hashes', {
    default: 'true',
    help: 'Only a superuser can read them; any other role gets the script without them.',
  }),
  flag('databaseSettings', 'Settings a role has in one database (ALTER ROLE … IN DATABASE)', {
    default: 'true',
    help: 'The databases they name must exist where the script is loaded.',
  }),
  flag('privileges', 'Privileges (GRANT, REVOKE)', { default: 'true' }),
  flag('comments', 'Comments', { default: 'true' }),
]

export function createNativeDumpPort(): NativeDumpPort {
  return {
    globalsOptions: () => [...GLOBALS_OPTIONS],

    async exportGlobals(session: Session, given) {
      const s = pg(session)
      const o = readOptions(GLOBALS_OPTIONS, { databaseSettings: 'true', ...given })
      s.markDirty()
      try {
        const got = await dumpGlobals(pgConnection(s.driver), {
          roles: o.roles !== false,
          tablespaces: o.tablespaces !== false,
          passwords: o.passwords !== false,
          databaseSettings: o.databaseSettings !== false,
          privileges: o.privileges !== false,
          comments: o.comments !== false,
        })
        return { script: got.script, warnings: got.warnings }
      } catch (e) {
        return rethrowNeutral(e, 'export')
      }
    },

    exportOptions: () => [...EXPORT_OPTIONS],

    async export(session: Session, req: DumpRequest, out: OutputHandler): Promise<void> {
      const s = pg(session)
      const options: DumpOptions = { ...dumpOptions(req.options), ...dumpScope(s, req.objects) }
      if (req.signal !== undefined) options.signal = req.signal
      const client = s.driver
      s.markDirty()
      try {
        for await (const piece of dump(pgConnection(client), options)) await out.write(piece)
      } catch (e) {
        aborted(req.signal)
        rethrowNeutral(e, 'export')
      }
    },

    importOptions: () => [...IMPORT_OPTIONS],

    async *import(
      session: Session,
      input: AsyncIterable<Uint8Array>,
      opts: ImportOptions,
    ): AsyncIterable<ResultItem> {
      const s = pg(session)
      const o = readOptions(IMPORT_OPTIONS, opts.options)
      const client = s.driver
      s.markDirty()
      const started = performance.now()
      // the loader reports through callbacks; the items wait here until the consumer takes them
      const pending: ResultItem[] = []
      let wake: (() => void) | null = null
      const push = (item: ResultItem) => {
        pending.push(item)
        wake?.()
      }
      let finished = false
      let failure: unknown = null
      const running = load(pgConnection(client), input, {
        onError: opts.onError ?? 'stop',
        singleTransaction: o.singleTransaction === true,
        connect: o.ignoreConnect === true ? 'ignore' : 'reject',
        otherCommands: o.ignoreOtherCommands === true ? 'ignore' : 'error',
        onIssue: (issue) => push({ kind: 'error', error: issueError(issue), line: issue.line }),
        onProgress: (p) =>
          opts.onProgress?.({ bytes: p.bytes, statements: p.statements, records: p.rows, errors: p.errors }),
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      }).then(
        (r) => ({ statements: r.statements, rows: r.rows, errors: r.errors }),
        (e: unknown) => {
          // a load that stopped on a statement has already reported it
          if (e instanceof LoadError) return { ...e.progress }
          failure = e
          return null
        },
      )
      void running.finally(() => {
        finished = true
        wake?.()
      })
      for (;;) {
        while (pending.length > 0) yield pending.shift() as ResultItem
        if (finished) break
        await new Promise<void>((resolve) => {
          wake = resolve
        })
        wake = null
      }
      const result = await running
      while (pending.length > 0) yield pending.shift() as ResultItem
      // a cancelled statement fails like any other; what ended the import is the cancel
      aborted(opts.signal)
      if (result === null) rethrowNeutral(failure, 'import')
      const failed = result.errors > 0 ? `, ${result.errors} failed` : ''
      yield {
        kind: 'done',
        affected: result.rows,
        insertId: null,
        message: `${result.statements} statements run${failed}; ${result.rows} rows loaded through COPY`,
        ms: performance.now() - started,
      }
    },

    bulkFormats: () => [...BULK_FORMATS, GEOJSON_FORMAT].map((f) => ({ ...f, options: [...f.options] })),

    async bulkExport(session: Session, req: BulkExportRequest, out: OutputHandler): Promise<void> {
      const s = pg(session)
      const geojson = req.format === GEOJSON_FORMAT.id
      const format = geojson ? null : bulkFormat(req.format, req.options)
      let source: DataSource
      let readOnly = false
      if ('query' in req.source) {
        const query = req.source.query
        if (query.language !== PG_SQL) refuse(`PostgreSQL does not run "${query.language}" queries`)
        if ((query.params?.length ?? 0) > 0) refuse('A query that is exported takes no parameters')
        // an export reads, and its statement runs when the file is fetched: a statement that
        // writes (DELETE … RETURNING, a data-modifying WITH) is not one to export
        const info = classify(query.text, {
          standardConformingStrings: s.standardConformingStrings,
          psql: false,
        })
        if (!info.readOnly) refuse('Only a statement that reads can be exported')
        readOnly = true
        source = { query: query.text }
      } else {
        const table = tableOf(s, req.source.container)
        const fields = req.source.fields
        source = fields?.length ? { table, columns: [...fields] } : { table }
      }
      let inner: string
      try {
        inner = exportQuery(source)
      } catch {
        return refuse('An export takes exactly one statement')
      }
      const statement = format === null ? inner : exportStatement(source, format)
      const client = s.driver
      s.markDirty()
      const conn = pgConnection(client)
      try {
        // what the classification cannot see (a function that writes) the server refuses:
        // the query of an export runs in a transaction that cannot change anything
        if (readOnly) await conn.query('BEGIN TRANSACTION READ ONLY')
        if (format === null) {
          await writeGeoJson(s, inner, req.options, out, () => aborted(req.signal))
        } else {
          for await (const piece of conn.copyOut(statement)) {
            aborted(req.signal)
            await out.write(piece)
          }
        }
        if (readOnly) await conn.query('ROLLBACK')
      } catch (e) {
        // not waited for: a download that was given up may have no connection left to answer
        if (readOnly) void conn.query('ROLLBACK').catch(() => {})
        aborted(req.signal)
        if (e instanceof PgEngineError) throw e
        rethrowNeutral(e, statement)
      }
    },

    async bulkImport(
      session: Session,
      input: AsyncIterable<Uint8Array>,
      req: BulkImportRequest,
    ): Promise<number | BulkImportResult> {
      const s = pg(session)
      const target = tableOf(s, req.container)
      const format = bulkFormat(req.format, req.options)
      const skip = req.onConflict === 'skip'
      const staged = skip || (req.fields?.includes(null) ?? false)
      const client = s.driver
      s.markDirty()
      const copy = async (statement: string): Promise<number> => {
        const sink = pgConnection(client).copyIn(statement)
        try {
          for await (const piece of input) {
            if (req.signal?.aborted) {
              await sink.abort('cancelled')
              aborted(req.signal)
            }
            await sink.write(piece)
          }
          return (await sink.end()) ?? 0
        } catch (e) {
          await sink.abort('the import failed').catch(() => {})
          rethrowNeutral(e, statement)
        }
      }
      if (!staged) return copy(copyFromStatement(target, req.fields as readonly string[] | undefined, format))

      // COPY has no way to pass over a column of the file or a record that is already there: the
      // file goes to a table of the session with the target's types, and one INSERT moves what is
      // kept. Like COPY, it writes the values of the file into an identity column.
      const qualified = quoteQualifiedAlways(target.schema, target.name)
      const fields =
        req.fields ??
        (
          await run(
            s,
            `SELECT a.attname FROM pg_catalog.pg_attribute a
              WHERE a.attrelid = $1::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped
                AND a.attgenerated = '' ORDER BY a.attnum`,
            [qualified],
            'import',
          )
        ).rows.map((r) => r[0] ?? '')
      const kept = fields.filter((f): f is string => f !== null)
      if (kept.length === 0) refuse('No column of the file is imported')
      if (new Set(kept).size !== kept.length) refuse('A column is named twice')
      const stage: RelationName = { schema: 'pg_temp', name: `bma_import_${randomBytes(6).toString('hex')}` }
      const stageName = quoteQualifiedAlways(stage.schema, stage.name)
      const list = fields.map((f, i) =>
        f === null ? `NULL::pg_catalog.text AS ${quoteIdentAlways(`bma_skip_${i}`)}` : quoteIdentAlways(f),
      )
      await run(
        s,
        `CREATE TEMPORARY TABLE ${stageName} AS SELECT ${list.join(', ')} FROM ${qualified} WITH NO DATA`,
        [],
        'import',
      )
      try {
        const read = await copy(copyFromStatement(stage, undefined, format))
        const columns = kept.map(quoteIdentAlways).join(', ')
        const stored =
          (
            await run(
              s,
              `INSERT INTO ${qualified} (${columns}) OVERRIDING SYSTEM VALUE SELECT ${columns} FROM ${stageName}${skip ? ' ON CONFLICT DO NOTHING' : ''}`,
              [],
              'import',
            )
          ).rowCount ?? 0
        return { records: stored, skipped: read - stored }
      } finally {
        await run(s, `DROP TABLE IF EXISTS ${stageName}`, [], 'import').catch(() => {})
      }
    },
  }
}
