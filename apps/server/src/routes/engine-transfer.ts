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
import type { CapabilityKey, ObjectRef } from '@bettermyadmin/engine-api'
import type { Scope, Session } from '@bettermyadmin/engine-api/server'
import type { Context, Hono, MiddlewareHandler } from 'hono'
import {
  type EngineCtx,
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
import {
  COMPRESSION_MIME,
  COMPRESSION_SUFFIX,
  UploadLimitError,
  attachment,
  expandFilename,
  packingSink,
  uploadBody,
} from '../engines/transfer.ts'
import { PROCESS_TIME_ZONE } from '../export/service.ts'
import { NotFoundError, ValidationError } from '../http/errors.ts'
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
async function dedicated(c: Ctx, scope: Scope) {
  const { engine } = neutralEngine(c)
  const request = openRequest(c, scope)
  let session: Session
  try {
    session = await engine.connector.openDedicated(request)
  } catch (e) {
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
    },
  }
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
          import:
            port !== null && has('import.nativeDump') ? (port.importOptions?.(ctx.session) ?? []) : null,
          bulk:
            port !== null && (has('export.bulk') || has('import.bulk'))
              ? (port.bulkFormats?.(ctx.session) ?? null)
              : null,
          compressions: compressions(c),
          filenameTemplates: {
            database: cfg.Export.file_template_database,
            table: cfg.Export.file_template_table,
          },
          maxUploadSize: cfg.MaxUploadSize,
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
      } else {
        if ('container' in job.source) {
          const ref = refOf(c, job.source.container)
          table = ref.path[ref.path.length - 1]?.name ?? ''
        }
        extension = job.format === 'csv' ? 'csv' : job.format === 'text' ? 'txt' : job.format
        mimeType = job.format === 'csv' ? 'text/csv' : 'text/plain'
      }
      await withEngine(c, scope, async (ctx) => {
        ctx.need(job.kind === 'dump' ? 'export.nativeDump' : 'export.bulk')
        const port = ctx.port('nativeDump')
        if (job.kind === 'bulk') {
          if (port.bulkExport === undefined) throw unsupported(c, 'export.bulk')
          const formats = port.bulkFormats?.(ctx.session) ?? []
          if (!formats.some((f) => f.id === job.format)) {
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
                [{ path: 'source.query.text', message: 'must be a statement that reads' }],
              )
            }
          }
        }
      })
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
      try {
        ctx = await engineCtxOf(c, run.session, run.request)
        ctx.need(job.kind === 'dump' ? 'export.nativeDump' : 'export.bulk')
      } catch (e) {
        run.end(false)
        throw rethrow(run.engine.connector, e)
      }
      const port = ctx.port('nativeDump')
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
        if (job.kind === 'dump') {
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
              send({ type: 'notice', level: item.level, message: item.message })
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
      ctx.need('import.bulk')
      const port = ctx.port('nativeDump')
      const bulkImport = port.bulkImport?.bind(port)
      if (bulkImport === undefined) throw unsupported(c, 'import.bulk')
      const records = await bulkImport(run.session, uploadBody(c.req.raw.body, limits), {
        container: at.ref,
        format: q.format,
        ...(q.fields !== undefined ? { fields: q.fields } : {}),
        ...(q.options !== undefined ? { options: q.options } : {}),
        signal: run.signal,
      })
      return c.json({ records } satisfies EngineBulkImportResponse)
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
