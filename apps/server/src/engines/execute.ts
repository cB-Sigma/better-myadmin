import type {
  EngineExecuteRequest,
  EngineExecuteResponse,
  EngineKeepAliveResponse,
  EngineStatementResult,
} from '@bettermyadmin/contracts'
import type { Cell, ColumnMeta, EngineError } from '@bettermyadmin/engine-api'
import type { Scope, Session, StatementInfo } from '@bettermyadmin/engine-api/server'
import type { Context } from 'hono'
import type { z } from 'zod'
import { BmaError, ValidationError } from '../http/errors.ts'
import type { ServerEnv } from '../routes/server.ts'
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
  // what the kept rows weigh, cells counted up to where they are cut
  let weight = 0
  let overflow = false
  const execute = async (sent: string, contained: boolean) => {
    let columns: ColumnMeta[] | null = null
    let rows: Cell[][] = []
    let documents: Record<string, Cell>[] | null = null
    let affected: number | null = null
    let message: string | null = null
    let ms = 0
    let error: EngineError | null = null
    const notices: EngineStatementResult['notices'] = []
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
      if (item.kind === 'columns') {
        // a statement with several results (a rule that adds commands): the last one is shown
        columns = item.columns
        rows = []
        documents = null
        weight = 0
        overflow = false
      } else if (item.kind === 'rows') {
        for (const row of item.rows) {
          if (rows.length > req.limit || overflow) continue
          for (const cell of row) weight += Math.min(cellSize(cell), req.truncate)
          // the first row is always shown, whatever it weighs
          if (weight > RESULT_BYTES && rows.length > 0) overflow = true
          else rows.push(row)
        }
      } else if (item.kind === 'documents') {
        documents ??= []
        for (const doc of item.documents) if (documents.length <= req.limit) documents.push(doc)
      } else if (item.kind === 'done') {
        affected = item.affected
        message = item.message
        ms = item.ms
      } else if (item.kind === 'notice') {
        notices.push({ level: item.level, message: item.message, ...(item.code ? { code: item.code } : {}) })
      } else if (item.kind === 'error') {
        error = item.error
      }
    }
    if (error !== null) ms = performance.now() - started
    return { columns, rows, documents, affected, message, ms, error: error as EngineError | null, notices }
  }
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
  const { columns, affected, message, ms, error, notices } = ran
  let rows = ran.rows
  let documents = ran.documents
  const hasMore = overflow || rows.length > req.limit || (documents !== null && documents.length > req.limit)
  if (hasMore) {
    rows = rows.slice(0, req.limit)
    if (documents !== null) documents = documents.slice(0, req.limit)
  }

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
  const truncated: Array<[number, number]> = []
  rows = rows.map((row, r) =>
    row.some((cell) => cellSize(cell) > req.truncate)
      ? row.map((cell, n) => {
          if (cellSize(cell) <= req.truncate) return cell
          truncated.push([r, n])
          return cutCell(cell, req.truncate)
        })
      : row,
  )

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
    // a line the server names is a line of the text that was sent: of the statement as written
    // only when that is what ran
    const line = paged ? null : error.line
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
            ? lineAt(script, part.start) + line - 1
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

/** Where a result stops being read into the answer: what its cells weigh together. */
const RESULT_BYTES = 32 * 1024 * 1024

/** What a cell weighs in the answer: characters of text, bytes of binary data, the JSON of anything else. */
function cellSize(cell: Cell): number {
  if (cell === null) return 0
  if (typeof cell === 'string') return cell.length
  if ('b64' in cell) return cell.bytes
  if ('t' in cell) return cell.v.length
  return JSON.stringify(cell).length
}

/** The beginning of a cell. A structured value becomes the beginning of its JSON text. */
function cutCell(cell: Cell, max: number): Cell {
  if (cell === null) return cell
  if (typeof cell === 'string') return cell.slice(0, max)
  if ('b64' in cell) {
    const bytes = Math.floor(max / 3) * 3
    return { b64: cell.b64.slice(0, (bytes / 3) * 4), bytes: cell.bytes }
  }
  if ('t' in cell) return { t: cell.t, v: cell.v.slice(0, max) }
  return JSON.stringify(cell).slice(0, max)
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
    run: for (const [index, part] of parts.entries()) {
      // a unit the script repeats (`GO 5`) runs that many times, each run a result of its own
      const times = Math.max(1, Math.min(part.repeat ?? 1, MAX_REPEAT))
      for (let n = 1; n <= times; n++) {
        const result = await runStatement(ctx, c, req, part, index, text)
        statements.push(times > 1 ? { ...result, run: n } : result)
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
      transaction: broken ? null : session.transaction,
      tab: sticky ? (req.tab as string) : null,
      ...(broken
        ? { sessionLost: sticky, transactionLost: sticky && (before === 'open' || before === 'failed') }
        : {}),
    }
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
