import type { Executed } from '@bettermyadmin/contracts'
import type { EngineError } from '@bettermyadmin/engine-api'
import type {
  Connector,
  Engine,
  FeatureKey,
  FeaturePorts,
  OpenRequest,
} from '@bettermyadmin/engine-api/server'
import {
  ExecutedLog,
  MYSQL_SQL,
  type MysqlHost,
  type MysqlOpenRequest,
  createMysqlEngine,
  mysqlErrorOf,
} from '@bettermyadmin/engine-mysql'
import { BmaError } from '../http/errors.ts'

/**
 * The MySQL-family engine behind the engine-neutral API, for a server that asks for it
 * (`Servers[i].neutral_api`): `createMysqlEngine` on the connector the MySQL page services use, so
 * a login has one set of pools and a request one connection whichever API it calls.
 *
 * Two things differ between the page services' connection layer and what the neutral routes
 * expect of an engine, and both are settled here instead of in either:
 *
 * - A failed statement is thrown as the API's `MysqlError` (the `MYSQL_ERROR` envelope), which the
 *   neutral routes pass on as the application error it is. Here it is thrown again in the engine's
 *   own form, so the answer is the `ENGINE_ERROR` envelope every engine gives.
 * - The connection layer writes the request's statement list itself and takes that list from an
 *   `ExecutedLog`; the neutral routes hand a `StatementLog`. The statements are passed on to it.
 * - A request of the MySQL pages has one user link, named by the connection collation and the
 *   language's locale, which the neutral routes do not pass. A session opened here joins the link
 *   the request already holds (the user preferences read on it before the route runs) instead of
 *   taking a second connection of the login's pool with other settings.
 */

/** A statement the server refused, in the neutral form: what the connector's `normaliseError` answers. */
class MysqlStatementError extends Error {
  readonly engineError: EngineError
  constructor(error: EngineError) {
    super(error.message)
    this.name = 'MysqlStatementError'
    this.engineError = error
  }
}

type AnyFn = (...args: unknown[]) => unknown

/** The object with every method's failure passed through `reform`, thrown or rejected. */
function guarded<T extends object>(port: T, reform: (e: unknown) => unknown): T {
  const out: Record<string, unknown> = {}
  for (const [name, member] of Object.entries(port)) {
    if (typeof member !== 'function') {
      out[name] = member
      continue
    }
    out[name] = (...args: unknown[]) => {
      let result: unknown
      try {
        result = (member as AnyFn).apply(port, args)
      } catch (e) {
        throw reform(e)
      }
      if (result instanceof Promise) {
        return result.catch((e: unknown) => {
          throw reform(e)
        })
      }
      return result
    }
  }
  return out as T
}

/** A statement list that passes each entry on to the log of an open request. */
function forwarding(log: OpenRequest['log']): Executed[] {
  const entries: Executed[] = []
  entries.push = (...items: Executed[]): number => {
    for (const e of items) {
      log.record({
        query: { language: MYSQL_SQL, text: e.sql },
        ...(e.label !== undefined ? { label: e.label } : {}),
        ms: e.ms,
        rows: null,
      })
    }
    return 0
  }
  return entries
}

/**
 * `connector`: the one of the MySQL page services (`MysqlConnector` over the application's pools);
 * `host`: what the connection layer was given, which knows the application's error of a statement.
 */
export function mysqlNeutralEngine(
  connector: Connector,
  host: Pick<MysqlHost, 'isMysqlError' | 'requestScope'>,
): Engine {
  const reform = (e: unknown): unknown => {
    if (!host.isMysqlError(e)) return e
    const error = mysqlErrorOf(e)
    return error === null ? e : new MysqlStatementError(error)
  }
  /** The collation and locale of the user link this request holds for the login, when it holds one. */
  const held = (req: OpenRequest): { collation?: string; locale?: string } => {
    // the key of a user link (PoolManager.acquire): 'user', the login key, the collation, the locale
    const prefix = `user\u0000${req.loginKey}\u0000`
    for (const key of host.requestScope()?.links.keys() ?? []) {
      if (!key.startsWith(prefix)) continue
      const [collation, locale] = key.slice(prefix.length).split('\u0000')
      if (collation !== undefined && locale !== undefined) return { collation, locale }
    }
    return {}
  }
  const request = (req: OpenRequest): MysqlOpenRequest => ({
    ...req,
    ...held(req),
    log: req.log instanceof ExecutedLog ? req.log : new ExecutedLog(forwarding(req.log)),
  })
  const engine = createMysqlEngine({
    probe: (server, creds) => connector.probe(server, creds),
    open: (req) => connector.open(request(req)).catch((e: unknown) => Promise.reject(reform(e))),
    openDedicated: (req) =>
      connector.openDedicated(request(req)).catch((e: unknown) => Promise.reject(reform(e))),
    cancel: (req, target) => connector.cancel(req, target),
    dropLogin: (key) => connector.dropLogin(key),
    // the pools are the page services': they are closed by their owner
    closeAll: async () => {},
    normaliseError(e: unknown): EngineError | null {
      if (e instanceof MysqlStatementError) return e.engineError
      // an application error is answered as it is
      return e instanceof BmaError ? null : connector.normaliseError(e)
    },
  })
  return Object.freeze({
    id: engine.id,
    descriptor: engine.descriptor,
    connector: engine.connector,
    catalog: guarded(engine.catalog, reform),
    data: guarded(engine.data, reform),
    types: guarded(engine.types, reform),
    capabilities: (session) => engine.capabilities(session),
    feature<K extends FeatureKey>(key: K): FeaturePorts[K] | null {
      const port = engine.feature(key) as object | null
      return port === null ? null : (guarded(port, reform) as FeaturePorts[K])
    },
  } satisfies Engine)
}
