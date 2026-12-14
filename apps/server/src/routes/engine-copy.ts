import {
  type EngineCopyOptions,
  type EngineCopyResult,
  EngineObjectCopyRequest,
  EngineRefRequest,
} from '@bettermyadmin/contracts'
import type { Cell, NativeQuery, ObjectRef } from '@bettermyadmin/engine-api'
import type { DdlPort, ObjectCopy, Scope } from '@bettermyadmin/engine-api/server'
import type { Context, Hono, MiddlewareHandler } from 'hono'
import { type EngineCtx, namespaceOf, rethrow, unsupported, withEngine } from '../engines/http.ts'
import { ValidationError } from '../http/errors.ts'
import { parseJson } from '../http/validate.ts'
import { statements } from './engine-admin.ts'
import { dedicated } from './engine-transfer.ts'
import type { ServerEnv } from './server.ts'

/**
 * Copies of a record container or a database (`DdlPort.copy`, capability `structure.duplicate`):
 *
 *   POST [db]objects/copy/options   the switches of a copy of the object and the contents it takes
 *   POST [db]objects/copy/preview   the statements, run nothing
 *   POST [db]objects/copy           runs the copy
 *
 * The engine copies what it can by itself. A copy it cannot make, the server makes through the
 * dump (`DdlPort.copyByDump`): the dump of the source is loaded into the target as it is written,
 * on two connections of their own. That is a database's structure only, a database another
 * connection is using (the engine refuses it as `busy`), and a container into a namespace of
 * another database where an engine's connection reaches one database (PostgreSQL), under the
 * same schema and name; an engine whose port has `copiesBetweenDatabases` (SQLite, which attaches
 * the other file) makes that copy itself, under any name. A database the server created for a dump that then failed is dropped.
 */

type Ctx = Context<ServerEnv>
type Neutral = (handler: (c: Ctx) => Promise<Response>) => MiddlewareHandler<ServerEnv>

type Plan = 'engine' | 'database-dump' | 'container-dump'

const isDatabase = (r: ObjectRef) => r.path.length === 1 && r.path[0]?.kind === 'database'

const sameTail = (a: ObjectRef, b: ObjectRef) =>
  a.path.length === b.path.length &&
  a.path.every((p, i) => i === 0 || (p.kind === b.path[i]?.kind && p.name === b.path[i]?.name))

/** The engine's dump port when the connection exports and imports dumps and the engine says how to copy by one. */
function dumpOf(ctx: EngineCtx, ddl: DdlPort) {
  const port = ctx.engine.feature('nativeDump')
  if (port === null || ddl.copyByDump === undefined) return null
  if (!ctx.caps.has('export.nativeDump') || !ctx.caps.has('import.nativeDump')) return null
  return { port, options: ddl.copyByDump.bind(ddl) }
}

function planOf(c: Ctx, ctx: EngineCtx, ddl: DdlPort, copy: ObjectCopy): Plan {
  const tr = c.get('tr')
  if (isDatabase(copy.source) !== isDatabase(copy.target)) {
    // i18n-new: copy over the engine-neutral API
    throw new ValidationError(tr.gettext('A database is copied to a database, a table to a table.'))
  }
  if (isDatabase(copy.source)) {
    // i18n-new: copy over the engine-neutral API
    if (copy.content === 'data')
      // i18n-new: a copy of data only is refused: a database copy always brings its structure
      throw new ValidationError(tr.gettext('A database is copied with its structure.'))
    if (copy.content === 'structure') {
      if (dumpOf(ctx, ddl) === null) throw unsupported(c, 'export.nativeDump')
      return 'database-dump'
    }
    return 'engine'
  }
  // an engine whose connection reaches one database copies into another only through the dump,
  // unless its port says it copies between databases by itself (`copiesBetweenDatabases`)
  const oneDatabase =
    ctx.engine.descriptor.namespaces.length > 1 && ctx.engine.descriptor.namespaces[0] === 'database'
  if (
    oneDatabase &&
    ddl.copiesBetweenDatabases !== true &&
    copy.source.path[0]?.name !== copy.target.path[0]?.name
  ) {
    if (!sameTail(copy.source, copy.target)) {
      throw new ValidationError(
        // i18n-new: copy over the engine-neutral API
        tr.gettext('A table is copied into another database under the same schema and name.'),
      )
    }
    if (dumpOf(ctx, ddl) === null) throw unsupported(c, 'export.nativeDump')
    return 'container-dump'
  }
  return 'engine'
}

const scopeOf = (r: ObjectRef): Scope => ({ level: 'namespace', path: r.path.slice(0, 1) })

const comment = (language: string, text: string): NativeQuery => ({ language, text: `-- ${text}` })

/** The dump of `objects` in `from`, loaded into `into` as it is written. */
async function pipeDump(
  c: Ctx,
  ctx: EngineCtx,
  from: Scope,
  objects: readonly ObjectRef[],
  options: Readonly<Record<string, Cell>>,
  into: ObjectRef,
): Promise<void> {
  const port = ctx.port('nativeDump')
  const src = await dedicated(c, from)
  let dst: Awaited<ReturnType<typeof dedicated>>
  try {
    dst = await dedicated(c, scopeOf(into))
  } catch (e) {
    src.end(false)
    throw e
  }
  const pipe = new TransformStream<Uint8Array, Uint8Array>(
    undefined,
    { highWaterMark: 16 },
    { highWaterMark: 16 },
  )
  const writer = pipe.writable.getWriter()
  const encoder = new TextEncoder()
  let broken = false
  const exporting = port
    .export(
      src.session,
      { objects: [...objects], options: { ...options }, signal: src.signal },
      { write: (chunk) => writer.write(typeof chunk === 'string' ? encoder.encode(chunk) : chunk) },
    )
    .then(
      () => writer.close(),
      async (e: unknown) => {
        await writer.abort(e).catch(() => {})
        throw e
      },
    )
  const failures: string[] = []
  const importing = (async () => {
    const reader = pipe.readable.getReader()
    async function* input(): AsyncIterable<Uint8Array> {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        yield value
      }
    }
    for await (const item of port.import(dst.session, input(), {
      scope: into,
      onError: 'stop',
      signal: dst.signal,
    })) {
      if (item.kind === 'error') failures.push(item.error.message)
    }
  })()
  try {
    const [out, back] = await Promise.allSettled([exporting, importing])
    if (out.status === 'rejected') throw out.reason
    if (back.status === 'rejected') throw back.reason
    if (failures.length > 0) {
      throw new ValidationError(
        // i18n-new: copy over the engine-neutral API
        `${c.get('tr').gettext('The copy failed while loading the dump:')} ${failures.slice(0, 3).join('; ')}`,
      )
    }
  } catch (e) {
    broken = true
    src.stop('cancelled')
    dst.stop('cancelled')
    throw rethrow(ctx.engine.connector, e)
  } finally {
    src.end(broken)
    dst.end(broken)
  }
}

export function registerCopyRoutes(
  routes: Hono<ServerEnv>,
  neutral: Neutral,
  refOf: (c: Ctx, path: readonly { kind: string; name: string }[] | undefined) => ObjectRef,
): void {
  const guarded =
    <T>(fn: (c: Ctx, ctx: EngineCtx, ddl: DdlPort) => Promise<T>) =>
    (c: Ctx): Promise<Response> =>
      withEngine(c, namespaceOf(c).scope, async (ctx) => {
        ctx.need('structure.duplicate')
        const ddl = ctx.port('ddl')
        if (ddl.copy === undefined || ddl.copyScript === undefined || ddl.copyOptions === undefined) {
          throw unsupported(c, 'structure.duplicate')
        }
        return fn(c, ctx, ddl)
      }).then((body) => c.json(body as object))

  for (const ns of ['', '/databases/:db']) {
    routes.post(
      `${ns}/objects/copy/options`,
      neutral(async (c) => {
        const ref = refOf(c, (await parseJson(c, EngineRefRequest)).ref)
        return guarded(async (_c, ctx, ddl): Promise<EngineCopyOptions> => {
          const options = await (ddl.copyOptions as NonNullable<DdlPort['copyOptions']>)(ctx.session, ref)
          const contents: EngineCopyOptions['contents'] = isDatabase(ref)
            ? ['structure_and_data', ...(dumpOf(ctx, ddl) !== null ? (['structure'] as const) : [])]
            : ['structure_and_data', 'structure', 'data']
          return { options: [...options], contents }
        })(c)
      }),
    )

    for (const [path, apply] of [
      ['objects/copy/preview', false],
      ['objects/copy', true],
    ] as const) {
      routes.post(
        `${ns}/${path}`,
        neutral(async (c) => {
          const req = await parseJson(c, EngineObjectCopyRequest)
          const copy: ObjectCopy = {
            source: refOf(c, req.source),
            target: refOf(c, req.target),
            content: req.content,
            ...(req.options !== undefined ? { options: req.options } : {}),
          }
          return guarded(async (c, ctx, ddl): Promise<EngineCopyResult> => {
            const tr = c.get('tr')
            const language = ctx.engine.descriptor.languages[0]?.id ?? ''
            let plan = planOf(c, ctx, ddl, copy)
            if (plan === 'engine') {
              if (!apply)
                return {
                  ...statements(
                    await (ddl.copyScript as NonNullable<DdlPort['copyScript']>)(ctx.session, copy),
                  ),
                  byDump: false,
                }
              try {
                return {
                  ...statements(await (ddl.copy as NonNullable<DdlPort['copy']>)(ctx.session, copy)),
                  byDump: false,
                }
              } catch (e) {
                // a database another connection is using, or one the server has no statement to
                // copy: through the dump, where the engine can
                const refused = ctx.engine.connector.normaliseError(e)
                const busy = refused?.kind === 'busy' || refused?.sqlState === '0A000'
                if (!busy || !isDatabase(copy.source) || dumpOf(ctx, ddl) === null) throw e
                plan = 'database-dump'
              }
            }
            const dump = dumpOf(ctx, ddl) as NonNullable<ReturnType<typeof dumpOf>>
            const options = dump.options(copy.content)
            if (plan === 'container-dump') {
              const shown = [
                // i18n-new: copy over the engine-neutral API
                comment(language, tr.gettext('The dump of the table is loaded into the other database.')),
              ]
              if (!apply) return { ...statements(shown), byDump: true }
              await pipeDump(c, ctx, scopeOf(copy.source), [copy.source], options, {
                server: copy.target.server,
                path: copy.target.path.slice(0, -1),
              })
              return { ...statements(shown), byDump: true }
            }
            const name = copy.target.path[0]?.name ?? ''
            const create = { ref: copy.target, before: null, after: { kind: 'database', values: { name } } }
            const shown = [
              ...(await ddl.script(ctx.session, create)),
              // i18n-new: copy over the engine-neutral API
              comment(language, tr.gettext('The dump of the database is loaded into the new one.')),
            ]
            if (!apply) return { ...statements(shown), byDump: true }
            await ddl.apply(ctx.session, create)
            try {
              await pipeDump(c, ctx, scopeOf(copy.source), [], options, copy.target)
            } catch (e) {
              const before = await ddl.properties(ctx.session, copy.target).catch(() => null)
              if (before !== null)
                await ddl.apply(ctx.session, { ref: copy.target, before, after: null }).catch(() => {})
              throw e
            }
            return { ...statements(shown), byDump: true }
          })(c)
        }),
      )
    }
  }
}
