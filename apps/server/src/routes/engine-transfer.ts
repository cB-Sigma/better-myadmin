import { randomBytes } from 'node:crypto'
import {
  EngineBulkImportQuery,
  type EngineBulkImportResponse,
  type EngineCompression,
  EngineExportRequest,
  type EngineExportTicket,
  type EngineImportEvent,
  EngineImportQuery,
  type EngineTransferOptions,
} from '@bettermyadmin/contracts'
import type { CapabilityKey, Cell, ObjectRef } from '@bettermyadmin/engine-api'
import type { BulkFormat, NativeDumpPort, Scope, Session } from '@bettermyadmin/engine-api/server'
import type { Context, Hono, MiddlewareHandler } from 'hono'
import {
  type EngineCtx,
  EngineHttpError,
  containerOf,
  engineCtxOf,
  namespaceOf,
  neutralEngine,
  notOneOf,
  openRequest,
  rethrow,
  unsupported,
  withEngine,
} from '../engines/http.ts'
import { containerQuery, isRowFormat, rowFormats, writeRows } from '../engines/row-formats.ts'
import { RowImportError, insertRows, isRowImport, readRowTables } from '../engines/row-import.ts'
import {
  COMPRESSION_MIME,
  COMPRESSION_SUFFIX,
  UploadLimitError,
  attachment,
  expandFilename,
  packingSink,
  uploadBody,
} from '../engines/transfer.ts'
import { EXPORT_TOOL, PROCESS_TIME_ZONE } from '../export/service.ts'
import { ConflictError, NotFoundError, ValidationError } from '../http/errors.ts'
import { parse, parseJson } from '../http/validate.ts'
import type { ServerEnv } from './server.ts'

/**
 * Export and import of the engine-neutral API (packages/contracts/src/engine-transfer.ts). Each
 * runs on a connection of its own, streams in both directions, ends when the request is closed and
 * honours `MaxUploadSize`, `MaxDecompressedSize`, `ExecTimeLimit`, `GZipDump` and `ZipDump`.
 */

type Ctx = Context<ServerEnv>
type Neutral = (handler: (c: Ctx) => Promise<Response>) => MiddlewareHandler<ServerEnv>
type ExportJob = ReturnType<typeof EngineExportRequest.parse>

interface Ticket {
  sessionId: string
  serverIndex: number
  scope: Scope
  job: ExportJob
  filename: string
  entryName: string
  mimeType: string
  created: number
}

const tickets = new Map<string, Ticket>()
const TTL_MS = 10 * 60 * 1000
const prune = () => {
  const now = Date.now()
  for (const [k, v] of tickets) if (now - v.created > TTL_MS) tickets.delete(k)
}

const tooLarge = (c: Ctx) =>
  new ValidationError(
    c
      .get('tr')
      .gettext(
        'You probably tried to upload a file that is too large. Please refer to %sdocumentation%s for a workaround for this limit.',
      )
      .replace('%s', '')
      .replace('%s', ''),
  )

const compressions = (c: Ctx): EngineCompression[] => {
  const { cfg } = c.get('deps')
  return ['none', ...(cfg.GZipDump ? (['gzip'] as const) : []), ...(cfg.ZipDump ? (['zip'] as const) : [])]
}

const uploadLimits = (c: Ctx) => {
  const { cfg } = c.get('deps')
  const cap = cfg.Import.MaxDecompressedSize
  return {
    maxSize: cfg.MaxUploadSize,
    maxDecompressed: cap > 0 ? cap : cfg.MaxUploadSize * 10,
    gzip: cfg.GZipDump,
  }
}

/**
 * A connection of its own for one transfer, with what ends it early: the request being closed and
 * `ExecTimeLimit`. Either stops the statement that runs.
 */
export async function dedicated(c: Ctx, scope: Scope) {
  const { engine } = neutralEngine(c)
  const request = openRequest(c, scope)
  const free = c.get('deps').engines.transfers.take(request.loginKey)
  if (free === null) {
    throw new ConflictError(
      // i18n-new: API error of the engine-neutral API (phpMyAdmin runs one transfer per request and has no such limit)
      c
        .get('tr')
        .gettext('Too many exports and imports are running. Wait for one to finish.'),
    )
  }
  let session: Session
  try {
    session = await engine.connector.openDedicated(request)
  } catch (e) {
    free()
    throw rethrow(engine.connector, e)
  }
  const abort = new AbortController()
  let reason: 'cancelled' | 'timeout' | null = null
  const stop = (why: 'cancelled' | 'timeout') => {
    if (reason !== null) return
    reason = why
    abort.abort(new Error(why))
    void engine.connector.cancel(request, session.target).catch(() => {})
  }
  const onClose = () => stop('cancelled')
  c.req.raw.signal.addEventListener('abort', onClose, { once: true })
  const seconds = c.get('deps').cfg.ExecTimeLimit
  const timer = seconds > 0 ? setTimeout(() => stop('timeout'), seconds * 1000) : null
  let ended = false
  return {
    engine,
    session,
    request,
    signal: abort.signal,
    reason: () => reason,
    stop,
    end(broken: boolean) {
      if (ended) return
      ended = true
      if (timer !== null) clearTimeout(timer)
      c.req.raw.signal.removeEventListener('abort', onClose)
      if (broken || reason !== null) session.destroy()
      else session.release()
      free()
    },
  }
}

type QueryJob = Extract<ExportJob, { kind: 'bulk' }> & {
  source: { query: { language: string; text: string } }
}

/** The bulk formats of the engine: those that need a capability the connection lacks are left out. */
const engineFormatsOf = (ctx: EngineCtx, port: NativeDumpPort | null): BulkFormat[] =>
  (port?.bulkFormats?.(ctx.session) ?? []).filter((f) => f.needs === undefined || ctx.caps.has(f.needs))

/** The server writes the row formats from a statement it runs: an engine with SQL and `query.native`. */
const writesRows = (ctx: EngineCtx): boolean =>
  ctx.caps.has('query.native') && ctx.engine.feature('sqlLanguage') !== null

/** The bulk formats of the connection: the engine's, then the row formats the server writes. */
const formatsOf = (c: Ctx, ctx: EngineCtx, port: NativeDumpPort | null): BulkFormat[] => {
  const own = engineFormatsOf(ctx, port)
  if (!writesRows(ctx)) return own
  // a file read row by row is inserted through the data port
  const rows = rowFormats(own, c.get('tr')).map((f) =>
    ctx.caps.has('edit.rows') ? f : { ...f, exportOnly: true },
  )
  return [...own, ...rows]
}

/** A row format the server writes for this job (the engine has no format of that id). */
const rowJob = (ctx: EngineCtx, port: NativeDumpPort | null, job: ExportJob): boolean =>
  job.kind === 'bulk' &&
  isRowFormat(job.format) &&
  writesRows(ctx) &&
  !engineFormatsOf(ctx, port).some((f) => f.id === job.format)

/** The rows of one statement as JSON: the one result format the server writes itself. */
const resultAsJson = (job: ExportJob): job is QueryJob =>
  job.kind === 'bulk' && job.format === 'json' && 'query' in job.source

/** A cell as JSON: numbers and booleans as such when the column is one, JSON embedded, the rest as text. */
function jsonValue(cell: Cell, rep: string | undefined): string {
  if (cell === null) return 'null'
  if (typeof cell !== 'string') return JSON.stringify(cell)
  if (
    (rep === 'integer' || rep === 'decimal' || rep === 'float') &&
    /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(cell)
  ) {
    return cell
  }
  if (rep === 'boolean') {
    if (cell === 't' || cell === 'true' || cell === '1') return 'true'
    if (cell === 'f' || cell === 'false' || cell === '0') return 'false'
  }
  if (rep === 'json') {
    try {
      JSON.parse(cell)
      return cell
    } catch {
      // not JSON after all: as text
    }
  }
  return JSON.stringify(cell)
}

/** `[{…},\n{…}]`: one object per row, written as the rows arrive. */
async function writeJsonResult(
  session: Session,
  query: { language: string; text: string },
  out: { write(chunk: Uint8Array): Promise<void> | void },
  signal: AbortSignal,
): Promise<void> {
  const encoder = new TextEncoder()
  let names: string[] = []
  let reps: string[] = []
  let count = 0
  let began = false
  let buffer = ''
  const flush = async () => {
    if (buffer === '') return
    await out.write(encoder.encode(buffer))
    buffer = ''
  }
  for await (const item of session.execute(query, { unbuffered: true, signal, label: 'export' })) {
    if (item.kind === 'columns') {
      // a statement answers one result here; the keys of a repeated column name are told apart
      const seen = new Map<string, number>()
      names = item.columns.map((col) => {
        const n = seen.get(col.name) ?? 0
        seen.set(col.name, n + 1)
        return n === 0 ? col.name : `${col.name}_${n + 1}`
      })
      reps = item.columns.map((col) => col.rep)
      if (!began) {
        began = true
        buffer += '['
      }
    } else if (item.kind === 'rows') {
      for (const row of item.rows) {
        const members = row.map(
          (cell, i) => `${JSON.stringify(names[i] ?? String(i))}:${jsonValue(cell, reps[i])}`,
        )
        buffer += `${count === 0 ? '\n' : ',\n'}{${members.join(',')}}`
        count++
        if (buffer.length > 64 * 1024) await flush()
      }
    } else if (item.kind === 'documents') {
      if (!began) {
        began = true
        buffer += '['
      }
      for (const doc of item.documents) {
        buffer += `${count === 0 ? '\n' : ',\n'}${JSON.stringify(doc)}`
        count++
        if (buffer.length > 64 * 1024) await flush()
      }
    } else if (item.kind === 'error') {
      throw new EngineHttpError(item.error)
    }
  }
  buffer += began ? '\n]\n' : '[]\n'
  await flush()
}

/**
 * A row format's file: the records of the container (`SELECT` of its fields, written by the engine's
 * quoting) or of the query, run on the transfer's own connection and written by the export plugin.
 */
async function writeRowFile(
  c: Ctx,
  ctx: EngineCtx,
  ticket: Ticket,
  job: Extract<ExportJob, { kind: 'bulk' }>,
  out: { write(chunk: Uint8Array): Promise<void> | void },
  signal: AbortSignal,
  refOf: (c: Ctx, path: readonly { kind: string; name: string }[] | undefined) => ObjectRef,
): Promise<void> {
  const sql = ctx.port('sqlLanguage')
  const language = ctx.engine.descriptor.languages[0]?.id ?? ''
  let query: { language: string; text: string }
  let table = ''
  if ('container' in job.source) {
    const ref = refOf(c, job.source.container)
    table = ref.path[ref.path.length - 1]?.name ?? ''
    query = containerQuery(language, sql, ref, job.source.fields)
  } else {
    query = { language: job.source.query.language, text: job.source.query.text }
  }
  const { cfg, engines } = c.get('deps')
  const server = engines.configured(ticket.serverIndex)
  const db = ticket.scope.level === 'namespace' ? (ticket.scope.path[0]?.name ?? '') : ''
  await writeRows({
    session: ctx.session,
    query,
    format: job.format,
    options: job.options,
    db,
    table,
    tr: c.get('tr'),
    settings: cfg.Export as unknown as Record<string, unknown>,
    server: { host: String(server.host), port: String(server.port ?? ''), verbose: server.verbose },
    tool: EXPORT_TOOL,
    timeZone: PROCESS_TIME_ZONE,
    signal,
    out,
  })
}

export function registerTransferRoutes(
  routes: Hono<ServerEnv>,
  neutral: Neutral,
  refOf: (c: Ctx, path: readonly { kind: string; name: string }[] | undefined) => ObjectRef,
): void {
  /** GET databases/:db/transfer/options */
  routes.get(
    '/databases/:db/transfer/options',
    neutral(async (c) => {
      const { cfg } = c.get('deps')
      const body: EngineTransferOptions = await withEngine(c, namespaceOf(c).scope, async (ctx) => {
        const port = ctx.engine.feature('nativeDump')
        const has = (key: CapabilityKey) => port !== null && ctx.caps.has(key)
        return {
          dump: port !== null && has('export.nativeDump') ? port.exportOptions(ctx.session) : null,
          file:
            port?.exportFile !== undefined && has('export.file')
              ? (port.fileType ?? { extension: 'bin', mimeType: 'application/octet-stream' })
              : null,
          import:
            port !== null && has('import.nativeDump') ? (port.importOptions?.(ctx.session) ?? []) : null,
          bulk:
            port !== null && (has('export.bulk') || has('import.bulk')) && port.bulkFormats !== undefined
              ? formatsOf(c, ctx, port)
              : writesRows(ctx)
                ? formatsOf(c, ctx, null)
                : null,
          compressions: compressions(c),
          filenameTemplates: {
            database: cfg.Export.file_template_database,
            table: cfg.Export.file_template_table,
          },
          maxUploadSize: cfg.MaxUploadSize,
          resultFormats: [
            ...new Set([
              ...(port !== null && has('export.bulk') && port.bulkExport !== undefined
                ? engineFormatsOf(ctx, port).map((f) => f.id)
                : []),
              ...(ctx.caps.has('query.native') ? ['json'] : []),
              ...(writesRows(ctx)
                ? rowFormats(engineFormatsOf(ctx, port), c.get('tr')).map((f) => f.id)
                : []),
            ]),
          ],
        }
      })
      return c.json(body)
    }),
  )

  /** POST databases/:db/export: checks the request and registers the download */
  routes.post(
    '/databases/:db/export',
    neutral(async (c) => {
      const job = await parseJson(c, EngineExportRequest)
      const { cfg, engines } = c.get('deps')
      const { scope } = namespaceOf(c)
      const db = c.req.param('db') ?? ''
      if (!compressions(c).includes(job.compression)) {
        throw notOneOf(c, 'compression', compressions(c))
      }
      let table = ''
      let extension = 'sql'
      let mimeType = 'text/x-sql'
      if (job.kind === 'dump') {
        const refs = job.objects.map((path) => refOf(c, path))
        const only = refs.length === 1 ? refs[0] : undefined
        if (only !== undefined && only.path.length > 2) table = only.path[only.path.length - 1]?.name ?? ''
      } else if (job.kind === 'file') {
        // the engine's own file: its type is the engine's (below)
      } else {
        if ('container' in job.source) {
          const ref = refOf(c, job.source.container)
          table = ref.path[ref.path.length - 1]?.name ?? ''
        }
        extension = job.format === 'csv' ? 'csv' : job.format === 'text' ? 'txt' : job.format
        mimeType =
          job.format === 'csv' ? 'text/csv' : job.format === 'json' ? 'application/json' : 'text/plain'
      }
      let bulkSpec: BulkFormat | undefined
      await withEngine(c, scope, async (ctx) => {
        if (job.kind === 'file') {
          // a copy of the file is for whoever may open it: the session of the request is theirs
          ctx.need('export.file')
          const port = ctx.port('nativeDump')
          if (port.exportFile === undefined) throw unsupported(c, 'export.file')
          extension = port.fileType?.extension ?? 'bin'
          mimeType = port.fileType?.mimeType ?? 'application/octet-stream'
          return
        }
        if (resultAsJson(job)) {
          // written here from the rows of the statement: the engine needs no bulk path for it
          ctx.need('query.native')
          return
        }
        if (job.kind === 'bulk' && rowJob(ctx, ctx.engine.feature('nativeDump'), job)) {
          // written here from the rows of a statement the server runs
          bulkSpec = formatsOf(c, ctx, ctx.engine.feature('nativeDump')).find((f) => f.id === job.format)
          if ('query' in job.source) {
            const info = ctx.engine.feature('queryLanguage')?.classify(job.source.query.text, ctx.session)
            if (info !== undefined && info.effect !== 'read') {
              throw new ValidationError(
                // i18n-new: API error of the engine-neutral API (phpMyAdmin has one engine)
                c
                  .get('tr')
                  .gettext('Only a statement that reads can be exported.'),
              )
            }
          }
          return
        }
        ctx.need(job.kind === 'dump' ? 'export.nativeDump' : 'export.bulk')
        const port = ctx.port('nativeDump')
        if (job.kind === 'bulk') {
          if (port.bulkExport === undefined) throw unsupported(c, 'export.bulk')
          const formats = formatsOf(c, ctx, port)
          bulkSpec = formats.find((f) => f.id === job.format)
          if (bulkSpec === undefined) {
            throw notOneOf(
              c,
              'format',
              formats.map((f) => f.id),
            )
          }
          // the statement runs when the file is fetched, with a GET: it is one that reads
          if ('query' in job.source) {
            const info = ctx.engine.feature('queryLanguage')?.classify(job.source.query.text, ctx.session)
            if (info !== undefined && info.effect !== 'read') {
              throw new ValidationError(
                // i18n-new: API error of the engine-neutral API (phpMyAdmin has one engine)
                c
                  .get('tr')
                  .gettext('Only a statement that reads can be exported.'),
              )
            }
          }
        }
      })
      // a format of the engine names its own file type (GeoJSON: .geojson, application/geo+json)
      if (bulkSpec?.extension !== undefined) extension = bulkSpec.extension
      if (bulkSpec?.mimeType !== undefined) mimeType = bulkSpec.mimeType
      const server = engines.configured(c.get('serverIndex'))
      const template =
        job.filename ?? (table === '' ? cfg.Export.file_template_database : cfg.Export.file_template_table)
      const entryName = `${expandFilename(
        template,
        { host: server.host, verbose: server.verbose, database: db, table },
        new Date(),
        PROCESS_TIME_ZONE,
      )}.${extension}`
      const filename = `${entryName}${COMPRESSION_SUFFIX[job.compression]}`
      prune()
      const id = randomBytes(16).toString('hex')
      tickets.set(id, {
        sessionId: c.get('session').id,
        serverIndex: c.get('serverIndex'),
        scope,
        job,
        filename,
        entryName,
        mimeType: COMPRESSION_MIME[job.compression] ?? mimeType,
        created: Date.now(),
      })
      return c.json({
        id,
        filename,
        mimeType: COMPRESSION_MIME[job.compression] ?? mimeType,
      } satisfies EngineExportTicket)
    }),
  )

  /** GET transfer/download/:id: the file, as it is produced */
  routes.get(
    '/transfer/download/:id{[0-9a-f]{32}}',
    neutral(async (c) => {
      const id = c.req.param('id') ?? ''
      const ticket = tickets.get(id)
      if (
        ticket === undefined ||
        ticket.sessionId !== c.get('session').id ||
        ticket.serverIndex !== c.get('serverIndex')
      ) {
        // i18n-new: API error (phpMyAdmin has no JSON API)
        throw new NotFoundError(c.get('tr').gettext('Not found.'))
      }
      tickets.delete(id)
      const { job } = ticket
      const run = await dedicated(c, ticket.scope)
      let ctx: EngineCtx
      let rows = false
      try {
        ctx = await engineCtxOf(c, run.session, run.request)
        rows = rowJob(ctx, ctx.engine.feature('nativeDump'), job)
        ctx.need(
          resultAsJson(job) || rows
            ? 'query.native'
            : job.kind === 'dump'
              ? 'export.nativeDump'
              : job.kind === 'file'
                ? 'export.file'
                : 'export.bulk',
        )
      } catch (e) {
        run.end(false)
        throw rethrow(run.engine.connector, e)
      }
      const port = resultAsJson(job) || rows ? null : ctx.port('nativeDump')
      const pipe = new TransformStream<Uint8Array, Uint8Array>()
      const writer = pipe.writable.getWriter()
      // the answer starts with the first piece: what fails before it is still a JSON error
      let begin!: () => void
      let refuse!: (e: unknown) => void
      const begun = new Promise<void>((resolve, reject) => {
        begin = resolve
        refuse = reject
      })
      let wrote = false
      const packed = packingSink(
        {
          async write(chunk) {
            if (!wrote) {
              wrote = true
              begin()
            }
            await writer.write(chunk)
          },
        },
        job.compression,
        ticket.entryName,
      )
      const produce = async () => {
        if (resultAsJson(job)) {
          await writeJsonResult(run.session, job.source.query, packed, run.signal)
        } else if (rows && job.kind === 'bulk') {
          await writeRowFile(c, ctx, ticket, job, packed, run.signal, refOf)
        } else if (port === null) {
          throw unsupported(c, 'export.bulk')
        } else if (job.kind === 'file') {
          const exportFile = port.exportFile?.bind(port)
          if (exportFile === undefined) throw unsupported(c, 'export.file')
          await exportFile(run.session, packed, run.signal)
        } else if (job.kind === 'dump') {
          await port.export(
            run.session,
            { objects: job.objects.map((path) => refOf(c, path)), options: job.options, signal: run.signal },
            packed,
          )
        } else {
          const source =
            'container' in job.source
              ? {
                  container: refOf(c, job.source.container),
                  ...(job.source.fields !== undefined ? { fields: job.source.fields } : {}),
                }
              : { query: { language: job.source.query.language, text: job.source.query.text } }
          const bulkExport = port.bulkExport?.bind(port)
          if (bulkExport === undefined) throw unsupported(c, 'export.bulk')
          await bulkExport(
            run.session,
            {
              source,
              format: job.format,
              ...(job.options !== undefined ? { options: job.options } : {}),
              signal: run.signal,
            },
            packed,
          )
        }
        await packed.end()
      }
      void produce().then(
        async () => {
          begin()
          await writer.close().catch(() => {})
          run.end(false)
        },
        async (e: unknown) => {
          // once the file has begun, the only way to say it is incomplete is to break it off
          if (wrote) await writer.abort(e).catch(() => {})
          else refuse(e)
          run.end(true)
        },
      )
      try {
        await begun
      } catch (e) {
        throw rethrow(run.engine.connector, e)
      }
      return c.body(pipe.readable, 200, {
        'Content-Type': ticket.mimeType,
        'Content-Disposition': attachment(ticket.filename),
        'Cache-Control': 'no-store',
      })
    }),
  )

  /** POST databases/:db/import: the body is a script; the answer is one event per line */
  routes.post(
    '/databases/:db/import',
    neutral(async (c) => {
      const q = parse(EngineImportQuery, c.req.query())
      const limits = uploadLimits(c)
      const tr = c.get('tr')
      if (Number(c.req.header('content-length') ?? '0') > limits.maxSize) throw tooLarge(c)
      const { scope, ref } = namespaceOf(c)
      const run = await dedicated(c, scope)
      let ctx: EngineCtx
      try {
        ctx = await engineCtxOf(c, run.session, run.request)
        ctx.need('import.nativeDump')
      } catch (e) {
        run.end(false)
        throw rethrow(run.engine.connector, e)
      }
      const port = ctx.port('nativeDump')
      const pipe = new TransformStream<Uint8Array, Uint8Array>()
      const writer = pipe.writable.getWriter()
      const encoder = new TextEncoder()
      // Events are never waited for: the client may still be sending the script and not reading yet.
      // What is queued is bounded: issues beyond the limit are counted, progress is thinned out.
      const send = (event: EngineImportEvent) => {
        void writer.write(encoder.encode(`${JSON.stringify(event)}\n`)).catch(() => {})
      }
      const MAX_ISSUES = 1000
      let issues = 0
      let last = 0
      let progress = { bytes: 0, statements: 0, records: 0, errors: 0 }
      const work = async () => {
        let broken = false
        try {
          const input = uploadBody(c.req.raw.body, limits)
          for await (const item of port.import(run.session, input, {
            scope: ref,
            onError: q.onError,
            ...(q.options !== undefined ? { options: q.options } : {}),
            signal: run.signal,
            onProgress(p) {
              progress = p
              const now = Date.now()
              if (now - last < 250) return
              last = now
              send({ type: 'progress', ...p })
            },
          })) {
            if (item.kind === 'error') {
              issues++
              if (issues <= MAX_ISSUES) send({ type: 'issue', line: item.line ?? null, error: item.error })
            } else if (item.kind === 'notice') {
              // a failure message in its place is a warning here: the error that ends the stream follows
              send({
                type: 'notice',
                level: item.level === 'error' ? 'warning' : item.level,
                message: item.message,
              })
            } else if (item.kind === 'done') {
              send({ type: 'progress', ...progress })
              send({
                type: 'done',
                ok: issues === 0,
                statements: progress.statements,
                records: progress.records,
                errors: issues,
                message: item.message,
              })
            }
          }
        } catch (e) {
          broken = true
          const why = run.reason()
          const engineError = run.engine.connector.normaliseError(e)
          const error =
            why === 'timeout'
              ? // i18n-new: import over the engine-neutral API
                { kind: 'timeout', message: tr.gettext('The import ran longer than ExecTimeLimit allows.') }
              : why === 'cancelled'
                ? // i18n-new: import over the engine-neutral API
                  { kind: 'cancelled', message: tr.gettext('The import was cancelled.') }
                : e instanceof UploadLimitError
                  ? { kind: 'too-large', message: e.message }
                  : engineError !== null
                    ? { kind: engineError.kind, message: engineError.message }
                    : { kind: 'other', message: e instanceof Error ? e.message : String(e) }
          if (e instanceof UploadLimitError) run.stop('cancelled')
          send({ type: 'failed', error })
        } finally {
          await writer.close().catch(() => {})
          run.end(broken)
        }
      }
      void work()
      return c.body(pipe.readable, 200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-store',
      })
    }),
  )

  /** A file the server reads row by row (ODS, XML, MediaWiki): its first table, into the container. */
  async function importRows(
    c: Ctx,
    ctx: EngineCtx,
    run: { session: Session; signal: AbortSignal },
    container: ObjectRef,
    q: EngineBulkImportQuery,
    body: AsyncIterable<Uint8Array>,
  ): Promise<number> {
    const parts: Uint8Array[] = []
    for await (const part of body) parts.push(part)
    const options = q.options ?? {}
    const flag = (v: unknown, def: boolean) =>
      v === undefined ? def : v === true || v === 'true' || v === '1'
    try {
      const tables = await readRowTables(q.format, Buffer.concat(parts), {
        columns: flag(options.columns, true),
        tr: c.get('tr'),
      })
      const first = tables[0]
      if (first === undefined) return 0
      // the export writes NULL as the text NULL in all three
      const nullText = typeof options.null === 'string' && options.null !== '' ? options.null : 'NULL'
      return await insertRows(ctx, run.session, container, first, {
        ...(q.fields !== undefined ? { fields: q.fields } : {}),
        nullText,
        signal: run.signal,
      })
    } catch (e) {
      if (e instanceof RowImportError) throw new ValidationError(e.message)
      throw e
    }
  }

  /** POST …/<kind>s/:name/import: the body is a file of a bulk format */
  const bulkImport = neutral(async (c) => {
    const q = parse(EngineBulkImportQuery, c.req.query())
    const limits = uploadLimits(c)
    if (Number(c.req.header('content-length') ?? '0') > limits.maxSize) throw tooLarge(c)
    const at = containerOf(c, neutralEngine(c).engine)
    // i18n-new: API error (phpMyAdmin has no JSON API)
    if (at === null) throw new NotFoundError(c.get('tr').gettext('Not found.'))
    const run = await dedicated(c, at.scope)
    let broken = false
    try {
      const ctx = await engineCtxOf(c, run.session, run.request)
      const port = ctx.engine.feature('nativeDump')
      const takes = engineFormatsOf(ctx, port).filter((f) => f.exportOnly !== true)
      if (!takes.some((f) => f.id === q.format) && isRowImport(q.format) && ctx.caps.has('edit.rows')) {
        const body: EngineBulkImportResponse = {
          records: await importRows(c, ctx, run, at.ref, q, uploadBody(c.req.raw.body, limits)),
        }
        return c.json(body)
      }
      ctx.need('import.bulk')
      const bulkImport = port?.bulkImport?.bind(port)
      if (bulkImport === undefined) throw unsupported(c, 'import.bulk')
      if (!takes.some((f) => f.id === q.format)) {
        throw notOneOf(
          c,
          'format',
          takes.map((f) => f.id),
        )
      }
      const stored = await bulkImport(run.session, uploadBody(c.req.raw.body, limits), {
        container: at.ref,
        format: q.format,
        ...(q.fields !== undefined ? { fields: q.fields } : {}),
        ...(q.onConflict !== undefined ? { onConflict: q.onConflict } : {}),
        ...(q.options !== undefined ? { options: q.options } : {}),
        signal: run.signal,
      })
      const body: EngineBulkImportResponse = typeof stored === 'number' ? { records: stored } : { ...stored }
      return c.json(body)
    } catch (e) {
      broken = true
      if (e instanceof UploadLimitError) throw tooLarge(c)
      throw rethrow(run.engine.connector, e)
    } finally {
      run.end(broken)
    }
  })
  // a path that is not a container of the engine (another depth, another word) is another route's
  for (const ns of ['/databases/:db', '/databases/:db/schemas/:schema']) {
    routes.post(`${ns}/:kinds/:name/import`, (c, next) => {
      const neutralServer = c.get('deps').engines.neutral(c.get('serverIndex')) !== null
      return neutralServer && containerOf(c, neutralEngine(c).engine) === null ? next() : bulkImport(c, next)
    })
  }
}
