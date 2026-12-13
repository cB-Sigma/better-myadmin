import type { NativeQuery, ObjectRef } from '@bettermyadmin/engine-api'
import type { Session, StatementChange } from '@bettermyadmin/engine-api/server'
import { type LocalSharedStore, containerKey } from '@bettermyadmin/metadata'
import type { Context } from 'hono'
import { localStore } from '../metadata/service.ts'
import type { ServerEnv } from '../routes/server.ts'
import type { EngineCtx } from './http.ts'

/**
 * Tracking on the servers of the engine-neutral pages: the statements BetterMyAdmin itself runs
 * against a table that has an active tracking version are written to that version's log in the
 * local store, as phpMyAdmin's Tracker does for MySQL (pma: src/Tracking/Tracker.php::handleQuery).
 * Nothing is installed in the database, so what other clients run is not seen; what is and is not
 * recorded is in docs/architecture/22-configuration-store.md#tracking.
 *
 * Three places run statements a person asked for:
 *  - the query console (engines/execute.ts): the engine's query language says which containers a
 *    statement changes (`QueryLanguagePort.changes`), where it can;
 *  - the record pages (a change set of the data port): the container is the request's;
 *  - the object forms (the `ddl` port): the statements of the plan are read the same way as the
 *    console's.
 */

// biome-ignore lint/suspicious/noExplicitAny: any route path/input
type Ctx = Context<ServerEnv, any, any>

/** What the local store keeps about the databases of the request's server; null without a store. */
export function sharedStore(c: Ctx): LocalSharedStore | null {
  return localStore(c.get('deps').cfg)?.shared(c.get('serverIndex')) ?? null
}

/** A container as the store names it: its database, and the names below it. */
export function storeNames(ref: ObjectRef): { db: string; key: string; names: string[] } {
  const [first, ...rest] = ref.path
  const names = rest.map((p) => p.name)
  return { db: first?.name ?? '', key: containerKey(names), names }
}

const databaseOf = (ctx: EngineCtx): string | null => {
  const scope = ctx.request.scope
  return scope.level === 'namespace' ? (scope.path[0]?.name ?? null) : null
}

const NOTHING = (): void => {}

function write(
  c: Ctx,
  shared: LocalSharedStore,
  changes: readonly StatementChange[],
  statement: string,
  params: string | null = null,
): void {
  const username = c.get('creds').user
  const seen = new Set<string>()
  for (const change of changes) {
    const { db, key } = storeNames(change.container)
    // a statement is written once per container, whatever it does to it twice
    const id = `${db}\u0000${key}\u0000${change.effect}`
    if (seen.has(id)) continue
    seen.add(id)
    try {
      shared.recordTracked(db, key, {
        kind: change.effect,
        username,
        operation: change.operation,
        statement,
        params,
      })
    } catch (e) {
      // the log is a record of what ran: failing to write it does not undo the statement
      console.error('tracking:', e)
    }
  }
}

/**
 * Before a statement of the console runs: which tracked containers it would change. The answer is
 * the function to call once it has run without an error; it writes the log entries.
 */
export async function prepareTracking(
  c: Ctx,
  ctx: EngineCtx,
  statement: string,
  effect: string,
): Promise<() => void> {
  if (effect !== 'data' && effect !== 'structure') return NOTHING
  const shared = sharedStore(c)
  const db = databaseOf(ctx)
  if (shared === null || db === null) return NOTHING
  const lang = ctx.engine.feature('queryLanguage')
  if (lang?.changes === undefined) return NOTHING
  let changes: StatementChange[]
  try {
    // asked only when something of the database is tracked: one look into the store per statement
    if (!shared.tracksAnything(db)) return NOTHING
    changes = await lang.changes(statement, ctx.session)
  } catch {
    return NOTHING
  }
  if (changes.length === 0) return NOTHING
  // a statement with a secret is recorded as it is logged
  const text = lang.redact?.(statement, ctx.session) ?? statement
  return () => write(c, shared, changes, text)
}

/**
 * The statements a change set of the record pages ran against its container. Each is recorded
 * with its bound values; what only frames the change (a transaction's BEGIN) is left out.
 */
export function trackRecordChanges(
  c: Ctx,
  ctx: EngineCtx,
  container: ObjectRef,
  executed: readonly NativeQuery[],
): void {
  const shared = sharedStore(c)
  if (shared === null || executed.length === 0) return
  const { db, key } = storeNames(container)
  try {
    if (shared.trackingHead(db, key) === null) return
  } catch {
    return
  }
  const lang = ctx.engine.feature('queryLanguage')
  for (const q of executed) {
    const info = lang?.classify(q.text, ctx.session as Session)
    if (info !== undefined && info.effect !== 'data') continue
    write(
      c,
      shared,
      [{ container, effect: 'data', operation: info?.type ?? '' }],
      q.text,
      q.params !== undefined && q.params.length > 0 ? JSON.stringify(q.params) : null,
    )
  }
}

/**
 * Runs a change of the object forms and records its statements for the tracked containers they
 * change. The plan is read before it runs (a table it drops can still be named then); without
 * anything tracked in the database, or without `changes`, the change just runs.
 */
export async function withTrackedDdl(
  c: Ctx,
  ctx: EngineCtx,
  plan: () => Promise<NativeQuery[]>,
  apply: () => Promise<NativeQuery[]>,
): Promise<NativeQuery[]> {
  const pending: Array<() => void> = []
  const shared = sharedStore(c)
  const db = databaseOf(ctx)
  const lang = ctx.engine.feature('queryLanguage')
  let tracked = false
  try {
    tracked = shared !== null && db !== null && lang?.changes !== undefined && shared.tracksAnything(db)
  } catch {
    tracked = false
  }
  if (tracked) {
    try {
      for (const q of await plan()) {
        // a planned statement is recorded alone, without the comment the plan shows with it
        const text = q.step?.statement ?? q.text
        const effect = lang?.classify(text, ctx.session).effect ?? 'other'
        pending.push(await prepareTracking(c, ctx, text, effect))
      }
    } catch {
      // a plan that cannot be made is the apply's to report
      pending.length = 0
    }
  }
  const ran = await apply()
  for (const record of pending) record()
  return ran
}
