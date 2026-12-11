import {
  EngineCompareRequest,
  type EngineCompareResponse,
  type EngineNativeQuery,
  type EngineOptionSpecs,
  type EngineReplicationActionKinds,
  EngineReplicationActionRequest,
  type EngineStatements,
} from '@bettermyadmin/contracts'
import type { NativeQuery, ObjectRef, RefSegment } from '@bettermyadmin/engine-api'
import type { ReplicationActions, Scope, Session } from '@bettermyadmin/engine-api/server'
import type { Context, Hono, MiddlewareHandler } from 'hono'
import { loginCredentials } from '../auth/session-login.ts'
import { type EngineCtx, namespaceOf, rethrow, unsupported, withEngine } from '../engines/http.ts'
import { AuthRequiredError, NotFoundError, ValidationError } from '../http/errors.ts'
import { parseJson } from '../http/validate.ts'
import type { ServerEnv } from './server.ts'

/**
 * Comparing two namespaces, and the actions of the replication page
 * (packages/contracts/src/engine-compare.ts). A comparison reads both sides and runs nothing; its
 * source may be another server of the same engine the session is logged in to.
 */

type Ctx = Context<ServerEnv>
type Neutral = (handler: (c: Ctx) => Promise<Response>) => MiddlewareHandler<ServerEnv>

const scopeOf = (path: readonly RefSegment[]): Scope => ({
  level: 'namespace',
  path: path.map((p) => ({ kind: p.kind, name: p.name })),
})

const wire = (list: readonly NativeQuery[]): EngineStatements => ({
  statements: list.map(
    (q): EngineNativeQuery => ({
      language: q.language,
      text: q.text,
      ...(q.params ? { params: [...q.params] } : {}),
    }),
  ),
})

/** Runs `fn` with a session on another server the login holds, in the scope of `path`. */
async function withSource<T>(
  c: Ctx,
  target: EngineCtx,
  server: number,
  path: readonly RefSegment[],
  fn: (session: Session) => Promise<T>,
): Promise<T> {
  const { engines, credBox } = c.get('deps')
  const tr = c.get('tr')
  let engine: ReturnType<typeof engines.neutral>
  try {
    engine = engines.neutral(server)
  } catch {
    // i18n-new: API error (phpMyAdmin has no JSON API)
    throw new NotFoundError(tr.gettext('Invalid server index!'))
  }
  if (engine === null || engine.id !== target.engine.id)
    throw new ValidationError(
      // i18n-new: schema comparison (phpMyAdmin has none)
      tr.gettext('The two sides of a comparison must be servers of the same database engine.'),
    )
  const login = c.get('session').servers[String(server)]
  const creds = login?.twoFactorOk ? loginCredentials(credBox, login) : null
  // the source is read with the login the session holds there: without one, there is nothing to read with
  if (creds === null) throw new AuthRequiredError()
  const request = engines.openRequest(c.get('session').id, server, creds, scopeOf(path), {
    record: () => {},
  })
  let session: Session | undefined
  try {
    session = await engine.connector.open(request)
    const caps = await engine.capabilities(session)
    if (!caps.has('structure.compare')) throw unsupported(c, 'structure.compare')
    return await fn(session)
  } catch (e) {
    throw rethrow(engine.connector, e)
  } finally {
    session?.release()
  }
}

export function registerCompareRoutes(routes: Hono<ServerEnv>, neutral: Neutral): void {
  routes.get(
    '/compare/options',
    neutral((c) =>
      withEngine(c, { level: 'server' }, async (ctx): Promise<EngineOptionSpecs> => {
        ctx.need('structure.compare')
        return { options: ctx.port('compare').compareOptions(ctx.session) }
      }).then((body) => c.json(body)),
    ),
  )

  routes.post(
    '/compare',
    neutral(async (c) => {
      const req = await parseJson(c, EngineCompareRequest)
      const here = c.get('serverIndex')
      const targetRef: ObjectRef = { server: here, path: req.target }
      const sourceServer = req.source.server ?? here
      const sourceRef: ObjectRef = { server: sourceServer, path: req.source.path }
      const body = await withEngine(c, scopeOf(req.target), async (ctx): Promise<EngineCompareResponse> => {
        ctx.need('structure.compare')
        const port = ctx.port('compare')
        const result = await withSource(c, ctx, sourceServer, req.source.path, (source) =>
          port.compare(
            { session: source, scope: sourceRef },
            { session: ctx.session, scope: targetRef },
            req.options ?? {},
          ),
        )
        return {
          differences: result.differences.map((d) => ({ ...d })),
          statements: result.statements.map((st) => ({
            query: { language: st.query.language, text: st.query.text },
            safety: [...st.safety],
            note: st.note,
            object: st.object,
          })),
          warnings: [...result.warnings],
          refused: [...result.refused],
        }
      })
      return c.json(body)
    }),
  )

  // ── replication actions ──────────────────────────────────────────────────────────────────────

  const actions = (c: Ctx, ctx: EngineCtx): ReplicationActions => {
    ctx.need('replication')
    const port = ctx.port('replication') as Partial<ReplicationActions> | null
    if (
      typeof port?.actionKinds !== 'function' ||
      typeof port.previewAction !== 'function' ||
      typeof port.applyAction !== 'function'
    )
      throw unsupported(c, 'replication')
    return port as ReplicationActions
  }

  for (const ns of ['', '/databases/:db']) {
    routes.get(
      `${ns}/replication/actions`,
      neutral((c) =>
        withEngine(c, namespaceOf(c).scope, async (ctx): Promise<EngineReplicationActionKinds> => {
          const kinds = actions(c, ctx).actionKinds(ctx.session)
          return {
            kinds: kinds.map((k) => ({
              kind: k.kind,
              label: k.label,
              actions: k.actions.map((a) => ({
                id: a.id,
                label: a.label,
                ...(a.destructive ? { destructive: true } : {}),
                properties: a.properties.map((p) => ({ ...p })),
              })),
            })),
          }
        }).then((body) => c.json(body)),
      ),
    )
    for (const [tail, apply] of [
      ['preview', false],
      ['apply', true],
    ] as const) {
      routes.post(
        `${ns}/replication/actions/${tail}`,
        neutral(async (c) => {
          const req = await parseJson(c, EngineReplicationActionRequest)
          const body = await withEngine(c, namespaceOf(c).scope, async (ctx) => {
            const port = actions(c, ctx)
            const request = {
              kind: req.kind,
              action: req.action,
              ...(req.name !== undefined ? { name: req.name } : {}),
              values: req.values,
            }
            return wire(
              apply
                ? await port.applyAction(ctx.session, request)
                : await port.previewAction(ctx.session, request),
            )
          })
          return c.json(body)
        }),
      )
    }
  }
}
