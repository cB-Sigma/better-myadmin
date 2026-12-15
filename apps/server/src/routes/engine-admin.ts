import {
  EngineAccountChangeRequest,
  EngineAccountQuery,
  type EngineAccountResponse,
  type EngineAccountsResponse,
  type EngineActivityResponse,
  type EngineDefaultPrivileges,
  EngineExplainRequest,
  type EngineExplainResponse,
  type EngineGrantableObjects,
  EngineGrantableQuery,
  type EngineGrantees,
  EngineGrantsQuery,
  EngineJobChangeRequest,
  type EngineJobDetail,
  EngineJobQuery,
  EngineJobRunsQuery,
  type EngineJobRunsResponse,
  type EngineJobsResponse,
  type EngineMaintenanceOperations,
  EngineMaintenanceRequest,
  type EngineMaintenanceResult,
  type EngineNativeQuery,
  EngineObjectChangeRequest,
  type EngineObjectDependencies,
  type EngineObjectKinds,
  type EngineObjectList,
  EngineObjectListRequest,
  type EngineObjectParts,
  EngineObjectPartsRequest,
  EngineObjectStatementRequest,
  type EngineOptionSpecs,
  EngineOwnPasswordRequest,
  EnginePrivilegesRequest,
  EngineRefRequest,
  EngineSettingRequest,
  type EngineSettingsResponse,
  EngineSignalRequest,
  type EngineStatements,
  EngineStatementsQuery,
  type EngineStoredSettings,
  type EngineTopStatements,
} from '@bettermyadmin/contracts'
import type { CapabilityKey, EngineError, NativeQuery, ObjectRef } from '@bettermyadmin/engine-api'
import type {
  AccountChange,
  DdlChange,
  JobChange,
  PrivilegeTarget,
  ReplicationReader,
  SettingScope,
} from '@bettermyadmin/engine-api/server'
import type { Context, Hono, MiddlewareHandler } from 'hono'
import {
  type EngineCtx,
  formKinds,
  namespaceOf,
  neutralEngine,
  notOneOf,
  unsupported,
  withEngine,
} from '../engines/http.ts'
import { withTrackedDdl } from '../engines/tracking.ts'
import { ValidationError } from '../http/errors.ts'
import { parse, parseJson } from '../http/validate.ts'
import type { ServerEnv } from './server.ts'

/**
 * The administration routes of the engine-neutral API (packages/contracts/src/engine-admin.ts).
 * Each asks for the capability of the connection and for the engine's port, so that a capability,
 * a port and a route exist together or not at all; a member an engine's port lacks is refused the
 * same way. What changes something is previewed by a route of its own, which runs nothing.
 */

type Ctx = Context<ServerEnv>
type Neutral = (handler: (c: Ctx) => Promise<Response>) => MiddlewareHandler<ServerEnv>

/** Statements as a preview sends them: each with its plan step where the engine planned it. */
export const statements = (list: readonly NativeQuery[]): EngineStatements => ({
  statements: list.map(
    (q): EngineNativeQuery => ({
      language: q.language,
      text: q.text,
      ...(q.params ? { params: [...q.params] } : {}),
      ...(q.step
        ? {
            step: {
              classes: [...q.step.classes],
              note: q.step.note,
              warnings: [...q.step.warnings],
              statement: q.step.statement,
            },
          }
        : {}),
    }),
  ),
})

const OK = { ok: true }
const query = (c: Ctx): Record<string, string> => c.req.query()

/** A member of a port that an engine may not have: present, or the UNSUPPORTED refusal. */
function member<T>(c: Ctx, value: T | undefined, what: string): T {
  if (value === undefined) throw unsupported(c, what)
  return value
}

export function registerAdminRoutes(
  routes: Hono<ServerEnv>,
  neutral: Neutral,
  refOf: (c: Ctx, path: readonly { kind: string; name: string }[] | undefined) => ObjectRef,
): void {
  /** A route with a session in the namespace of the path, behind a capability. */
  const guarded =
    <T>(need: CapabilityKey | readonly CapabilityKey[], fn: (c: Ctx, ctx: EngineCtx) => Promise<T>) =>
    (c: Ctx): Promise<Response> =>
      withEngine(c, namespaceOf(c).scope, async (ctx) => {
        for (const key of typeof need === 'string' ? [need] : need) ctx.need(key)
        return fn(c, ctx)
      }).then((body) => c.json(body as object))

  const DB = ['', '/databases/:db']
  const NS = ['', '/databases/:db', '/databases/:db/schemas/:schema']

  // ── accounts and privileges ──────────────────────────────────────────────────────────────────

  routes.get(
    '/accounts',
    neutral(
      guarded('accounts', async (c, ctx): Promise<EngineAccountsResponse> => {
        const port = ctx.port('accounts')
        const accounts = await port.list(ctx.session)
        const account = await ctx.session.account?.()
        return {
          accounts: accounts.map((a) => ({ ...a })),
          changeKinds:
            port.applyChange === undefined
              ? []
              : [...((await port.changeKindsFor?.(ctx.session)) ?? port.changeKinds ?? [])],
          allChangeKinds: port.applyChange === undefined ? [] : [...(port.changeKinds ?? [])],
          current: account?.user ?? c.get('creds').user,
          ...(port.attributes === undefined ? {} : { attributes: [...port.attributes] }),
          ...(port.grantees === undefined ? {} : { grantees: true }),
          // a target of the server itself: its page of server-level privileges
          ...(port.privileges !== undefined && port.targetOf?.({ server: 0, path: [] }) != null
            ? { serverPrivileges: true }
            : {}),
        }
      }),
    ),
  )

  routes.get(
    '/accounts/one',
    neutral(
      guarded('accounts', async (c, ctx): Promise<EngineAccountResponse> => {
        const q = parse(EngineAccountQuery, query(c))
        const port = ctx.port('accounts')
        const get = member(c, port.get?.bind(port), 'accounts')
        return { account: await get(ctx.session, q.name) }
      }),
    ),
  )

  // in a database of the path the statements run there: a grant on its objects, its default privileges
  for (const [path, apply] of DB.flatMap(
    (ns) =>
      [
        [`${ns}/accounts/changes/preview`, false],
        [`${ns}/accounts/changes`, true],
      ] as const,
  )) {
    routes.post(
      path,
      neutral(async (c) => {
        const req = await parseJson(c, EngineAccountChangeRequest)
        return guarded('accounts', async (c, ctx) => {
          const port = ctx.port('accounts')
          const fn = member(c, (apply ? port.applyChange : port.previewChange)?.bind(port), 'accounts')
          return statements(await fn(ctx.session, req.change as AccountChange))
        })(c)
      }),
    )
  }

  routes.post(
    '/accounts/own-password',
    neutral(async (c) => {
      const req = await parseJson(c, EngineOwnPasswordRequest)
      return guarded('accounts.changeOwnPassword', async (c, ctx) => {
        const port = ctx.port('accounts')
        await member(
          c,
          port.changeOwnPassword?.bind(port),
          'accounts.changeOwnPassword',
          // the password the connection signed in with: an engine that asks for the old one (SQL
          // Server, without ALTER ANY LOGIN) has it without asking the person again
        )(ctx.session, req.password, c.get('creds').password || undefined)
        // the login's connections were opened with the old password: they are not reused
        return OK
      })(c)
    }),
  )

  for (const ns of DB) {
    routes.get(
      `${ns}/accounts/grants`,
      neutral(
        guarded('accounts', async (c, ctx) => {
          const q = parse(EngineGrantsQuery, query(c))
          const port = ctx.port('accounts')
          return member(c, port.grantsTo?.bind(port), 'accounts')(ctx.session, q.account ?? null)
        }),
      ),
    )

    routes.get(
      `${ns}/accounts/grantees`,
      neutral(
        guarded('accounts', async (c, ctx): Promise<EngineGrantees> => {
          const port = ctx.port('accounts')
          return { grantees: [...(await member(c, port.grantees?.bind(port), 'accounts')(ctx.session))] }
        }),
      ),
    )

    routes.get(
      `${ns}/accounts/default-privileges`,
      neutral(
        guarded('accounts', async (c, ctx): Promise<EngineDefaultPrivileges> => {
          const port = ctx.port('accounts')
          const read = member(c, port.defaultPrivileges?.bind(port), 'accounts')
          return {
            entries: [...(await read(ctx.session))],
            classes: [...(port.defaultPrivilegeClasses?.(ctx.session) ?? [])],
          }
        }),
      ),
    )

    routes.get(
      `${ns}/accounts/grantable`,
      neutral(
        guarded('accounts', async (c, ctx): Promise<EngineGrantableObjects> => {
          const q = parse(EngineGrantableQuery, query(c))
          const port = ctx.port('accounts')
          return member(c, port.grantable?.bind(port), 'accounts')(ctx.session, q.schema)
        }),
      ),
    )

    routes.post(
      `${ns}/privileges`,
      neutral(async (c) => {
        // an engine without the port has nothing to say of the body: the MySQL page service of
        // the same address reads another one
        if (neutralEngine(c).engine.feature('accounts') === null) throw unsupported(c, 'accounts')
        const req = await parseJson(c, EnginePrivilegesRequest)
        return guarded('accounts', async (c, ctx) => {
          const port = ctx.port('accounts')
          const read = member(c, port.privileges?.bind(port), 'accounts')
          if (req.target !== undefined) return read(ctx.session, req.target as PrivilegeTarget)
          // an object of the tree: the engine says which target it is
          const target = port.targetOf?.(refOf(c, req.ref)) ?? null
          if (target === null)
            throw new ValidationError(
              // i18n-new: API error of the engine-neutral API (phpMyAdmin has one engine)
              c
                .get('tr')
                .gettext('This object has no privileges of its own.'),
            )
          return { ...(await read(ctx.session, target)), target }
        })(c)
      }),
    )
  }

  // ── scheduled jobs ───────────────────────────────────────────────────────────────────────────

  for (const ns of DB) {
    routes.get(
      `${ns}/jobs`,
      neutral(
        guarded('jobs', async (_c, ctx): Promise<EngineJobsResponse> => {
          const port = ctx.port('jobs')
          const notice = (await port.notice?.(ctx.session)) ?? null
          return {
            jobs: (await port.list(ctx.session)).map((j) => ({ ...j })),
            changeKinds: [...port.changeKinds],
            ...(port.model !== undefined ? { model: port.model } : {}),
            ...(notice !== null ? { notice } : {}),
          }
        }),
      ),
    )

    routes.get(
      `${ns}/jobs/one`,
      neutral(
        guarded('jobs', async (c, ctx): Promise<EngineJobDetail> => {
          const q = parse(EngineJobQuery, query(c))
          const port = ctx.port('jobs')
          const d = await member(c, port.detail?.bind(port), 'jobs')(ctx.session, q.id)
          return {
            ...d,
            job: { ...d.job },
            steps: d.steps.map((x) => ({ ...x })),
            schedules: d.schedules.map((x) => ({ ...x, spec: x.spec === null ? null : { ...x.spec } })),
          }
        }),
      ),
    )

    routes.get(
      `${ns}/jobs/runs`,
      neutral(
        guarded('jobs', async (c, ctx): Promise<EngineJobRunsResponse> => {
          const q = parse(EngineJobRunsQuery, query(c))
          const got = await ctx
            .port('jobs')
            .runs(ctx.session, { job: q.job ?? null, offset: q.offset, limit: q.limit })
          return { runs: got.runs.map((r) => ({ ...r })), total: got.total }
        }),
      ),
    )

    for (const [path, apply] of [
      [`${ns}/jobs/changes/preview`, false],
      [`${ns}/jobs/changes`, true],
    ] as const) {
      routes.post(
        path,
        neutral(async (c) => {
          const req = await parseJson(c, EngineJobChangeRequest)
          return guarded('jobs', async (_c, ctx) => {
            const port = ctx.port('jobs')
            const change = req.change as JobChange
            return statements(
              await (apply ? port.applyChange(ctx.session, change) : port.previewChange(ctx.session, change)),
            )
          })(c)
        }),
      )
    }
  }

  // ── activity ─────────────────────────────────────────────────────────────────────────────────

  routes.get(
    '/activity',
    neutral(
      guarded('activity', async (_c, ctx): Promise<EngineActivityResponse> => {
        const port = ctx.port('activity')
        const t = await port.sessions(ctx.session)
        return {
          ...t,
          can: {
            cancel: port.cancel !== undefined && ctx.caps.has('activity.cancel'),
            terminate: port.terminate !== undefined && ctx.caps.has('activity.terminate'),
            locks: port.locks !== undefined,
          },
        }
      }),
    ),
  )

  routes.get(
    '/activity/locks',
    neutral(
      guarded('activity', async (c, ctx) => {
        const port = ctx.port('activity')
        return member(c, port.locks?.bind(port), 'activity')(ctx.session)
      }),
    ),
  )

  for (const action of ['cancel', 'terminate'] as const) {
    routes.post(
      `/activity/${action}`,
      neutral(async (c) => {
        const req = await parseJson(c, EngineSignalRequest)
        return guarded(['activity', `activity.${action}`], async (c, ctx) => {
          const port = ctx.port('activity')
          await member(c, port[action]?.bind(port), `activity.${action}`)(ctx.session, req.id)
          return OK
        })(c)
      }),
    )
  }

  // ── settings ─────────────────────────────────────────────────────────────────────────────────

  /** The scopes this API writes: a session's own settings are a console's. */
  const writable = (ctx: EngineCtx): ('system' | 'stored')[] => {
    const port = ctx.port('settings')
    if (port.set === undefined) return []
    const offered = port.scopes ?? ['system']
    return offered.filter(
      (s): s is 'system' | 'stored' =>
        (s === 'system' && ctx.caps.has('settings.write')) || (s === 'stored' && port.stored !== undefined),
    )
  }

  for (const ns of DB) {
    routes.get(
      `${ns}/settings`,
      neutral(
        guarded('settings', async (_c, ctx): Promise<EngineSettingsResponse> => {
          const port = ctx.port('settings')
          return {
            settings: await port.list(ctx.session),
            scopes: writable(ctx),
            canReload: port.reload !== undefined && ctx.caps.has('settings.write'),
          }
        }),
      ),
    )

    for (const [path, apply] of [
      ['settings/preview', false],
      ['settings/apply', true],
    ] as const) {
      routes.post(
        `${ns}/${path}`,
        neutral(async (c) => {
          const req = await parseJson(c, EngineSettingRequest)
          return guarded('settings', async (c, ctx) => {
            const port = ctx.port('settings')
            const scope: SettingScope = req.scope ?? { level: 'system' }
            if (!writable(ctx).includes(scope.level as 'system' | 'stored')) {
              throw unsupported(c, scope.level === 'system' ? 'settings.write' : 'settings')
            }
            const preview = member(c, port.preview?.bind(port), 'settings')
            const list = await preview(ctx.session, req.name, req.value, scope)
            if (apply) {
              if (req.value === null) {
                await member(c, port.reset?.bind(port), 'settings')(ctx.session, req.name, scope)
              } else {
                await member(c, port.set?.bind(port), 'settings')(ctx.session, req.name, req.value, scope)
              }
            }
            return statements(list)
          })(c)
        }),
      )
    }
  }

  routes.get(
    '/settings/stored',
    neutral(
      guarded('settings', async (c, ctx): Promise<EngineStoredSettings> => {
        const port = ctx.port('settings')
        const stored = await member(c, port.stored?.bind(port), 'settings')(ctx.session)
        return {
          stored: stored.map((s) => ({
            database: s.database,
            account: s.account,
            name: s.name,
            value: s.value,
          })),
        }
      }),
    ),
  )

  routes.post(
    '/settings/reload',
    neutral(
      guarded(['settings', 'settings.write'], async (c, ctx) => {
        const port = ctx.port('settings')
        await member(c, port.reload?.bind(port), 'settings.write')(ctx.session)
        return OK
      }),
    ),
  )

  // ── status ───────────────────────────────────────────────────────────────────────────────────

  routes.get('/status', neutral(guarded('status', (_c, ctx) => ctx.port('status').snapshot(ctx.session))))

  // a database's own counters and tables are read on a connection to it
  for (const ns of DB) {
    /** GET status/charts: what the monitor draws from successive snapshots; none where the engine has no charts. */
    routes.get(
      `${ns}/status/charts`,
      neutral(
        guarded('status', async (_c, ctx) => {
          const port = ctx.port('status')
          return { charts: port.charts?.(ctx.session) ?? [] }
        }),
      ),
    )

    /** GET status/advisor: the rules that hold for the server as it is. */
    routes.get(
      `${ns}/status/advisor`,
      neutral(
        guarded('status.advisor', async (c, ctx) => {
          const port = ctx.port('status')
          return { findings: await member(c, port.advise?.bind(port), 'status.advisor')(ctx.session) }
        }),
      ),
    )
  }

  routes.get(
    '/status/databases',
    neutral(
      guarded('status', async (c, ctx) => {
        const port = ctx.port('status')
        return member(c, port.databases?.bind(port), 'status')(ctx.session)
      }),
    ),
  )

  for (const ns of DB) {
    routes.get(
      `${ns}/status/statements`,
      neutral(
        guarded(['status', 'status.statements'], async (c, ctx): Promise<EngineTopStatements> => {
          const q = parse(EngineStatementsQuery, query(c))
          const port = ctx.port('status')
          const read = member(c, port.statements?.bind(port), 'status.statements')
          const orders = [...(port.statementOrders ?? [])]
          if (q.orderBy !== undefined && !orders.includes(q.orderBy)) {
            throw notOneOf(c, 'orderBy', orders)
          }
          return {
            orders,
            table: await read(ctx.session, {
              limit: q.limit,
              ...(q.orderBy !== undefined ? { orderBy: q.orderBy } : {}),
            }),
          }
        }),
      ),
    )
  }

  // ── maintenance ──────────────────────────────────────────────────────────────────────────────

  for (const ns of ['/databases/:db', '/databases/:db/schemas/:schema']) {
    routes.get(
      `${ns}/maintenance`,
      neutral(
        guarded('maintenance', async (c, ctx) => {
          const port = ctx.port('maintenance')
          return member(c, port.overview?.bind(port), 'maintenance')(ctx.session, namespaceOf(c).ref)
        }),
      ),
    )
  }

  routes.post(
    '/databases/:db/maintenance/operations',
    neutral(async (c) => {
      const req = await parseJson(c, EngineRefRequest)
      const ref = refOf(c, req.ref)
      return guarded('maintenance', async (_c, ctx): Promise<EngineMaintenanceOperations> => {
        const operations = await ctx.port('maintenance').operations(ctx.session, ref)
        return {
          operations: operations.map((o) => ({
            id: o.id,
            label: o.label,
            ...(o.options !== undefined ? { options: [...o.options] } : {}),
          })),
        }
      })(c)
    }),
  )

  routes.post(
    '/databases/:db/maintenance/preview',
    neutral(async (c) => {
      const req = await parseJson(c, EngineMaintenanceRequest)
      const ref = refOf(c, req.ref)
      return guarded('maintenance', async (c, ctx) => {
        const port = ctx.port('maintenance')
        const statement = member(c, port.statement?.bind(port), 'maintenance')
        return statements([statement(ctx.session, ref, req.operation, req.options)])
      })(c)
    }),
  )

  routes.post(
    '/databases/:db/maintenance/run',
    neutral(async (c) => {
      const req = await parseJson(c, EngineMaintenanceRequest)
      const ref = refOf(c, req.ref)
      return guarded('maintenance', async (_c, ctx): Promise<EngineMaintenanceResult> => {
        const port = ctx.port('maintenance')
        const sent = port.statement?.(ctx.session, ref, req.operation, req.options) ?? null
        const out: EngineMaintenanceResult = {
          statement: sent === null ? null : { language: sent.language, text: sent.text },
          ok: true,
          notices: [],
          table: null,
          message: null,
          ms: 0,
          error: null,
        }
        const started = performance.now()
        for await (const item of port.run(ctx.session, ref, req.operation, req.options)) {
          if (item.kind === 'columns') out.table = { columns: item.columns, rows: [] }
          else if (item.kind === 'rows') out.table?.rows.push(...item.rows)
          else if (item.kind === 'notice') {
            out.notices.push({
              level: item.level === 'error' ? 'warning' : item.level,
              message: item.message,
              ...(item.code ? { code: item.code } : {}),
            })
          } else if (item.kind === 'done') out.message = item.message
          else if (item.kind === 'error') {
            out.ok = false
            out.error = item.error as EngineError
          }
        }
        out.ms = Math.round((performance.now() - started) * 1000) / 1000
        return out
      })(c)
    }),
  )

  // ── query plans ──────────────────────────────────────────────────────────────────────────────

  for (const ns of DB) {
    routes.get(
      `${ns}/explain/options`,
      neutral(
        guarded('query.explain', async (_c, ctx): Promise<EngineOptionSpecs> => {
          const port = ctx.port('explain')
          return { options: port.options?.(ctx.session) ?? [] }
        }),
      ),
    )
  }

  for (const ns of NS) {
    routes.post(
      `${ns}/explain`,
      neutral(async (c) => {
        const req = await parseJson(c, EngineExplainRequest)
        return guarded('query.explain', async (_c, ctx): Promise<EngineExplainResponse> => {
          const port = ctx.port('explain')
          // never a plan that was not measured in place of one that was asked to be
          if (req.analyze) ctx.need('query.explain.analyze')
          const q: NativeQuery = { language: req.query.language, text: req.query.text }
          const opts = {
            analyze: req.analyze,
            ...(req.options !== undefined ? { options: req.options } : {}),
          }
          const sent = port.statement?.(ctx.session, q, opts) ?? null
          const statement = sent === null ? null : { language: sent.language, text: sent.text }
          if (req.preview) return { statement, result: null }
          return { statement, result: await port.explain(ctx.session, q, opts) }
        })(c)
      }),
    )
  }

  // ── replication (read only) ──────────────────────────────────────────────────────────────────

  for (const ns of DB) {
    routes.get(
      `${ns}/replication`,
      neutral(
        guarded('replication', async (c, ctx) => {
          const port = ctx.port('replication') as Partial<ReplicationReader> | null
          if (typeof port?.report !== 'function') throw unsupported(c, 'replication')
          return port.report(ctx.session)
        }),
      ),
    )
  }

  // ── object kinds: list, properties, definition, create, alter, drop ──────────────────────────

  /**
   * A reference to an object of a kind the engine manages. Its shape is the engine's to check: an
   * extension lies below a database without a schema, which no record container does.
   */
  const objectRef = (c: Ctx, path: readonly { kind: string; name: string }[]): ObjectRef => ({
    server: c.get('serverIndex'),
    path: path.map((p) => ({ kind: p.kind, name: p.name })),
  })

  /** What a change needs of the connection. */
  const changeNeeds = (change: DdlChange): CapabilityKey =>
    change.before === null ? 'structure.create' : 'structure.alter'

  for (const ns of DB) {
    routes.get(
      `${ns}/objects/kinds`,
      neutral(
        guarded([], async (_c, ctx): Promise<EngineObjectKinds> => {
          // an engine without the port manages no kind of object through forms: none, not an error
          // (the pages ask for the kinds wherever they might offer an action)
          return { kinds: formKinds(ctx) }
        }),
      ),
    )

    routes.post(
      `${ns}/objects/list`,
      neutral(async (c) => {
        const req = await parseJson(c, EngineObjectListRequest)
        const parent = objectRef(c, req.parent)
        return guarded([], async (_c, ctx): Promise<EngineObjectList> => {
          return { objects: await ctx.port('ddl').list(ctx.session, parent, req.kind) }
        })(c)
      }),
    )

    routes.post(
      `${ns}/objects/properties`,
      neutral(async (c) => {
        const ref = objectRef(c, (await parseJson(c, EngineRefRequest)).ref)
        return guarded([], (_c, ctx) => ctx.port('ddl').properties(ctx.session, ref))(c)
      }),
    )

    /** POST objects/facts: what an object is, described by itself (routines, types, tables). */
    routes.post(
      `${ns}/objects/facts`,
      neutral(async (c) => {
        const ref = objectRef(c, (await parseJson(c, EngineRefRequest)).ref)
        return guarded([], async (c2, ctx) => {
          const port = ctx.port('ddl')
          if (port.facts === undefined) throw unsupported(c2, 'ddl')
          try {
            return await port.facts(ctx.session, ref)
          } catch (e) {
            if (ctx.engine.connector.normaliseError(e)?.sqlState === '0A000') throw unsupported(c2, 'ddl')
            throw e
          }
        })(c)
      }),
    )

    /** POST objects/statement: a statement about an object, written and not run. */
    routes.post(
      `${ns}/objects/statement`,
      neutral(async (c) => {
        const req = await parseJson(c, EngineObjectStatementRequest)
        const ref = objectRef(c, req.ref)
        return guarded([], async (c2, ctx) => {
          const port = ctx.port('ddl')
          if (port.statement === undefined) throw unsupported(c2, 'ddl')
          try {
            return statements(await port.statement(ctx.session, ref, req.action, req.values))
          } catch (e) {
            if (ctx.engine.connector.normaliseError(e)?.sqlState === '0A000') throw unsupported(c2, 'ddl')
            throw e
          }
        })(c)
      }),
    )

    /** POST objects/parts: a definition as the parts of its form, or the parts as a definition. */
    routes.post(
      `${ns}/objects/parts`,
      neutral(async (c) => {
        const req = await parseJson(c, EngineObjectPartsRequest)
        return guarded([], async (c2, ctx): Promise<EngineObjectParts> => {
          const port = ctx.port('ddl')
          if (port.takeApart === undefined || port.putTogether === undefined) throw unsupported(c2, 'ddl')
          return 'text' in req
            ? { parts: await port.takeApart(ctx.session, req.kind, req.property, req.text) }
            : { text: await port.putTogether(ctx.session, req.kind, req.property, req.parts, req.named) }
        })(c)
      }),
    )

    routes.post(
      `${ns}/objects/definition`,
      neutral(async (c) => {
        const ref = objectRef(c, (await parseJson(c, EngineRefRequest)).ref)
        return guarded([], async (_c, ctx) => statements(await ctx.port('ddl').definition(ctx.session, ref)))(
          c,
        )
      }),
    )

    routes.post(
      `${ns}/objects/dependencies`,
      neutral(async (c) => {
        const ref = objectRef(c, (await parseJson(c, EngineRefRequest)).ref)
        return guarded([], async (c, ctx): Promise<EngineObjectDependencies> => {
          const port = ctx.port('ddl')
          const d = await member(c, port.dependencies?.bind(port), 'ddl')(ctx.session, ref)
          const plain = (r: ObjectRef) => ({ server: r.server, path: r.path.map((p) => ({ ...p })) })
          return { dependsOn: d.dependsOn.map(plain), dependents: d.dependents.map(plain) }
        })(c)
      }),
    )

    for (const [path, apply] of [
      ['objects/changes/preview', false],
      ['objects/changes', true],
    ] as const) {
      routes.post(
        `${ns}/${path}`,
        neutral(async (c) => {
          const req = await parseJson(c, EngineObjectChangeRequest)
          const change: DdlChange = {
            ref: objectRef(c, req.ref),
            before: req.before,
            after: req.after,
            ...(req.options !== undefined ? { options: req.options } : {}),
          }
          return guarded(apply ? changeNeeds(change) : 'ddl.preview', async (_c, ctx) => {
            const port = ctx.port('ddl')
            return statements(
              apply
                ? await withTrackedDdl(
                    c,
                    ctx,
                    () => port.script(ctx.session, change),
                    () => port.apply(ctx.session, change),
                  )
                : await port.script(ctx.session, change),
            )
          })(c)
        }),
      )
    }
  }
}
