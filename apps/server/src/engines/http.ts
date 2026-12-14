import type { Executed } from '@bettermyadmin/contracts'
import {
  type CapabilityKey,
  type CapabilitySet,
  type EngineError,
  type ObjectRef,
  type RecordId,
  type RefSegment,
  isCapabilityKey,
  parseCapabilities,
  refKey,
} from '@bettermyadmin/engine-api'
import type {
  Connector,
  Engine,
  FeatureKey,
  FeaturePorts,
  ObjectKindSpec,
  OpenRequest,
  Scope,
  Session,
  StatementLog,
} from '@bettermyadmin/engine-api/server'
import { mysqlErrorOf } from '@bettermyadmin/engine-mysql'
import { sprintf } from '@bettermyadmin/i18n'
import type { Context } from 'hono'
import { BmaError, MysqlError, ValidationError } from '../http/errors.ts'
import type { ServerEnv } from '../routes/server.ts'
import { hmacSha256Hex, safeEqual } from '../session/crypto.ts'

/**
 * The request side of the engine-neutral API (docs/architecture/18-multi-engine.md): a session of
 * the server's engine for the request, the error envelope of an engine, the refusal of what an
 * engine or a connection does not have, and the signature on record identities.
 */

// biome-ignore lint/suspicious/noExplicitAny: any route path/input
type Ctx = Context<ServerEnv, any, any>

const STATUS: Partial<Record<EngineError['kind'], number>> = {
  auth: 401,
  permission: 403,
  'not-found': 404,
  conflict: 409,
  connection: 502,
  timeout: 504,
  // locked by someone else: nothing was done, the same request can be made again
  busy: 503,
}

/** An engine's error as the JSON envelope: `ENGINE_ERROR` with the engine and the neutral kind. */
export class EngineHttpError extends BmaError {
  readonly engineError: EngineError
  constructor(e: EngineError) {
    super('ENGINE_ERROR', e.message, STATUS[e.kind] ?? 400, {
      engine: e.engine,
      kind: e.kind,
      ...(e.detail !== null ? { detail: e.detail } : {}),
      ...(e.hint !== null ? { hint: e.hint } : {}),
      ...(e.sqlState !== null ? { sqlstate: e.sqlState } : {}),
      ...(e.position !== null ? { position: e.position } : {}),
      ...(e.line !== null ? { line: e.line } : {}),
      ...(e.docUrl !== null ? { docUrl: e.docUrl } : {}),
    })
    this.engineError = e
  }
}

/** The engine of the server, or this connection, does not have what was asked for. */
export class UnsupportedError extends BmaError {
  constructor(message: string, capability?: string) {
    super('UNSUPPORTED', message, 404, capability !== undefined ? { capability } : {})
  }
}

/** Rethrows what an engine threw as its envelope; anything else as it is. */
export function rethrow(connector: Connector, e: unknown): never {
  // a statement the MySQL connection layer refused, in the page services' form (`MYSQL_ERROR`):
  // the neutral API answers with every engine's envelope
  if (e instanceof MysqlError) {
    const ee = mysqlErrorOf(e)
    if (ee !== null) throw new EngineHttpError(ee)
  }
  if (e instanceof BmaError) throw e
  const ee = connector.normaliseError(e)
  if (ee !== null) throw new EngineHttpError(ee)
  throw e
}

export interface EngineCtx {
  engine: Engine
  session: Session
  caps: CapabilitySet
  serverIndex: number
  /** What `Connector.cancel` and a dedicated session need: the login's request in the same scope. */
  request: OpenRequest
  /** Refuses with UNSUPPORTED unless the connection has the capability. */
  need(key: CapabilityKey): void
  /** The engine's optional port, or the UNSUPPORTED refusal. */
  port<K extends FeatureKey>(key: K): FeaturePorts[K]
}

/**
 * The object kinds the engine has forms for, each with the actions this connection has the
 * capability for: a form is offered where its change would be accepted (`structure.create` for a
 * new object, `structure.alter` for a changed or dropped one, `structure.rename` for a new name).
 * A connection that may not change its database (a SQLite file opened read-only) has the kinds,
 * so that their objects are listed, and none of the actions.
 */
export function formKinds(ctx: EngineCtx): ObjectKindSpec[] {
  const ddl = ctx.engine.feature('ddl')
  if (ddl === null) return []
  const needs: Record<string, CapabilityKey> = {
    create: 'structure.create',
    alter: 'structure.alter',
    drop: 'structure.alter',
    rename: 'structure.rename',
  }
  return ddl.kinds(ctx.session).map((k) => {
    const actions = k.actions.filter((a) => needs[a] === undefined || ctx.caps.has(needs[a]))
    return actions.length === k.actions.length ? k : { ...k, actions }
  })
}

const notNeutral = (c: Ctx) =>
  // i18n-new: API error of the engine-neutral API (phpMyAdmin has one engine)
  new UnsupportedError(c.get('tr').gettext("This is not available for this server's database engine."))

/** The whole engine of the request's server, or the UNSUPPORTED refusal (a MySQL server: its own pages). */
export function neutralEngine(c: Ctx): { engine: Engine } {
  const { engines } = c.get('deps')
  const s = c.get('serverIndex')
  const engine = engines.neutral(s)
  if (engine === null) throw notNeutral(c)
  return { engine }
}

/**
 * The answer of a neutral handler, or of the MySQL page services where they have the route too.
 *
 * A MySQL-family server that asks for the neutral API (`Servers[i].neutral_api`) still has every
 * page service, and some of their routes are spelled like a neutral one the MySQL engine has no
 * port for (`GET status`, `GET replication`, `POST privileges`) or like a container that does not
 * exist (`GET databases/:db/views/form`). What the neutral handler refuses as absent (404) is
 * offered to the routes after it; when none of them has the path, the refusal stands.
 */
export async function orMysqlPages(
  c: Ctx,
  next: () => Promise<void>,
  handler: (c: Ctx) => Promise<Response>,
): Promise<Response | undefined> {
  if (!c.get('deps').engines.mysqlPages(c.get('serverIndex'))) return handler(c)
  try {
    return await handler(c)
  } catch (e) {
    if (!(e instanceof BmaError) || e.status !== 404) throw e
    // the route that answers when no other does (app.ts) gives this refusal in place of its own
    c.set('neutralRefusal', e)
    await next()
    return undefined
  }
}

const statementLog = (executed: Executed[]): StatementLog => ({
  record: (entry) => {
    executed.push({
      sql: entry.query.text,
      ms: Math.round(entry.ms),
      ...(entry.label !== undefined ? { label: entry.label } : {}),
      ...(entry.redacted === true ? { redacted: true } : {}),
    })
  },
})

/** The login's open request in a scope. */
export function openRequest(c: Ctx, scope: Scope): OpenRequest {
  return c.get('deps').engines.openRequest(
    c.get('session').id,
    c.get('serverIndex'),
    c.get('creds'),
    scope,
    statementLog(c.get('executed')),
    // the MySQL pages name the login's connection by it too: one link for a request of both
    c.get('language').mysqlLocale,
  )
}

const scopeKey = (scope: Scope): string =>
  scope.level === 'server' ? '' : JSON.stringify(scope.path.map((p) => [p.kind, p.name]))

/** The capabilities of the login's connection in a scope, computed once per login and database. */
async function capabilities(c: Ctx, engine: Engine, session: Session, scope: Scope): Promise<CapabilitySet> {
  const login = c.get('session').servers[String(c.get('serverIndex'))]
  // what decides is the database, not the schema
  const key = scope.level === 'server' ? '' : (scope.path[0]?.name ?? '')
  const cache = login?.cache?.engineCaps as Record<string, string[]> | undefined
  const known = cache?.[key]
  if (known !== undefined) return parseCapabilities(known.filter(isCapabilityKey))
  const caps = await engine.capabilities(session)
  if (login !== undefined) {
    login.cache ??= {}
    login.cache.engineCaps = { ...(cache ?? {}), [key]: caps.toJSON() }
  }
  return caps
}

/**
 * Runs `fn` with a pooled session of the server's engine in `scope`. The successor of `withDb` for
 * the engine-neutral pages: what the engine throws becomes the ENGINE_ERROR envelope.
 */
export async function withEngine<T>(c: Ctx, scope: Scope, fn: (ctx: EngineCtx) => Promise<T>): Promise<T> {
  const { engine } = neutralEngine(c)
  const request = openRequest(c, scope)
  let session: Session | undefined
  try {
    session = await engine.connector.open(request)
    const caps = await capabilities(c, engine, session, scope)
    return await fn(engineCtx(c, engine, session, caps, request))
  } catch (e) {
    throw rethrow(engine.connector, e)
  } finally {
    session?.release()
  }
}

/** The context of a session the caller holds (a console tab's). */
export async function engineCtxOf(c: Ctx, session: Session, request: OpenRequest): Promise<EngineCtx> {
  const { engine } = neutralEngine(c)
  const caps = await capabilities(c, engine, session, request.scope)
  return engineCtx(c, engine, session, caps, request)
}

function engineCtx(
  c: Ctx,
  engine: Engine,
  session: Session,
  caps: CapabilitySet,
  request: OpenRequest,
): EngineCtx {
  return {
    engine,
    session,
    caps,
    serverIndex: c.get('serverIndex'),
    request,
    need(key) {
      if (!caps.has(key)) throw unsupported(c, key)
    },
    port(key) {
      const port = engine.feature(key)
      if (port === null) throw unsupported(c, key)
      return port
    },
  }
}

export const unsupported = (c: Ctx, what: string) =>
  new UnsupportedError(
    // i18n-new: API error of the engine-neutral API (phpMyAdmin has one engine)
    c
      .get('tr')
      .gettext('This server, or your account on it, does not support this operation.'),
    what,
  )

export { scopeKey }

// ── scopes and references from the path ────────────────────────────────────────────────────────

/** The namespace of the path (`databases/:db[/schemas/:schema]`) as a scope and a reference. */
export function namespaceOf(c: Ctx): { scope: Scope; ref: ObjectRef } {
  const path: RefSegment[] = []
  const db = c.req.param('db')
  const schema = c.req.param('schema')
  if (db !== undefined) path.push({ kind: 'database', name: db })
  if (schema !== undefined) path.push({ kind: 'schema', name: schema })
  const ref: ObjectRef = { server: c.get('serverIndex'), path }
  return { scope: path.length === 0 ? { level: 'server' } : { level: 'namespace', path }, ref }
}

/** The scope a reference is reached in: its namespace levels, as the engine's descriptor orders them. */
export function scopeOfRef(engine: Engine, ref: ObjectRef): Scope {
  const levels = engine.descriptor.namespaces as readonly string[]
  const path: RefSegment[] = []
  for (const [i, segment] of ref.path.entries()) {
    if (levels[i] !== segment.kind) break
    path.push(segment)
  }
  return path.length === 0 ? { level: 'server' } : { level: 'namespace', path }
}

/**
 * The record container of the path (`…/<kind>s/:name`): the kind is one the engine's descriptor
 * declares, else the path is not one of this engine's and the answer is null.
 */
export function containerOf(c: Ctx, engine: Engine): { scope: Scope; ref: ObjectRef } | null {
  const kinds = c.req.param('kinds') ?? ''
  const name = c.req.param('name') ?? ''
  const kind = kinds.endsWith('s') ? kinds.slice(0, -1) : ''
  if (name === '' || !engine.descriptor.containers.includes(kind)) return null
  const ns = namespaceOf(c)
  if (ns.ref.path.length !== engine.descriptor.namespaces.length) return null
  return { scope: ns.scope, ref: { server: ns.ref.server, path: [...ns.ref.path, { kind, name }] } }
}

// ── record identities ──────────────────────────────────────────────────────────────────────────

function signature(c: Ctx, container: ObjectRef, id: RecordId): string {
  const session = c.get('session')
  const user = session.servers[String(c.get('serverIndex'))]?.user ?? ''
  const { cfg } = c.get('deps')
  // the secret of signed SQL (query/signature.ts): the session's, with the installation's
  return hmacSha256Hex(
    session.hmacSecret + cfg.blowfish_secret,
    ['record', user, refKey(container), id].join('\u0000'),
  ).slice(0, 40)
}

/** A record identity as the client holds it: the engine's identity with the server's signature. */
export function recordToken(c: Ctx, container: ObjectRef, id: RecordId): string
export function recordToken(c: Ctx, container: ObjectRef, id: RecordId | null): string | null
export function recordToken(c: Ctx, container: ObjectRef, id: RecordId | null): string | null {
  return id === null ? null : `${signature(c, container, id)}.${id}`
}

/** The engine's identity of a token issued to this login for this container; anything else is refused. */
export function recordId(c: Ctx, container: ObjectRef, token: string): RecordId {
  const at = token.indexOf('.')
  const id = at < 0 ? '' : token.slice(at + 1)
  if (id === '' || !safeEqual(token.slice(0, at), signature(c, container, id))) {
    // i18n-new: API error of the engine-neutral API (phpMyAdmin has one engine)
    throw new ValidationError(c.get('tr').gettext('The record identity is not valid. Reload the page.'))
  }
  return id
}

/** The refusal of a value that is not one of those a request member takes. */
export function notOneOf(c: Context<ServerEnv>, member: string, values: readonly string[]): ValidationError {
  const tr = c.get('tr')
  // i18n-new: API error of the engine-neutral API (phpMyAdmin has one engine)
  return new ValidationError(sprintf(tr.gettext('%s: one of %s'), member, values.join(', ')))
}
