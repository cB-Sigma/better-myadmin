import {
  EngineBrowseRequest,
  type EngineBrowseResponse,
  EngineCancelRequest,
  type EngineCancelResponse,
  type EngineChangesPreview,
  EngineChangesRequest,
  type EngineChangesResponse,
  EngineCloseRequest,
  type EngineContainerResolved,
  EngineCountRequest,
  EngineDefinitionQuery,
  type EngineDefinitionResponse,
  EngineExecuteRequest,
  type EngineKeepAliveResponse,
  type EngineRecord,
  EngineRecordRequest,
  type EngineRecordResponse,
  EngineReferencesRequest,
  type EngineReferencesResponse,
  type EngineReplacePreview,
  EngineReplaceRequest,
  type EngineReplaceResponse,
  type EngineScope,
  EngineSearchQuery,
  EngineTreeQuery,
  type EngineTreeResponse,
  type EngineTypesResponse,
  RefPath,
  type ServerScope,
} from '@bettermyadmin/contracts'
import {
  type CapabilityKey,
  type ChangeSet,
  type Count,
  type ObjectRef,
  type RecordData,
  type TreeNode,
  changeSetRequires,
  filterHasRaw,
  filterHasText,
  refShapeError,
  searchKindsOf,
} from '@bettermyadmin/engine-api'
import { FEATURE_KEYS, type Scope } from '@bettermyadmin/engine-api/server'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { cancelRun, closeConsoleTab, executeScript, keepConsoleTab } from '../engines/execute.ts'
import {
  type EngineCtx,
  EngineHttpError,
  containerOf,
  formKinds,
  namespaceOf,
  neutralEngine,
  openRequest,
  orMysqlPages,
  recordId,
  recordToken,
  rethrow,
  scopeKey,
  scopeOfRef,
  unsupported,
  withEngine,
} from '../engines/http.ts'
import { sharedStore, trackRecordChanges } from '../engines/tracking.ts'
import { NotFoundError, ValidationError } from '../http/errors.ts'
import { parse, parseJson } from '../http/validate.ts'
import { APP_VERSION, breadcrumbServerName, serverScope } from '../shell/scope.ts'
import { registerAdminRoutes } from './engine-admin.ts'
import { registerCompareRoutes } from './engine-compare.ts'
import { registerCopyRoutes } from './engine-copy.ts'
import { registerDesignerRoutes } from './engine-designer.ts'
import { registerEmptyRoutes } from './engine-empty.ts'
import { registerGlobalsRoutes } from './engine-globals.ts'
import { registerMarkRoutes } from './engine-marks.ts'
import { registerNormalizeRoutes } from './engine-normalize.ts'
import { registerSpatialRoutes } from './engine-spatial.ts'
import { registerStoreRoutes, withInputTransformations } from './engine-store.ts'
import { registerTransferRoutes } from './engine-transfer.ts'
import type { ServerEnv } from './server.ts'
import { withShell } from './shell.ts'

/**
 * The engine-neutral API (packages/contracts/src/engine.ts, docs/architecture/18-multi-engine.md):
 * the pages of a server whose engine is whole behind the ports of packages/engine-api. Nothing here
 * knows an engine; what an engine or a connection lacks is refused with UNSUPPORTED.
 *
 * Mounted before the MySQL page services. A request for a server those services own is passed on
 * to them untouched.
 */
export const engineRoutes = new Hono<ServerEnv>()

type Ctx = Context<ServerEnv>

/** A handler of the neutral pages: a server of the ported MySQL pages goes on to their routers. */
const neutral =
  (handler: (c: Ctx) => Promise<Response>): MiddlewareHandler<ServerEnv> =>
  (c, next) =>
    c.get('deps').engines.neutral(c.get('serverIndex')) === null ? next() : orMysqlPages(c, next, handler)

const query = (c: Ctx): Record<string, string> => c.req.query()

/** A reference from a path the client sent, in the shape of the server's engine. */
function refOf(c: Ctx, path: readonly { kind: string; name: string }[] | undefined): ObjectRef {
  const { engine } = neutralEngine(c)
  const ref: ObjectRef = { server: c.get('serverIndex'), path: path ?? [] }
  const wrong = refShapeError(ref, engine.descriptor.namespaces)
  if (wrong !== null) throw new ValidationError(wrong)
  return ref
}

// ── the server ─────────────────────────────────────────────────────────────────────────────────

/** GET /api/servers/:s: the server scope of the shell, for an engine-neutral server. */
engineRoutes.get(
  '/',
  neutral(async (c) => {
    const { cfg, engines } = c.get('deps')
    const s = c.get('serverIndex')
    const server = engines.configured(s)
    // a MySQL-family server keeps its page services: what they say of the flavour, of the account
    // and of the configuration storage is true here too
    const pages = engines.mysqlPages(s) ? await withShell(c, serverScope) : null
    const body: ServerScope = await withEngine(c, { level: 'server' }, async (ctx) => {
      const { identity } = ctx.session
      const account = await ctx.session.account?.()
      const user = account?.user ?? c.get('creds').user
      const privileged = account?.privileged ?? false
      return {
        index: s,
        name: breadcrumbServerName(server),
        host: server.host,
        verbose: server.verbose,
        authType: server.auth_type as ServerScope['authType'],
        version: identity.version,
        versionInt: identity.versionInt,
        versionComment: identity.comment,
        isMariaDb: pages?.isMariaDb ?? false,
        engine: ctx.engine.id,
        flavor: identity.flavor,
        caps: ctx.caps.toJSON(),
        namespaceLevels: [...ctx.engine.descriptor.namespaces],
        // the MySQL pages' privilege flags: theirs where the server has those pages; for another
        // engine only the first has a meaning
        capabilities: pages?.capabilities ?? {
          isSuperUser: privileged,
          isGrantUser: false,
          isCreateUser: false,
          hasBinaryLogs: false,
          trackerActive: false,
          centralColumns: false,
          columnComments: false,
          configurableMenus: false,
          currentUser: [user, ''],
        },
        // the server-level pages the neutral API covers
        tabs: [{ key: 'databases' }, ...(ctx.caps.has('query.native') ? [{ key: 'sql' as const }] : [])],
        appVersion: APP_VERSION,
        mysqlPages: pages !== null,
        neutral: {
          label: ctx.engine.descriptor.label,
          containers: [...ctx.engine.descriptor.containers],
          searchKinds: searchKindsOf(ctx.engine.descriptor, ctx.caps),
          languages: ctx.engine.descriptor.languages.map((l) => ({ ...l })),
          ports: FEATURE_KEYS.filter((k) => ctx.engine.feature(k) !== null),
          definitions: ctx.caps.has('structure.definitions'),
          definitionOptions: ctx.caps.has('structure.definitions')
            ? (ctx.engine.feature('definitions')?.options(ctx.session) ?? [])
                .filter((o) => o.type === 'boolean')
                .map((o) => o.name)
            : [],
          user,
          adminTabs: adminTabs(ctx, 'server'),
          exactCountLimit: cfg.ExactCountLimit,
          console: ctx.caps.has('query.session') ? engines.consoles.limits : null,
          ...(ctx.engine.descriptor.cancel === 'session' ? { cancelEndsSession: true } : {}),
        },
      }
    })
    void cfg
    return c.json(body)
  }),
)

// ── tree, search, completion, types ────────────────────────────────────────────────────────────

/** Each node with the actions the engine's object kinds have a form for (`TreeNode.actions`). */
function withActions(ctx: EngineCtx, nodes: readonly TreeNode[]): TreeNode[] {
  if (ctx.engine.feature('ddl') === null) return [...nodes]
  const byKind = new Map(formKinds(ctx).map((k) => [k.kind, k.actions as readonly string[]]))
  return nodes.map((node) => {
    const heading = node.group !== undefined
    // what an extension brought is the extension's to change
    if (node.features.includes('extension-member')) return node
    const all = byKind.get(heading ? (node.group?.kinds[0] ?? '') : node.kind) ?? []
    const actions = all.filter((a) => (a === 'create') === heading)
    return actions.length > 0 ? { ...node, actions } : node
  })
}

/** GET /api/servers/:s/tree: the children of a node of the object tree. */
engineRoutes.get(
  '/tree',
  neutral(async (c) => {
    const q = parse(EngineTreeQuery, query(c))
    const parent = q.parent === undefined || q.parent.length === 0 ? null : refOf(c, q.parent)
    const { engine } = neutralEngine(c)
    const scope: Scope = parent === null ? { level: 'server' } : scopeOfRef(engine, parent)
    const body: EngineTreeResponse = await withEngine(c, scope, async (ctx) => ({
      nodes: withActions(
        ctx,
        await ctx.engine.catalog.children(ctx.session, parent, {
          ...(q.kinds !== undefined ? { kinds: q.kinds } : {}),
          ...(q.search !== undefined && q.search !== '' ? { search: q.search } : {}),
          pos: q.pos,
          limit: q.limit,
          ...(q.grouped === true ? { grouped: true } : {}),
          ...(q.facts === true ? { facts: true } : {}),
        }),
      ),
    }))
    return c.json(body)
  }),
)

/** GET /api/servers/:s/search: objects by name below a scope. */
engineRoutes.get(
  '/search',
  neutral(async (c) => {
    const q = parse(EngineSearchQuery, query(c))
    const ref = refOf(c, q.scope)
    const { engine } = neutralEngine(c)
    const body: EngineTreeResponse = await withEngine(c, scopeOfRef(engine, ref), async (ctx) => {
      // one more than is shown says whether there are more
      const nodes = await ctx.engine.catalog.search(ctx.session, ref, {
        text: q.text,
        ...(q.kinds !== undefined ? { kinds: q.kinds } : {}),
        limit: q.limit + 1,
        ...(q.pos > 0 ? { pos: q.pos } : {}),
        ...(q.parts === true ? { parts: true } : {}),
        ...(q.comments === true ? { comments: true } : {}),
      })
      return { nodes: withActions(ctx, nodes.slice(0, q.limit)), more: nodes.length > q.limit }
    })
    return c.json(body)
  }),
)

// ── scopes ─────────────────────────────────────────────────────────────────────────────────────

/**
 * A database, a schema, a container or another object as a page scope: what it is, what the login
 * may do with it, and the tabs its pages have, which follow from the connection's capabilities.
 */
async function scopeOf(c: Ctx, ref: ObjectRef): Promise<EngineScope> {
  const { engine } = neutralEngine(c)
  const tr = c.get('tr')
  if (ref.path.length === 0) {
    // i18n-new: API error of the engine-neutral API (phpMyAdmin has one engine)
    throw new ValidationError(tr.gettext('An object reference is needed.'))
  }
  return withEngine(c, scopeOfRef(engine, ref), async (ctx) => {
    const { catalog, descriptor } = ctx.engine
    const leaf = ref.path[ref.path.length - 1] as { kind: string; name: string }
    const namespace =
      ref.path.length <= descriptor.namespaces.length &&
      descriptor.namespaces[ref.path.length - 1] === leaf.kind
    const container = !namespace && descriptor.containers.includes(leaf.kind)
    let summary: { kind: string; label: string; features: readonly string[]; facts: EngineScope['facts'] }
    if (catalog.summary !== undefined) {
      summary = await catalog.summary(ctx.session, ref)
    } else if (container) {
      const d = await catalog.describe(ctx.session, ref)
      summary = {
        kind: d.kind,
        label: leaf.name,
        features: d.features,
        facts: { comment: d.comment, rows: d.rowEstimate?.value ?? null },
      }
    } else {
      // i18n-new: API error (phpMyAdmin has no JSON API)
      if (!(await catalog.exists(ctx.session, ref))) throw new NotFoundError(tr.gettext('Not found.'))
      summary = { kind: leaf.kind, label: leaf.name, features: [], facts: {} }
    }
    const can = (feature: string) => summary.features.includes(feature)
    const has = ctx.caps.has.bind(ctx.caps)
    const sql = has('query.native')
    const definition = has('structure.definitions')
    const exported = has('export.nativeDump') || has('export.bulk') || has('export.file')
    const imported = has('import.nativeDump') || has('import.bulk')
    const tabs: string[] = []
    if (namespace) {
      tabs.push('structure')
      if (sql) tabs.push('sql')
      tabs.push('search')
      if (exported) tabs.push('export')
      if (imported) tabs.push('import')
      if (definition) tabs.push('definition')
      // the engine's own facts of the database or schema (a SQLite file's header) have a page
      if (summary.facts.native !== undefined && Object.keys(summary.facts.native).length > 0)
        tabs.push('info')
      tabs.push(...adminTabs(ctx, ref.path.length === 1 ? 'database' : 'schema'))
      // what the local store keeps per database: the central list of columns, and tracking
      if (ref.path.length === 1 && sharedStore(c) !== null) tabs.push('central_columns', 'tracking')
    } else if (container) {
      if (can('browse')) tabs.push('browse')
      tabs.push('structure')
      if (sql) tabs.push('sql')
      if (can('browse')) tabs.push('search')
      if (can('insert') && has('edit.rows')) tabs.push('insert')
      if (exported && can('browse')) tabs.push('export')
      if (has('import.bulk') && can('insert')) tabs.push('import')
      if (definition) tabs.push('definition')
      tabs.push(...adminTabs(ctx, 'container'))
      // the log of a tracked table holds its data: for those who may read it
      if (can('browse') && sharedStore(c) !== null) tabs.push('tracking')
    } else {
      tabs.push('properties')
      if (can('execute') && sql) tabs.push('execute')
      if (definition) tabs.push('definition')
    }
    return {
      ref: { server: ref.server, path: ref.path.map((p) => ({ ...p })) },
      level: namespace ? 'namespace' : container ? 'container' : 'object',
      kind: summary.kind,
      label: summary.label,
      tabs: tabs.map((key) => ({ key })),
      features: [...summary.features],
      facts: { ...summary.facts },
      caps: ctx.caps.toJSON(),
    }
  })
}

/** A reference in the `ref` query parameter (JSON). */
function refParam(c: Ctx): ObjectRef {
  let path: unknown
  try {
    path = JSON.parse(c.req.query('ref') ?? '')
  } catch {
    // i18n-new: API error of the engine-neutral API (phpMyAdmin has one engine)
    throw new ValidationError(c.get('tr').gettext('An object reference is needed.'))
  }
  return refOf(c, parse(RefPath, path))
}

/** GET /api/servers/:s/scope?ref=: the page scope of any object the tree lists */
engineRoutes.get(
  '/scope',
  neutral(async (c) => c.json(await scopeOf(c, refParam(c)))),
)

/** The routes of a namespace, under `databases/:db` and under `databases/:db/schemas/:schema`. */
for (const ns of ['/databases/:db', '/databases/:db/schemas/:schema']) {
  /** GET …/completion: names for the editor */
  engineRoutes.get(
    `${ns}/completion`,
    neutral(async (c) => {
      const { scope, ref } = namespaceOf(c)
      // With `?tab=`: on the session of that console tab when it holds one here and runs nothing,
      // so that what the session alone sees (temporary tables, attached databases) is completed.
      const tab = c.req.query('tab') ?? ''
      if (tab !== '' && tab.length <= 64) {
        const { engine } = neutralEngine(c)
        const request = openRequest(c, scope)
        const own = c.get('deps').engines.consoles.borrow(request.loginKey, tab, scopeKey(scope))
        if (own !== null) {
          try {
            return c.json(await engine.catalog.completion(own.session, ref))
          } catch (e) {
            throw rethrow(engine.connector, e)
          } finally {
            own.done()
          }
        }
      }
      return c.json(await withEngine(c, scope, (ctx) => ctx.engine.catalog.completion(ctx.session, ref)))
    }),
  )

  /** GET …/types: the types a field form offers */
  engineRoutes.get(
    `${ns}/types`,
    neutral(async (c) => {
      const { scope, ref } = namespaceOf(c)
      const body: EngineTypesResponse = await withEngine(c, scope, async (ctx) => ({
        groups: await ctx.engine.types.list(ctx.session, ref),
      }))
      return c.json(body)
    }),
  )

  /** GET …/types/describe?type=: editor, operators and functions of a type */
  engineRoutes.get(
    `${ns}/types/describe`,
    neutral(async (c) => {
      const type = c.req.query('type') ?? ''
      // i18n-new: API error of the engine-neutral API (phpMyAdmin has one engine)
      if (type === '') throw new ValidationError(c.get('tr').gettext('A type name is needed.'))
      const { scope, ref } = namespaceOf(c)
      return c.json(await withEngine(c, scope, (ctx) => ctx.engine.types.describe(ctx.session, ref, type)))
    }),
  )

  /** GET …/scope: the database or the schema as a page scope */
  engineRoutes.get(
    `${ns}/scope`,
    neutral(async (c) => c.json(await scopeOf(c, namespaceOf(c).ref))),
  )

  /** GET …/definition: the statements that recreate the database or the schema */
  engineRoutes.get(
    `${ns}/definition`,
    neutral(async (c) => {
      const { scope, ref } = namespaceOf(c)
      return c.json(await definitionOf(c, scope, ref))
    }),
  )
}

/** GET /api/servers/:s/definition?ref=: the same for anything the engine can script (a sequence) */
engineRoutes.get(
  '/definition',
  neutral(async (c) => {
    const ref = refParam(c)
    const { engine } = neutralEngine(c)
    return c.json(await definitionOf(c, scopeOfRef(engine, ref), ref))
  }),
)

async function definitionOf(c: Ctx, scope: Scope, ref: ObjectRef): Promise<EngineDefinitionResponse> {
  const options = parse(EngineDefinitionQuery, query(c))
  try {
    return await withEngine(c, scope, async (ctx) => {
      ctx.need('structure.definitions')
      const d = await ctx.port('definitions').definition(ctx.session, ref, options)
      return { query: { language: d.query.language, text: d.query.text }, warnings: [...d.warnings] }
    })
  } catch (e) {
    // the engine has no statements for this kind of object: not a failure of the request
    if (
      e instanceof EngineHttpError &&
      e.engineError.kind === 'other' &&
      e.engineError.sqlState === '0A000'
    ) {
      throw unsupported(c, 'structure.definitions')
    }
    throw e
  }
}

// ── the query console ──────────────────────────────────────────────────────────────────────────

/** POST …/execute: a script, statement by statement */
for (const ns of ['', '/databases/:db', '/databases/:db/schemas/:schema']) {
  engineRoutes.post(
    `${ns}/execute`,
    neutral(async (c) => {
      const req = await parseJson(c, EngineExecuteRequest)
      return c.json(await executeScript(c, namespaceOf(c).scope, req))
    }),
  )
}

/** POST /api/servers/:s/execute/cancel: stops what a tab or a named run is executing */
engineRoutes.post(
  '/execute/cancel',
  neutral(async (c) => {
    const req = await parseJson(c, EngineCancelRequest)
    const body: EngineCancelResponse = { cancelled: await cancelRun(c, (req.tab ?? req.runId) as string) }
    return c.json(body)
  }),
)

/**
 * POST /api/servers/:s/execute/keep-alive: a page that shows a tab says so, and its session is
 * kept; the answer is the state of that session.
 */
engineRoutes.post(
  '/execute/keep-alive',
  neutral(async (c) => {
    const req = await parseJson(c, EngineCloseRequest)
    const body: EngineKeepAliveResponse = keepConsoleTab(c, req.tab)
    return c.json(body)
  }),
)

/** POST /api/servers/:s/execute/close: ends a tab's session */
engineRoutes.post(
  '/execute/close',
  neutral(async (c) => {
    const req = await parseJson(c, EngineCloseRequest)
    closeConsoleTab(c, req.tab)
    return c.json({ ok: true })
  }),
)

/**
 * The administration tabs of a level beyond the ones every engine's pages have: each needs the
 * engine's port and the connection's capability.
 */
function adminTabs(ctx: EngineCtx, level: 'server' | 'database' | 'schema' | 'container'): string[] {
  const port = (key: (typeof FEATURE_KEYS)[number]) => ctx.engine.feature(key) !== null
  const has = (key: CapabilityKey) => ctx.caps.has(key)
  const privileges = has('accounts') && port('accounts') ? ['privileges'] : []
  const operations = port('ddl') || (has('maintenance') && port('maintenance')) ? ['operation'] : []
  const compare = has('structure.compare') && port('compare') ? ['engine-compare'] : []
  // relations are what the Designer draws: an engine without them has no use for it
  const designer = has('objects.foreignKey') ? ['designer'] : []
  // the settings of the server, or of each database (a SQLite file's PRAGMAs)
  const settingsAt = (at: 'server' | 'database') =>
    has('settings') && (ctx.engine.feature('settings')?.level ?? 'server') === at ? ['engine-settings'] : []
  switch (level) {
    case 'server':
      return [
        ...(has('status') && port('status') ? ['status'] : []),
        ...(has('activity') && port('activity') ? ['engine-activity'] : []),
        ...(has('accounts') && port('accounts') ? ['rights'] : []),
        ...settingsAt('server'),
        ...(has('replication') && port('replication') ? ['replication'] : []),
        ...(has('export.globals') && port('nativeDump') ? ['export'] : []),
        ...(has('jobs') && port('jobs') ? ['engine-jobs'] : []),
      ]
    case 'database':
      return [
        ...designer,
        ...operations,
        ...settingsAt('database'),
        ...privileges,
        ...(has('objects.extension') && port('ddl') ? ['engine-extensions'] : []),
        ...(has('jobs') && port('jobs') ? ['engine-jobs'] : []),
        ...compare,
      ]
    case 'schema':
      return [...designer, ...operations, ...privileges, ...compare]
    case 'container':
      return [...privileges, ...operations]
  }
}

/** A count that chose between exact and estimated says up to where it is exact (ExactCountLimit). */
const counted = (c: Ctx, count: Count, mode: string): Count =>
  mode === 'auto' ? { ...count, exactLimit: c.get('deps').cfg.ExactCountLimit } : count

// ── a record container ─────────────────────────────────────────────────────────────────────────

/** Below the innermost namespace of the engine, whichever depth that is. */
const CONTAINERS = ['/databases/:db/:kinds/:name', '/databases/:db/schemas/:schema/:kinds/:name']

/**
 * A handler of a container route. A path that is not a container of the server's engine (another
 * depth, a word that is not one of its kinds) goes on to the routes it may belong to.
 */
const atContainer =
  (handler: (c: Ctx) => Promise<Response>): MiddlewareHandler<ServerEnv> =>
  (c, next) => {
    if (c.get('deps').engines.neutral(c.get('serverIndex')) === null) return next()
    return containerOf(c, neutralEngine(c).engine) === null ? next() : orMysqlPages(c, next, handler)
  }

/** The container of the path, or 404 when the path is not a container of this engine. */
function container(c: Ctx): { scope: Scope; ref: ObjectRef } {
  const { engine } = neutralEngine(c)
  const at = containerOf(c, engine)
  // i18n-new: API error (phpMyAdmin has no JSON API)
  if (at === null) throw new NotFoundError(c.get('tr').gettext('Not found.'))
  return at
}

const tokens = (c: Ctx, ref: ObjectRef, record: RecordData): EngineRecord => ({
  ...record,
  id: recordToken(c, ref, record.id),
})

for (const CONTAINER of CONTAINERS) {
  /** GET …/<kind>s/:name: fields, keys, indexes, relations and checks */
  engineRoutes.get(
    CONTAINER,
    atContainer(async (c) => {
      const { scope, ref } = container(c)
      return c.json(await withEngine(c, scope, (ctx) => ctx.engine.catalog.describe(ctx.session, ref)))
    }),
  )

  /** POST …/browse: a page of records */
  engineRoutes.post(
    `${CONTAINER}/browse`,
    atContainer(async (c) => {
      const { scope, ref } = container(c)
      const req = parse(EngineBrowseRequest, await c.req.json().catch(() => ({})))
      const body: EngineBrowseResponse = await withEngine(c, scope, async (ctx) => {
        if (filterHasRaw(req.filter)) ctx.need('filter.raw')
        if (filterHasText(req.filter)) ctx.need('filter.text')
        ctx.need('offset' in req.page ? 'paging.offset' : 'paging.cursor')
        const page = await ctx.engine.data.browse(ctx.session, {
          container: ref,
          filter: req.filter,
          sort: req.sort,
          page: req.page,
          ...(req.projection !== undefined ? { projection: req.projection } : {}),
          ...(req.truncate !== undefined ? { truncate: req.truncate } : {}),
        })
        let count = page.count
        if (count === null && req.count !== 'none') {
          count = await ctx.engine.data
            .count(ctx.session, {
              container: ref,
              filter: req.filter,
              mode: req.count,
              exactLimit: c.get('deps').cfg.ExactCountLimit,
            })
            .then((n) => counted(c, n, req.count))
            // a count the account may not take (or that timed out) does not cost the page
            .catch(() => null)
        }
        return { ...page, records: page.records.map((r) => tokens(c, ref, r)), count }
      })
      return c.json(body)
    }),
  )

  /** POST …/count */
  engineRoutes.post(
    `${CONTAINER}/count`,
    atContainer(async (c) => {
      const { scope, ref } = container(c)
      const req = parse(EngineCountRequest, await c.req.json().catch(() => ({})))
      return c.json(
        await withEngine(c, scope, async (ctx) => {
          if (filterHasRaw(req.filter)) ctx.need('filter.raw')
          if (filterHasText(req.filter)) ctx.need('filter.text')
          const n = await ctx.engine.data.count(ctx.session, {
            container: ref,
            filter: req.filter,
            mode: req.mode,
            exactLimit: c.get('deps').cfg.ExactCountLimit,
          })
          return counted(c, n, req.mode)
        }),
      )
    }),
  )

  /** POST …/record: one record, whole */
  engineRoutes.post(
    `${CONTAINER}/record`,
    atContainer(async (c) => {
      const { scope, ref } = container(c)
      const req = await parseJson(c, EngineRecordRequest)
      const id = recordId(c, ref, req.id)
      const body: EngineRecordResponse = await withEngine(c, scope, async (ctx) => {
        const record = await ctx.engine.data.get(ctx.session, ref, id)
        return { record: record === null ? null : tokens(c, ref, record) }
      })
      return c.json(body)
    }),
  )

  /** GET …/insert-form */
  engineRoutes.get(
    `${CONTAINER}/insert-form`,
    atContainer(async (c) => {
      const { scope, ref } = container(c)
      return c.json(await withEngine(c, scope, (ctx) => ctx.engine.data.insertForm(ctx.session, ref)))
    }),
  )

  /** The change set of a request: the container of the path, each identity checked and unwrapped. */
  async function changeSet(c: Ctx, ref: ObjectRef): Promise<{ change: ChangeSet; returning: boolean }> {
    const raw = await c.req.text().catch(() => '')
    let body: unknown = null
    try {
      body = JSON.parse(raw)
    } catch {
      // not JSON: the parse below refuses it
    }
    // a value read from a file travels as base64, a third larger than its bytes: MaxUploadSize bounds it
    const max = c.get('deps').cfg.MaxUploadSize
    const size = Number(c.req.header('content-length') ?? '') || raw.length
    if (max > 0 && size > Math.ceil((max * 4) / 3) + 16_384) {
      throw new ValidationError(
        c
          .get('tr')
          .gettext(
            'You probably tried to upload a file that is too large. Please refer to %sdocumentation%s for a workaround for this limit.',
          )
          .replace('%s', '')
          .replace('%s', ''),
      )
    }
    const req = parse(EngineChangesRequest, body)
    const identified = req.changes.map((ch) => ('id' in ch ? { ...ch, id: recordId(c, ref, ch.id) } : ch))
    const changes = withInputTransformations(c, ref, identified)
    return { change: { container: ref, changes }, returning: req.returning }
  }

  /** POST …/changes/preview: the statements a change set would run */
  engineRoutes.post(
    `${CONTAINER}/changes/preview`,
    atContainer(async (c) => {
      const { scope, ref } = container(c)
      const { change } = await changeSet(c, ref)
      const body: EngineChangesPreview = await withEngine(c, scope, async (ctx) => {
        for (const key of changeSetRequires(change)) ctx.need(key)
        const statements = await ctx.engine.data.preview(ctx.session, change)
        return { statements: statements.map((q) => ({ ...q, params: q.params ? [...q.params] : undefined })) }
      })
      return c.json(body)
    }),
  )

  /** POST …/changes: applies a change set */
  engineRoutes.post(
    `${CONTAINER}/changes`,
    atContainer(async (c) => {
      const { scope, ref } = container(c)
      const { change, returning } = await changeSet(c, ref)
      const body: EngineChangesResponse = await withEngine(c, scope, async (ctx) => {
        for (const key of changeSetRequires(change)) ctx.need(key)
        const r = await ctx.engine.data.apply(ctx.session, change, {
          returning: returning && ctx.caps.has('edit.returning'),
        })
        // one transaction that failed changed nothing; applied one by one, what ran is recorded
        if (r.atomicity === 'each' || r.results.every((x) => x.error === undefined))
          trackRecordChanges(c, ctx, ref, r.executed)
        return {
          atomicity: r.atomicity,
          ok: r.results.every((x) => x.error === undefined),
          results: r.results.map((x) => ({
            affected: x.affected,
            id: recordToken(c, ref, x.id),
            ...(x.record !== undefined ? { record: tokens(c, ref, x.record) } : {}),
            ...(x.error !== undefined ? { error: x.error } : {}),
            ...(x.stale === true ? { stale: true as const } : {}),
          })),
          executed: r.executed.map((q) => ({ ...q, params: q.params ? [...q.params] : undefined })),
        }
      })
      return c.json(body)
    }),
  )

  /** POST …/replace/preview and …/replace: find and replace in one text field */
  for (const apply of [false, true]) {
    engineRoutes.post(
      `${CONTAINER}/replace${apply ? '' : '/preview'}`,
      atContainer(async (c) => {
        const { scope, ref } = container(c)
        const req = parse(EngineReplaceRequest, await c.req.json().catch(() => null))
        const text = {
          container: ref,
          field: req.field,
          find: req.find,
          replaceWith: req.replaceWith,
          regex: req.regex,
        }
        return c.json(
          await withEngine(c, scope, async (ctx): Promise<EngineReplacePreview | EngineReplaceResponse> => {
            ctx.need('edit.findReplace')
            if (req.regex) ctx.need('edit.findReplaceRegex')
            const data = ctx.engine.data
            if (data.replacePreview === undefined || data.replaceText === undefined) {
              throw unsupported(c, 'edit.findReplace')
            }
            if (!apply) return { rows: await data.replacePreview(ctx.session, text) }
            const r = await data.replaceText(ctx.session, text)
            return {
              affected: r.affected,
              executed: r.executed.map((q) => ({ ...q, params: q.params ? [...q.params] : undefined })),
            }
          }),
        )
      }),
    )
  }

  /** GET …/<kind>s/:name/scope: the container as a page scope */
  engineRoutes.get(
    `${CONTAINER}/scope`,
    atContainer(async (c) => c.json(await scopeOf(c, container(c).ref))),
  )

  /** GET …/<kind>s/:name/definition: the statements that recreate the relation */
  engineRoutes.get(
    `${CONTAINER}/definition`,
    atContainer(async (c) => {
      const { scope, ref } = container(c)
      return c.json(await definitionOf(c, scope, ref))
    }),
  )
}

/** GET :ns/containers/:name: the container of a name in the innermost namespace, whatever its kind */
for (const ns of ['/databases/:db', '/databases/:db/schemas/:schema']) {
  engineRoutes.get(
    `${ns}/containers/:name`,
    neutral(async (c) => {
      const { scope, ref } = namespaceOf(c)
      const name = c.req.param('name') ?? ''
      const body = await withEngine(c, scope, async (ctx): Promise<EngineContainerResolved | null> => {
        const { catalog, descriptor } = ctx.engine
        if (ref.path.length !== descriptor.namespaces.length) return null
        let found: ObjectRef | null = null
        if (catalog.resolveContainer !== undefined) {
          found = await catalog.resolveContainer(ctx.session, ref, name)
        } else {
          for (const kind of descriptor.containers) {
            const candidate: ObjectRef = { server: ref.server, path: [...ref.path, { kind, name }] }
            if (await catalog.exists(ctx.session, candidate)) {
              found = candidate
              break
            }
          }
        }
        const last = found?.path.at(-1)
        if (found === null || last === undefined) return null
        return { ref: { server: found.server, path: found.path.map((p) => ({ ...p })) }, kind: last.kind }
      })
      // i18n-new: API error (phpMyAdmin has no JSON API)
      if (body === null) throw new NotFoundError(c.get('tr').gettext('Not found.'))
      return c.json(body)
    }),
  )
}

/**
 * POST /api/servers/:s/references: the references of the containers a query result comes from.
 * What cannot be described from here (a name that is no container, an object only the session of
 * the query sees, one the login may not read) is null: a result without links, not a failure.
 */
engineRoutes.post(
  '/references',
  neutral(async (c) => {
    const req = await parseJson(c, EngineReferencesRequest)
    const { engine } = neutralEngine(c)
    const relations: EngineReferencesResponse['relations'] = []
    for (const path of req.containers) {
      const ref = refOf(c, path)
      const leaf = ref.path.at(-1)
      if (leaf === undefined || !engine.descriptor.containers.includes(leaf.kind)) {
        relations.push(null)
        continue
      }
      try {
        relations.push(
          await withEngine(c, scopeOfRef(engine, ref), async (ctx) =>
            (await ctx.engine.catalog.exists(ctx.session, ref))
              ? [...(await ctx.engine.catalog.describe(ctx.session, ref)).relations]
              : null,
          ),
        )
      } catch {
        relations.push(null)
      }
    }
    return c.json({ relations } satisfies EngineReferencesResponse)
  }),
)

registerAdminRoutes(engineRoutes, neutral, refOf)
registerCopyRoutes(engineRoutes, neutral, refOf)
registerEmptyRoutes(engineRoutes, neutral, refOf)
registerNormalizeRoutes(engineRoutes, neutral, refOf)
registerTransferRoutes(engineRoutes, neutral, refOf)
registerCompareRoutes(engineRoutes, neutral)
registerGlobalsRoutes(engineRoutes, neutral)
registerDesignerRoutes(engineRoutes, neutral)
registerSpatialRoutes(engineRoutes, neutral)
registerMarkRoutes(engineRoutes, neutral, refOf)
registerStoreRoutes(engineRoutes, neutral, { containers: CONTAINERS, atContainer, container })
