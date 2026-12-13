import type {
  EngineExecuteRequest,
  EngineExecuteResponse,
  EngineKeepAliveResponse,
  EngineStatementResult,
} from '@bettermyadmin/contracts'
import type { EngineError } from '@bettermyadmin/engine-api'
import type { Scope, Session, StatementInfo } from '@bettermyadmin/engine-api/server'
import type { Context } from 'hono'
import type { z } from 'zod'
import { BmaError, ValidationError } from '../http/errors.ts'
import { withMeta } from '../metadata/service.ts'
import type { ServerEnv } from '../routes/server.ts'
import { type Collected, ResultCollector, cutRows, sameLines } from './collect.ts'
import { ConsoleBusyError, ConsoleExpiredError, ConsoleLimitError } from './console-sessions.ts'
import {
  type EngineCtx,
  EngineHttpError,
  engineCtxOf,
  neutralEngine,
  openRequest,
  recordToken,
  rethrow,
  scopeKey,
  unsupported,
} from './http.ts'
import { prepareTracking } from './tracking.ts'

/**
 * The query console of the engine-neutral API: a script is split by the engine's language port and
 * run statement by statement, so each has its own result or error, and a statement that must run
 * outside a transaction block (VACUUM, CREATE DATABASE) can be part of a script.
 */

// biome-ignore lint/suspicious/noExplicitAny: any route path/input
type Ctx = Context<ServerEnv, any, any>
type Request = z.output<typeof EngineExecuteRequest>

/** The most runs of one unit a script can ask for (`GO 1000`): each run is a result of the answer. */
const MAX_REPEAT = 1000

/** The 1-based line of an offset in a text. */
function lineAt(text: string, offset: number): number {
  let line = 1
  for (let i = text.indexOf('\n'); i >= 0 && i < offset; i = text.indexOf('\n', i + 1)) line++
  return line
}

const UNKNOWN: Pick<StatementInfo, 'type' | 'effect' | 'reloads' | 'pageable' | 'single'> = {
  type: '',
  effect: 'other',
  reloads: true,
  pageable: false,
}

async function runStatement(
  ctx: EngineCtx,
  c: Ctx,
  req: Request,
  part: { text: string; start: number; end: number },
  index: number,
  script: string,
): Promise<EngineStatementResult> {
  const { session, engine } = ctx
  const lang = engine.feature('queryLanguage')
  const sql = engine.feature('sqlLanguage')
  const info = lang === null ? UNKNOWN : lang.classify(part.text, session)
  let text = part.text
  let paged = false
  if (lang !== null && info.pageable) {
    // one row more than is shown says whether there are more
    const rewritten = lang.rewrite(
      part.text,
      { limit: req.limit + 1, offset: req.offset, ...(req.orderBy ? { orderBy: req.orderBy } : {}) },
      session,
    )
    if (rewritten !== null) {
      text = rewritten
      paged = true
    }
  }
  if (req.orderBy !== undefined && !paged) {
    // i18n-new: API error of the engine-neutral API (phpMyAdmin has one engine)
    throw new ValidationError(c.get('tr').gettext('This statement cannot be sorted.'))
  }
  // a statement that holds a secret (a password clause) is logged without it
  const loggable = (sent: string): string | undefined => {
    const safe = lang?.redact?.(sent, session) ?? sent
    return safe === sent ? undefined : safe
  }
  const signal = statementSignal(c)
  // an engine whose unit says several things in an order that matters keeps all of them
  const ordered = ctx.caps.has('query.messages')
  const execute = async (sent: string, contained: boolean): Promise<Collected> => {
    const collector = new ResultCollector({ limit: req.limit, truncate: req.truncate, ordered })
    const started = performance.now()
    for await (const item of session.execute(
      { language: req.query.language, text: sent },
      {
        maxRows: req.limit + 1,
        signal,
        label: 'console',
        ...(contained ? { contained } : {}),
        ...(loggable(sent) !== undefined ? { logAs: loggable(sent) as string } : {}),
      },
    )) {
      collector.add(item)
    }
    return collector.finish(performance.now() - started)
  }
  // which tracked tables the statement would change is asked before it runs (engines/tracking.ts)
  const recordTracked = await prepareTracking(c, ctx, part.text, info.effect)
  // Inside an open transaction the limited attempt is contained: its failure must not be what
  // aborts the transaction, or the statement could not be sent again as it was written.
  let ran = await execute(text, paged)
  if (paged && ran.error?.kind === 'syntax' && session.transaction !== 'failed') {
    // The statement was sent inside the limiting query, and what the parser refused may be that
    // query's own words (`select 1 +` fails "at or near LIMIT"). Nothing ran: the statement is
    // sent as it was written, so that the message and the place are the ones of its own text.
    text = part.text
    paged = false
    ran = await execute(text, false)
  }
  const { columns, affected, message, ms, error, notices, hasMore, documents } = ran
  if (error === null) recordTracked()
  let rows = ran.rows

  // the rows of the whole result, when asked: the statement inside a counting query
  let total: number | null = null
  let totalError: EngineError | null = null
  if (req.count && paged && error === null && columns !== null && lang !== null) {
    const counting = lang.countQuery?.(part.text, session) ?? null
    if (counting !== null && !hasMore && req.offset === 0) total = rows.length
    else if (counting !== null && session.transaction !== 'failed') {
      for await (const item of session.execute(
        { language: req.query.language, text: counting },
        { maxRows: 1, signal, label: 'console count', contained: true },
      )) {
        if (item.kind === 'rows') {
          const value = item.rows[0]?.[0]
          if (typeof value === 'string' && /^\d+$/.test(value)) total = Number(value)
        } else if (item.kind === 'error') totalError = item.error
      }
    }
  }

  let editable: EngineStatementResult['editable'] = null
  if (
    error === null &&
    columns !== null &&
    sql !== null &&
    session.transaction !== 'failed' &&
    engine.data.identify !== undefined &&
    ctx.caps.has('edit.rows')
  ) {
    try {
      const source = await sql.editableSource(part.text, columns, session, engine.catalog)
      if (source !== null) {
        const ids = await engine.data.identify(session, source, columns, rows)
        if (rows.length === 0 || ids.some((id) => id !== null)) {
          editable = {
            container: { server: source.server, path: source.path.map((p) => ({ ...p })) },
            ids: ids.map((id) => recordToken(c, source, id)),
          }
        }
      }
    } catch {
      // the result is shown; it is only not editable
    }
  }

  // after the identities were read from the whole values: long cells are cut
  const cut = cutRows(rows, req.truncate)
  rows = cut.rows
  const truncated = cut.truncated

  // a line the server names is a line of the text that was sent: of the unit as written when the
  // two are the same up to that line (a row limit comes after the query's last word)
  const firstLine = lineAt(script, part.start)
  const lineOf = (line: number | null): number | null =>
    line !== null && sameLines(part.text, text, line) ? line : null
  let shown: EngineStatementResult['error'] = null
  if (error !== null) {
    let position = error.position
    if (position !== null && paged) {
      // the statement ran inside the limiting query: the server's offset is in that text
      // with a comment after its last word the statement is there without it (the comment was moved)
      let body = part.text
      let at = text.indexOf(body)
      while (at < 0) {
        const shorter = body.replace(/\s*(?:\/\*(?:[^*]|\*(?!\/))*\*\/|--[^\n]*)\s*$/, '')
        if (shorter === body) break
        body = shorter
        at = text.indexOf(body)
      }
      position = at >= 0 && position >= at && position <= at + body.length ? position - at : null
    }
    const line = lineOf(error.line)
    shown = {
      ...error,
      statement: part.text,
      position,
      line,
      scriptPosition: position === null ? null : part.start + position,
      scriptLine:
        position !== null
          ? lineAt(script, part.start + position)
          : line !== null
            ? firstLine + line - 1
            : null,
    }
  }
  return {
    index,
    text: part.text,
    start: part.start,
    end: part.end,
    type: info.type,
    effect: info.effect,
    reloads: info.reloads,
    single: info.single !== false,
    paged,
    columns,
    rows,
    documents,
    hasMore,
    ...(ordered && ran.earlier.length > 0 ? { earlier: ran.earlier } : {}),
    ...(ordered && ran.dropped > 0 ? { resultsDropped: ran.dropped } : {}),
    ...(ordered
      ? {
          messages: ran.messages.map((m) => {
            if (m.kind !== 'error') return m
            const at = lineOf(m.line)
            return { ...m, line: at, scriptLine: at === null ? null : firstLine + at - 1 }
          }),
        }
      : {}),
    ...(truncated.length > 0 ? { truncated } : {}),
    ...(req.count ? { total, totalError } : {}),
    editable,
    affected,
    message,
    ms: Math.round(ms * 1000) / 1000,
    notices,
    error: shown,
  }
}

/**
 * What ends a statement of the console early: the request being closed, and `ExecTimeLimit`
 * (seconds, 0 for none) as for a transfer. The statement is cancelled on the server.
 */
function statementSignal(c: Ctx): AbortSignal {
  const seconds = c.get('deps').cfg.ExecTimeLimit
  const closed = c.req.raw.signal
  return seconds > 0 ? AbortSignal.any([closed, AbortSignal.timeout(seconds * 1000)]) : closed
}

/**
 * The query history of the person (pma: StatementHistory): in the session, and in the local store
 * when `QueryHistoryDB` is on. Failing to write it never fails the run.
 */
async function recordConsoleHistory(c: Ctx, scope: Scope, text: string): Promise<void> {
  const db = scope.level === 'namespace' ? (scope.path[0]?.name ?? '') : ''
  try {
    await withMeta(c, { db }, async (m) => (await m.meta()).history().setHistory(db, '', m.user, text))
  } catch (e) {
    console.error('history:', e)
  }
}

/** POST …/execute */
export async function executeScript(c: Ctx, scope: Scope, req: Request): Promise<EngineExecuteResponse> {
  const { engine } = neutralEngine(c)
  if (!engine.descriptor.languages.some((l) => l.id === req.query.language)) {
    throw new ValidationError(`The server's engine has no query language "${req.query.language}"`)
  }
  const { engines } = c.get('deps')
  const request = openRequest(c, scope)
  const sticky = req.tab !== undefined && engine.descriptor.staticCapabilities.includes('query.session')
  let session: Session
  let finish: (broken: boolean) => void
  let expires: () => string | null = () => null
  try {
    if (sticky) {
      const taken = await engines.consoles.take(request.loginKey, req.tab as string, scopeKey(scope), () =>
        engine.connector.openDedicated(request),
      )
      session = taken.session
      finish = (broken) => (broken ? taken.discard() : taken.done(taken.session.transaction))
      expires = () => {
        const at = engines.consoles.state(request.loginKey, req.tab as string).idleExpiresAt
        return at === null ? null : new Date(at).toISOString()
      }
    } else {
      const pooled = await engine.connector.open(request)
      session = pooled
      // a pooled session goes back clean: the engine ends what the script left open
      finish = (broken) => (broken ? pooled.destroy() : pooled.release())
    }
  } catch (e) {
    if (e instanceof ConsoleLimitError) {
      throw new BmaError(
        'CONFLICT',
        // i18n-new: API error of the engine-neutral API (phpMyAdmin keeps no session per console)
        c
          .get('tr')
          .gettext('Too many consoles of this login are running a query. Wait for one to finish.'),
        409,
      )
    }
    if (e instanceof ConsoleBusyError) {
      throw new BmaError(
        'CONFLICT',
        // i18n-new: API error of the engine-neutral API (phpMyAdmin has one engine)
        c
          .get('tr')
          .gettext('This console is still running a query.'),
        409,
      )
    }
    if (e instanceof ConsoleExpiredError) {
      throw new BmaError(
        'CONSOLE_EXPIRED',
        // i18n-new: API error of the engine-neutral API (phpMyAdmin keeps no session per console)
        c
          .get('tr')
          .gettext(
            'The session of this console was ended because it was idle, and its open transaction was rolled back. Nothing of that transaction was saved.',
          ),
        409,
        { transactionRolledBack: true },
      )
    }
    throw rethrow(engine.connector, e)
  }
  const name = req.tab ?? req.runId
  const stopped =
    name !== undefined
      ? engines.consoles.running(request.loginKey, name, session.target, () =>
          engine.connector.cancel(request, session.target).then(
            () => {},
            () => {},
          ),
        )
      : () => {}
  let broken = false
  let finished = false
  // what the tab's session had open when the run began: lost with the connection
  const before = sticky ? session.transaction : null
  try {
    const ctx = await engineCtxOf(c, session, request)
    const lang = engine.feature('queryLanguage')
    const text = req.query.text
    const parts =
      lang !== null
        ? lang.split(text, session)
        : text.trim() === ''
          ? []
          : [{ text, start: 0, end: text.length }]
    if (req.orderBy !== undefined && parts.length !== 1) {
      // i18n-new: API error of the engine-neutral API (phpMyAdmin has one engine)
      throw new ValidationError(c.get('tr').gettext('Only a single statement can be sorted.'))
    }
    const statements: EngineStatementResult[] = []
    let skipped = 0
    // Stopping a statement cost the session (an engine that can only end the connection to stop
    // it, `EngineDescriptor.cancel`): what the session held when the statement began is gone.
    let ended = false
    let held = before
    run: for (const [index, part] of parts.entries()) {
      // a unit the script repeats (`GO 5`) runs that many times, each run a result of its own
      const times = Math.max(1, Math.min(part.repeat ?? 1, MAX_REPEAT))
      for (let n = 1; n <= times; n++) {
        const result = await runStatement(ctx, c, req, part, index, text)
        statements.push(times > 1 ? { ...result, run: n } : result)
        if (result.error?.kind === 'cancelled' && session.lost === true) {
          ended = true
          skipped = parts.length - index - 1
          break run
        }
        if (sticky) held = session.transaction
        if (result.error !== null) {
          if (result.error.kind === 'connection') broken = true
          if (broken || req.onError === 'stop') {
            skipped = parts.length - index - 1
            break run
          }
        }
      }
    }
    const body: EngineExecuteResponse = {
      statements,
      skipped,
      transaction: broken || ended ? null : session.transaction,
      tab: sticky ? (req.tab as string) : null,
      ...(broken
        ? { sessionLost: sticky, transactionLost: sticky && (before === 'open' || before === 'failed') }
        : {}),
      ...(ended
        ? {
            sessionLost: sticky,
            transactionLost: sticky && (held === 'open' || held === 'failed'),
            sessionLostBy: 'cancel' as const,
          }
        : {}),
    }
    if (req.history && statements.length > 0 && skipped === 0 && statements.every((r) => r.error === null)) {
      // a statement with a secret is kept as it is logged
      const ran = parts.map((p) => lang?.redact?.(p.text, session) ?? p.text)
      await recordConsoleHistory(c, scope, ran.length === 1 ? (ran[0] as string) : ran.join(';\n'))
    }
    // the session is not used again
    if (ended) broken = true
    stopped()
    finish(broken)
    finished = true
    // the idle period starts where the run ends
    return { ...body, idleExpiresAt: broken ? null : expires() }
  } catch (e) {
    const error = e instanceof BmaError ? null : engine.connector.normaliseError(e)
    if (error?.kind === 'connection') {
      broken = true
      // the tab's session was gone before a statement could run: said with the error
      if (sticky) {
        const lost = new EngineHttpError(error)
        Object.assign(lost.extra, {
          sessionLost: true,
          transactionLost: before === 'open' || before === 'failed',
        })
        throw lost
      }
    }
    throw rethrow(engine.connector, e)
  } finally {
    if (!finished) {
      stopped()
      finish(broken)
    }
  }
}

/** POST execute/cancel: false when nothing of that name runs. */
export async function cancelRun(c: Ctx, name: string): Promise<boolean> {
  const { engine } = neutralEngine(c)
  if (!engine.descriptor.staticCapabilities.includes('query.cancel')) throw unsupported(c, 'query.cancel')
  const request = openRequest(c, { level: 'server' })
  const target = c.get('deps').engines.consoles.target(request.loginKey, name)
  if (target === null) return false
  try {
    await engine.connector.cancel(request, target)
  } catch (e) {
    throw rethrow(engine.connector, e)
  }
  return true
}

/** POST execute/close */
/** POST execute/keep-alive: the tab's session counts as used now. */
export function keepConsoleTab(c: Ctx, tab: string): EngineKeepAliveResponse {
  neutralEngine(c)
  const request = openRequest(c, { level: 'server' })
  const state = c.get('deps').engines.consoles.state(request.loginKey, tab, true)
  return {
    ...state,
    idleExpiresAt: state.idleExpiresAt === null ? null : new Date(state.idleExpiresAt).toISOString(),
  }
}

export function closeConsoleTab(c: Ctx, tab: string): boolean {
  neutralEngine(c)
  const request = openRequest(c, { level: 'server' })
  return c.get('deps').engines.consoles.close(request.loginKey, tab)
}
