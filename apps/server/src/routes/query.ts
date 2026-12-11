import {
  CancelRequest,
  type CancelResponse,
  QueryRequest,
  type QueryResponse,
  SimulateRequest,
  type SimulateResponse,
} from '@bettermyadmin/contracts'
import { type Conn, USER_STATEMENT } from '@bettermyadmin/engine-mysql'
import { Hono } from 'hono'
import { gridHook, gridMeta } from '../browse/service.ts'
import { resolveViewState } from '../browse/view-state.ts'
import { ValidationError } from '../http/errors.ts'
import { parseJson } from '../http/validate.ts'
import { afterSqlBox } from '../metadata/hooks.ts'
import { MetaRequest } from '../metadata/service.ts'
import { type SqlBoxResult, runSqlBox } from '../query/pipeline.ts'
import { checkSqlSignature } from '../query/signature.ts'
import { simulateDml } from '../query/simulate.ts'
import { setTrackedDatabase } from '../table/tracker.ts'
import { mbLongerThan } from '../util/mb.ts'
import type { ServerEnv } from './server.ts'
import { withConn } from './sql.ts'

export const queryRoutes = new Hono<ServerEnv>()

/** Connections running a query, by `${sessionId}\0${server}\0${queryId}` (for KILL QUERY). */
const running = new Map<string, Conn>()

/** POST /api/servers/:s/query — the SQL tab (pma: /import with sql_query) */
queryRoutes.post('/', async (c) => {
  const { cfg, engines } = c.get('deps')
  const req = await parseJson(c, QueryRequest)
  if (req.sql.trim() === '') throw new ValidationError(c.get('tr').gettext('Missing value in the form!'))
  // ImportController: Assert::stringNotEmpty($delimiter) only when rollback_query is posted; the same
  // envelope as a request the contract refuses
  if (req.rollback === true && req.delimiter === '') {
    // i18n-new: API error (phpMyAdmin has no JSON API)
    throw new ValidationError(c.get('tr').gettext('Invalid request.'))
  }
  const session = c.get('session')
  // A query that came from a URL runs only with a valid signature (Core::checkSqlQuerySignature);
  // phpMyAdmin then ignores the unsigned sql_query and reports the missing parameter.
  if (
    req.sig !== undefined &&
    !checkSqlSignature(req.sql, req.sig, session.hmacSecret, cfg.blowfish_secret)
  ) {
    throw new ValidationError(`${c.get('tr').gettext('Missing parameter:')} sql_query`)
  }
  // Current::$database of the statements' tracking
  await setTrackedDatabase(c, req.db ?? '')
  const executed = c.get('executed')
  const server = c.get('serverIndex')
  const conn = await engines.conn(
    session.id,
    server,
    c.get('creds'),
    executed,
    undefined,
    c.get('language').mysqlLocale,
  )
  const runKey = req.queryId !== undefined ? `${session.id}\u0000${server}\u0000${req.queryId}` : null
  if (runKey !== null) running.set(runKey, conn)
  let discard = false
  let r: SqlBoxResult | null = null
  // the results grid (row actions, sort links, FK links) for the SQL tab
  const meta = req.grid === true ? new MetaRequest(c, { db: req.db ?? '' }) : null
  try {
    let grid: Parameters<typeof runSqlBox>[1]['grid']
    if (meta !== null) {
      const settings = await meta.settings()
      grid = gridHook(
        {
          cfg: settings,
          conn,
          tr: c.get('tr'),
          hmacSecret: session.hmacSecret,
          server,
          isBrowseDistinct: false,
          meta: await gridMeta(meta),
        },
        {
          sqlQuery: (sql) => sql,
          view: (sql, info, pos, maxRows) =>
            resolveViewState(
              session,
              server,
              req.db ?? '',
              sql,
              info.flags.queryType === 'EXPLAIN',
              { pos, maxRows },
              settings,
            ),
        },
      )
    }
    r = await runSqlBox(
      {
        sql: req.sql,
        db: req.db ?? '',
        table: req.table ?? '',
        pos: req.pos,
        maxRows: req.maxRows ?? cfg.MaxRows,
        delimiter: req.delimiter,
        fkChecks: req.fkChecks,
        rollback: req.rollback,
        params: req.params,
        showAsPhp: req.showAsPhp,
        profiling: req.profiling,
        // pma: a signed query is a GET to /sql (Refresh, Profiling, browse links)
        viaSql: req.viaSql === true || req.sig !== undefined,
        noTable: req.noTable,
      },
      {
        cfg,
        conn,
        hmacSecret: session.hmacSecret,
        executed,
        session,
        server,
        tr: c.get('tr'),
        ...(grid !== undefined ? { grid } : {}),
      },
    )
    discard = r.discardConnection
    const body: QueryResponse = {
      statements: r.statements,
      executed: cfg.DBG.sql ? executed : [],
      db: r.db === '' ? null : r.db,
      table: r.table === '' ? null : r.table,
      reloadNavigation: r.reloadNavigation,
      // reloadQuerywindow.sql_query (the console's "current query")
      sqlQuery: !mbLongerThan(r.sqlQuery, cfg.MaxCharactersInDisplayedSQL - 1) ? r.sqlQuery : '',
    }
    if (r.ajaxReload !== undefined) body.ajaxReload = r.ajaxReload
    return c.json(body)
  } finally {
    meta?.close()
    if (runKey !== null) running.delete(runKey)
    // like PHP's connection close: a transaction left open or a changed session setting is discarded
    if (discard) conn.destroy()
    else conn.release()
    if (r !== null) {
      // StatementHistory + RecentTableHandling middlewares (pma: src/Application.php)
      await afterSqlBox(c, {
        db: req.db ?? '',
        table: req.table ?? '',
        current: { db: r.db, table: r.table, sqlQuery: r.sqlQuery },
        noHistory: req.noHistory === true,
        bookmark:
          req.bookmark !== undefined && r.bookmarkable === true
            ? { ...req.bookmark, sql: req.sql }
            : undefined,
      })
    }
  }
})

/**
 * POST /api/servers/:s/query/simulate — "Simulate query".
 * pma: src/Controllers/Import/SimulateDmlController.php
 */
queryRoutes.post('/simulate', async (c) => {
  const { cfg } = c.get('deps')
  const req = await parseJson(c, SimulateRequest)
  const session = c.get('session')
  const body: SimulateResponse = await withConn(c, (conn) =>
    simulateDml(req.sql, req.delimiter, req.db ?? '', conn, conn.serverInfo?.context, {
      hmacSecret: session.hmacSecret,
      blowfishSecret: cfg.blowfish_secret,
      tr: c.get('tr'),
    }),
  )
  return c.json(body)
})

/** POST /api/servers/:s/query/cancel — KILL QUERY on the connection running `queryId`. */
queryRoutes.post('/cancel', async (c) => {
  const { engines } = c.get('deps')
  const req = await parseJson(c, CancelRequest)
  const session = c.get('session')
  const server = c.get('serverIndex')
  const conn = running.get(`${session.id}\u0000${server}\u0000${req.queryId}`)
  if (conn !== undefined) {
    // KILL QUERY interrupts whatever the link runs: only the user's statement, never the pipeline's
    // own statements (USE, SHOW VARIABLES, the tracking probe); before it starts, it is not sent at all
    if (conn.activeLabel === USER_STATEMENT)
      await engines
        .of(server)
        .connector.cancel(engines.request(session.id, server, c.get('creds')), { threadId: conn.threadId })
    else conn.cancelled = true
  }
  const body: CancelResponse = { killed: conn !== undefined }
  return c.json(body)
})
