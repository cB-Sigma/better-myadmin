import type { EngineExecuteResponse } from '@bettermyadmin/contracts'
import type { ContainerDescription, ObjectRef } from '@bettermyadmin/engine-api'
import { Button, MessageBox, NativeCheckbox, showMessage, useConfirm } from '@bettermyadmin/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useLocation } from '@tanstack/react-router'
import { useEffect, useMemo, useRef, useState } from 'react'
import { engineApi } from '../../lib/engine/api.ts'
import { capsOf } from '../../lib/engine/caps.ts'
import { queryLanguagesOf } from '../../lib/engine/language.ts'
import { ngettext, t } from '../../lib/i18n'
import { qk } from '../../lib/queryKeys.ts'
import { useServerScope } from '../shell/scope.ts'
import { SqlEditor } from '../sql/editor/SqlEditor.tsx'
import type { SqlEditorHandle } from '../sql/editor/types.ts'
import { DO_YOU_REALLY, confirmationText } from '../sql/logic.ts'
import { ResultPanel } from './ResultPanel.tsx'
import { ExplainLink } from './admin/ExplainLink.tsx'
import { SQL_DRAFT_EVENT, SQL_RAN_EVENT, type SqlRan, sqlDraft } from './admin/sql-draft.ts'
import { EngineErrorBox, fill, isBusy } from './common.tsx'
import { destructiveStatement } from './destructive.ts'
import { type HistoryEntry, addToHistory, historyKey, loadHistory, saveHistory } from './history.ts'
import { readsObjectFacts, useObjectStatement } from './objectFacts.ts'
import { errorMarks } from './records.ts'
import { RESULT_PAGE_DEFAULT } from './results.ts'
import {
  type SessionLost,
  clock,
  holdsTransaction,
  keepAliveEvery,
  secondsLeft,
  sessionLostOf,
  warnWithin,
} from './sessionLost.ts'
import { ConsoleBookmarks, ServerHistory } from './store/ConsoleStore.tsx'

const newTabId = () => `t${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`

/** The statement another page handed over in the address (`?sql=`): shown, never run by itself. */
const handedOver = (search: string): string => new URLSearchParams(search).get('sql') ?? ''

/**
 * The query page (docs/architecture/18-multi-engine.md#queries-and-results): an editor in the
 * server's query language and, per statement of the script that was run, its rows, its message
 * and notices, or its error with the place marked in the editor. With a session kept for the page
 * (capability `query.session`) SET, temporary tables and an open transaction stay between runs: the
 * page shows the transaction's state and offers to commit it or roll it back. The session ends
 * with the page.
 *
 * A statement another page built (a function call, a REFRESH) arrives in the address as `?sql=` and
 * is put in the editor for the user to read and run. What was run is kept in this browser per
 * server and database (`history.ts`) and can be put back in the editor.
 */
export function SqlConsolePage({ ns, container }: { ns: ObjectRef; container?: ContainerDescription }) {
  const scope = useServerScope(ns.server)
  const qc = useQueryClient()
  const caps = capsOf(scope.data)
  const language = queryLanguagesOf(scope.data)[0]
  const session = caps.has('query.session')
  const canCancel = caps.has('query.cancel')
  // stopping a statement may cost the session (an engine that ends the connection to stop it)
  const cancelEndsSession = canCancel && scope.data?.neutral?.cancelEndsSession === true
  const confirm = useConfirm()
  const editor = useRef<SqlEditorHandle>(null)
  const tab = useRef(newTabId())
  const used = useRef(false)
  const [running, setRunning] = useState(false)
  // A script of batches goes on after a batch that failed, as in the engine's own tools (sqlcmd,
  // Management Studio); a script of statements stops. The tick box is the user's own choice.
  const [continueChoice, setContinueOnError] = useState<boolean | null>(null)
  const continueOnError = continueChoice ?? caps.has('query.messages')
  const [result, setResult] = useState<EngineExecuteResponse | null>(null)
  const [failure, setFailure] = useState<unknown>(null)
  const [transaction, setTransaction] = useState<EngineExecuteResponse['transaction']>(null)
  const [lost, setLost] = useState<SessionLost | null>(null)
  // when the server ends the tab's session if nothing uses it (an open transaction goes with it)
  const [idleExpiresAt, setIdleExpiresAt] = useState<string | null>(null)
  const limits = scope.data?.neutral?.console ?? null
  const lastScript = useRef('')
  // where the text that was run begins in the editor's script (a retry runs the rest of one)
  const scriptOffset = useRef(0)
  // the request that failed before a statement ran, when making it again can help (kind `busy`)
  const failedRun = useRef<(() => void) | null>(null)
  const search = useLocation({ select: (l) => l.searchStr })
  const draft = useMemo(() => sqlDraft.peekDraft(), [])
  // forgotten once on the screen, not while rendering: a render React throws away keeps it
  useEffect(() => sqlDraft.drop(draft), [draft])
  // biome-ignore lint/correctness/useExhaustiveDependencies: what the editor starts with is read once
  const arrived = useMemo(() => draft ?? { text: handedOver(search), run: false }, [draft])
  const given = arrived.text
  // on a table's page with nothing handed over, the editor starts with the query the server writes for it
  const starter = useObjectStatement(
    container?.ref ?? ns,
    'select',
    container !== undefined && given === '' && readsObjectFacts(scope.data),
  )
  const initial = given !== '' ? given : (starter.text ?? '')
  const database = ns.path.find((p) => p.kind === 'database')?.name ?? null
  const storeKey = historyKey(ns.server, database)
  const [history, setHistory] = useState<HistoryEntry[]>(() => loadHistory(storeKey))
  useEffect(() => setHistory(loadHistory(storeKey)), [storeKey])
  const remember = (text: string, failed: boolean) => {
    // other pages of this browser may have run something since: theirs is kept too
    const next = addToHistory(loadHistory(storeKey), { text, at: Date.now(), failed })
    saveHistory(storeKey, next)
    setHistory(next)
    const detail: SqlRan = { server: ns.server, database, text: text.trim(), failed }
    window.dispatchEvent(new CustomEvent(SQL_RAN_EVENT, { detail }))
  }
  // a statement handed over while the page is open replaces what the editor holds
  const handed = useRef(handedOver(search))
  useEffect(() => {
    const text = handedOver(search)
    if (text !== '' && text !== handed.current) editor.current?.setValue(text)
    handed.current = text
  }, [search])

  const completion = useQuery({
    queryKey: qk.engineCompletion(ns),
    // on the page's own session once it has one: what that session created or attached (temporary
    // tables, attached databases) is seen by it alone
    queryFn: () => engineApi.completion(ns, session && used.current ? tab.current : undefined),
    enabled: ns.path.length > 0,
    staleTime: 60_000,
    retry: false,
  })
  const autocomplete = useMemo(() => {
    if (completion.data === undefined) return null
    type Columns = { field: string; columnHint: string }[]
    const tables: Record<string, Columns> = {}
    // the same objects by the namespace each is in, for a language that writes `schema.name`
    const namespaces: Record<string, Record<string, Columns>> = {}
    for (const c of completion.data.containers) {
      const name = c.ref.path.at(-1)?.name
      if (name === undefined) continue
      const columns = c.fields.map((field) => ({ field, columnHint: '' }))
      tables[name] = columns
      const space = c.ref.path.at(-2)?.name
      if (space === undefined) continue
      const inside = namespaces[space] ?? {}
      inside[name] = columns
      namespaces[space] = inside
    }
    return { tables, namespaces, defaultTable: container?.ref.path.at(-1)?.name ?? '' }
  }, [completion.data, container])

  // the page's session ends with the page: an open transaction is rolled back by the server
  useEffect(() => {
    const id = tab.current
    const server = ns.server
    return () => {
      if (used.current) void engineApi.closeTab(server, id).catch(() => undefined)
    }
  }, [ns.server])

  /**
   * `keep`: a commit or rollback from the page's buttons, the results shown stay. `from`: the text
   * is the rest of the script that was run, from that offset of it (a retry after a busy error).
   */
  const run = async (text: string, opts: { keep?: boolean; from?: number } = {}) => {
    if (language === undefined || text.trim() === '' || running) return
    // what a person runs is asked about first when it drops, truncates, or changes every row
    // (phpMyAdmin's "Do you really want to execute"); the page's own COMMIT and a retry are not
    if (opts.keep !== true && opts.from === undefined && language.editor.startsWith('sql')) {
      const asked = destructiveStatement(text)
      if (
        asked !== null &&
        !(await confirm({ question: confirmationText(asked, t(DO_YOU_REALLY)), destructive: true }))
      )
        return
    }
    setRunning(true)
    setFailure(null)
    setLost(null)
    failedRun.current = null
    if (opts.keep !== true) {
      scriptOffset.current = opts.from === undefined ? 0 : scriptOffset.current + opts.from
      lastScript.current = text
      editor.current?.markErrors?.([])
    }
    const offset = scriptOffset.current
    used.current = session
    try {
      const r = await engineApi.execute(ns, {
        query: { language: language.id, text },
        limit: RESULT_PAGE_DEFAULT,
        onError: continueOnError ? 'continue' : 'stop',
        // what a person ran, not the page's own COMMIT or a retry, goes to their history on the server
        history: opts.keep !== true && opts.from === undefined,
        ...(session ? { tab: tab.current } : { runId: tab.current }),
      })
      // a broken connection took the session with it: nothing is open any more, the next run
      // starts another session
      const gone = sessionLostOf(r)
      setLost(gone)
      setTransaction(gone !== null ? 'idle' : r.transaction)
      setIdleExpiresAt(gone !== null ? null : (r.idleExpiresAt ?? null))
      if (opts.keep === true) {
        // a commit or rollback from the page's buttons: the results of the script stay
        const s = r.statements[0]
        if (s?.error != null) setFailure(s.error)
        else showMessage(s?.message ?? text, null, 'success')
      } else {
        setResult(r)
        editor.current?.markErrors?.(
          errorMarks(text, r.statements).map((m) => ({ ...m, from: m.from + offset, to: m.to + offset })),
        )
        // a retry is the script that is in the history already
        if (opts.from === undefined)
          remember(
            text,
            r.statements.some((s) => s.error !== null),
          )
      }
      if (r.statements.some((s) => s.reloads && s.error === null) || gone !== null) {
        void qc.invalidateQueries({ queryKey: qk.engineNav(ns.server) })
        // the names the editor completes: the session may see other objects now
        void qc.invalidateQueries({ queryKey: qk.engineCompletion(ns) })
      }
      if (r.statements.some((s) => s.effect !== 'read' && s.effect !== 'session'))
        void qc.invalidateQueries({ queryKey: qk.engineAll(ns.server) })
    } catch (e) {
      setFailure(e)
      const gone = sessionLostOf(e)
      if (gone !== null) {
        // also the answer to a run after the server ended the idle session: the statement was not
        // run and is not sent again by itself, since what it relied on is rolled back
        setLost(gone)
        setTransaction('idle')
        setIdleExpiresAt(null)
        if (gone.idle === true) setFailure(null)
      }
      if (isBusy(e)) failedRun.current = () => void run(text, opts)
      if (opts.keep !== true && opts.from === undefined) remember(text, true)
    } finally {
      setRunning(false)
    }
  }
  // While the page is visible and holds a transaction, it tells the server so at an interval well
  // below the idle limit; a hidden page stops, and the server's limit for a transaction applies.
  const holding = session && holdsTransaction(transaction)
  const every = keepAliveEvery(limits)
  useEffect(() => {
    if (!holding || every === null) return
    const server = ns.server
    const id = tab.current
    let stopped = false
    const beat = async () => {
      if (stopped || document.visibilityState !== 'visible') return
      try {
        const k = await engineApi.keepAlive(server, id)
        if (stopped) return
        if (k.expired) {
          // ended while the page was away: said here, in place of the next run's refusal
          setLost({ transaction: true, idle: true })
          setTransaction('idle')
          setIdleExpiresAt(null)
        } else if (k.alive) {
          setTransaction(k.transaction)
          setIdleExpiresAt(k.idleExpiresAt)
        }
      } catch {
        // a call that failed is tried again at the next interval; the run itself reports errors
      }
    }
    const timer = window.setInterval(() => void beat(), every)
    const seen = () => void beat()
    document.addEventListener('visibilitychange', seen)
    return () => {
      stopped = true
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', seen)
    }
  }, [holding, every, ns.server])
  // the time left is shown only when it is near, so the clock ticks only then
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!holding || idleExpiresAt === null) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [holding, idleExpiresAt])
  const left = secondsLeft(idleExpiresAt, transaction, now, warnWithin(limits))

  const submit = () => void run(editor.current?.getValue() ?? '')
  // What the console drawer hands over is run on arrival: on a page that just opened once its
  // language is known, on one that is open when the drawer says so.
  const runRef = useRef(run)
  runRef.current = run
  const ready = language !== undefined
  const toRun = useRef(arrived.run ? arrived.text : null)
  useEffect(() => {
    if (!ready || toRun.current === null) return
    const text = toRun.current
    toRun.current = null
    void runRef.current(text)
  }, [ready])
  useEffect(() => {
    const on = () => {
      const d = sqlDraft.takeDraft()
      if (d === null) return
      editor.current?.setValue(d.text)
      if (d.run) void runRef.current(d.text)
    }
    window.addEventListener(SQL_DRAFT_EVENT, on)
    return () => window.removeEventListener(SQL_DRAFT_EVENT, on)
  }, [])
  /**
   * A statement that failed because the database was locked is run again: with what the script
   * had after it when the script stopped there, alone when the script went on.
   */
  const retry = (s: EngineExecuteResponse['statements'][number]) => {
    const stoppedHere = result !== null && result.skipped > 0 && result.statements.at(-1) === s
    void run(stoppedHere ? lastScript.current.slice(s.start) : s.text, { from: s.start })
  }
  const cancel = async () => {
    // what the session holds goes with the statement: asked first when that is a transaction
    if (cancelEndsSession && session && holdsTransaction(transaction)) {
      const ok = await confirm({
        // i18n-new: confirmation before the query page stops a statement on an engine that ends the session to stop it, while a transaction is open
        question: t(
          'Stopping this statement can end the session of this page. Its open transaction would be rolled back, and its temporary tables, attached databases and session settings would be gone. Stop it?',
        ),
        destructive: true,
        force: true,
      })
      if (!ok) return
    }
    try {
      const r = await engineApi.cancel(ns.server, session ? { tab: tab.current } : { runId: tab.current })
      // i18n-new: the query page's Stop found nothing running any more
      if (!r.cancelled) showMessage(t('Nothing is running.'), null, 'warning')
    } catch (e) {
      setFailure(e)
    }
  }

  if (language === undefined) return null
  const allRead = result?.statements.every((s) => s.effect === 'read') ?? false
  return (
    <div className="space-y-3" data-testid="engine-console">
      <div className="rounded-(--radius) border border-border">
        <SqlEditor
          key={starter.waiting ? 'waiting' : 'ready'}
          handleRef={editor}
          id="engine_sqlquery"
          autoFocus
          ariaLabel={t('SQL query')}
          initialValue={initial}
          rows={9}
          codemirror
          language={language.editor}
          lint={null}
          autocomplete={autocomplete}
          onSubmit={submit}
        />
      </div>
      <div className="flex flex-wrap items-center gap-3 text-[13px]">
        <Button variant="primary" onClick={submit} disabled={running} data-testid="engine-run">
          {t('Go')}
        </Button>
        {canCancel && (
          <Button onClick={() => void cancel()} disabled={!running} data-testid="engine-cancel">
            {/* i18n-new: stops the statement the query page is running */}
            {t('Stop')}
          </Button>
        )}
        <ExplainLink ns={ns} text={() => editor.current?.getValue() ?? ''} />
        {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
        <label className="flex items-center gap-1">
          <NativeCheckbox
            checked={continueOnError}
            onChange={(e) => setContinueOnError(e.target.checked)}
            data-testid="engine-continue"
          />
          {/* i18n-new: option of the query page: run the rest of a script after a statement failed */}
          {t('Continue after an error')}
        </label>
        {running && (
          <span className="text-fg-muted" role="status" data-testid="engine-running">
            {/* i18n-new: shown while the query page waits for the server */}
            {t('Running…')}
          </span>
        )}
        {running && cancelEndsSession && (
          <span className="basis-full text-fg-muted text-xs" data-testid="engine-cancel-warning">
            {session
              ? // i18n-new: under the Stop button of the query page while a statement runs, on an engine that ends the session to stop a statement
                t(
                  'Stop ends this statement. If it cannot be interrupted, the session of this page is ended with it: an open transaction is rolled back, and temporary tables, attached databases and session settings are gone.',
                )
              : // i18n-new: under the Stop button of the query page while a statement runs, on an engine that ends the connection to stop a statement, when the page keeps no session
                t('Stop ends this statement, and what it changed so far is rolled back.')}
          </span>
        )}
        {transaction !== null && (
          <span
            className="ms-auto flex items-center gap-2"
            data-testid="engine-transaction"
            data-state={transaction}
          >
            <span
              className={`rounded-full border px-2 py-0.5 text-xs ${
                transaction === 'open'
                  ? 'border-warning/40 bg-warning-bg'
                  : transaction === 'failed'
                    ? 'border-error/40 bg-error-bg text-error'
                    : 'border-border text-fg-muted'
              }`}
            >
              {transaction === 'open'
                ? // i18n-new: state of the query page's session: a transaction is open
                  t('Transaction open')
                : transaction === 'failed'
                  ? // i18n-new: state of the query page's session: the open transaction failed and can only be rolled back
                    t('Transaction failed')
                  : // i18n-new: state of the query page's session: no transaction is open
                    t('No transaction')}
            </span>
            {left !== null && (
              <span className="text-xs text-error" role="status" data-testid="engine-idle-warning">
                {/* i18n-new: beside the open transaction of the query page: the time (m:ss) until the server ends the idle session */}
                {t('Rolled back in %s unless the page is used', clock(left))}
              </span>
            )}
            {transaction !== 'idle' && language.id.startsWith('sql:') && (
              <>
                {transaction === 'open' && (
                  <Button
                    size="sm"
                    disabled={running}
                    onClick={() => void run('COMMIT', { keep: true })}
                    data-testid="engine-commit"
                  >
                    {/* i18n-new: commits the open transaction of the query page */}
                    {t('Commit')}
                  </Button>
                )}
                <Button
                  size="sm"
                  disabled={running}
                  onClick={() => void run('ROLLBACK', { keep: true })}
                  data-testid="engine-rollback"
                >
                  {/* i18n-new: rolls back the open transaction of the query page */}
                  {t('Rollback')}
                </Button>
              </>
            )}
          </span>
        )}
      </div>
      <HistoryList
        entries={history}
        onPick={(text) => {
          editor.current?.setValue(text)
          editor.current?.focus()
        }}
        onClear={() => {
          saveHistory(storeKey, [])
          setHistory([])
        }}
      />
      <ServerHistory
        server={ns.server}
        onPick={(text) => {
          editor.current?.setValue(text)
          editor.current?.focus()
        }}
      />
      <ConsoleBookmarks
        ns={ns}
        text={() => editor.current?.getValue() ?? ''}
        onShow={(text) => editor.current?.setValue(text)}
        onRun={(text) => void run(text)}
      />
      {lost !== null && (
        <MessageBox type={lost.cancelled === true ? 'notice' : 'error'}>
          <span
            data-testid="engine-session-lost"
            data-transaction={lost.transaction ? 'lost' : undefined}
            data-reason={lost.cancelled === true ? 'cancel' : lost.idle === true ? 'idle' : 'connection'}
          >
            {lost.cancelled === true
              ? lost.transaction
                ? // i18n-new: after Stop on the query page ended the page's session to stop the statement; a transaction was open
                  t(
                    'The statement was stopped, and the session of this page was reset to stop it. The open transaction was rolled back; temporary tables, attached databases and session settings are gone. The next run starts a new session.',
                  )
                : // i18n-new: after Stop on the query page ended the page's session to stop the statement; no transaction was open
                  t(
                    'The statement was stopped, and the session of this page was reset to stop it. Temporary tables, attached databases and session settings are gone. The next run starts a new session.',
                  )
              : lost.idle === true
                ? // i18n-new: the server ended the query page's session because nothing was run for too long
                  t(
                    'This page ran nothing for too long, so the server ended its session. The open transaction was rolled back; temporary tables and session settings are gone. The statement was not run. The next run starts a new session.',
                  )
                : lost.transaction
                  ? // i18n-new: the query page's connection broke while a transaction was open
                    t(
                      'The connection of this page was lost. The open transaction was rolled back; temporary tables and session settings are gone. The next run starts a new session.',
                    )
                  : // i18n-new: the query page's connection broke; no transaction was open
                    t(
                      'The connection of this page was lost. Temporary tables and session settings are gone. The next run starts a new session.',
                    )}
          </span>
        </MessageBox>
      )}
      {failure !== null && (
        <EngineErrorBox
          error={failure}
          retrying={running}
          onRetry={failedRun.current !== null ? () => failedRun.current?.() : undefined}
        />
      )}
      {result !== null && (
        <div className="space-y-4" data-testid="engine-results">
          {result.statements.map((s) => (
            <ResultPanel
              key={`${s.index}:${s.run ?? 0}`}
              s={s}
              replacing={running}
              runs={result.statements.filter((x) => x.index === s.index).length}
              onGoToLine={(line) => editor.current?.goToLine?.(line)}
              onRetry={() => retry(s)}
              editorLanguage={language.editor}
              session={{
                ns,
                language: language.id,
                target: session ? { tab: tab.current } : { runId: tab.current },
                returning: caps.has('edit.returning'),
              }}
              onChanged={() => void qc.invalidateQueries({ queryKey: qk.engineAll(ns.server) })}
              onStale={() => {
                if (allRead) void run(lastScript.current)
                // i18n-new: after rows of a query result were saved and the query is not run again by itself
                else showMessage(t('Saved. Run the query again to see the stored rows.'), null, 'success')
              }}
            />
          ))}
          {result.skipped > 0 && (
            <MessageBox type="notice">
              <span data-testid="engine-skipped">
                {fill(
                  // i18n-new: how many statements of a script were not run because one before them failed
                  ngettext(
                    '%1$d statement was not run because of the error.',
                    '%1$d statements were not run because of the error.',
                    result.skipped,
                  ),
                  result.skipped,
                )}
              </span>
            </MessageBox>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * What was run on this server and database from this browser, newest first: a click puts a script
 * back in the editor (it is not run). Closed until asked for.
 */
function HistoryList({
  entries,
  onPick,
  onClear,
}: {
  entries: readonly HistoryEntry[]
  onPick: (text: string) => void
  onClear: () => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <details
      className="rounded-(--radius) border border-border text-[13px]"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
      data-testid="engine-history"
    >
      <summary className="cursor-pointer select-none px-3 py-1.5 text-fg-muted">
        {/* i18n-new: heading of the list of queries run before on the query page, with their number */}
        {t('History')} ({entries.length})
      </summary>
      {open && (
        <div className="border-border border-t">
          {entries.length === 0 ? (
            <p className="px-3 py-2 text-fg-muted" data-testid="engine-history-empty">
              {/* i18n-new: the query page's history holds nothing yet */}
              {t('Nothing has been run here from this browser yet.')}
            </p>
          ) : (
            <>
              <ul className="max-h-64 divide-y divide-border overflow-y-auto">
                {entries.map((e) => (
                  <li key={`${e.at}:${e.text.length}`}>
                    <button
                      type="button"
                      className="flex w-full items-baseline gap-3 px-3 py-1.5 text-start hover:bg-hover focus-visible:bg-hover"
                      onClick={() => onPick(e.text)}
                      title={e.text.length > 400 ? `${e.text.slice(0, 400)}…` : e.text}
                      data-testid="engine-history-entry"
                      data-failed={e.failed ? 'true' : undefined}
                    >
                      <span className="shrink-0 whitespace-nowrap text-fg-muted text-xs tabular-nums">
                        {new Date(e.at).toLocaleString()}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-mono text-xs">
                        {e.text.replace(/\s+/g, ' ')}
                      </span>
                      {e.failed && (
                        <span className="shrink-0 text-error text-xs">
                          {/* i18n-new: marks a query of the history that ended with an error */}
                          {t('failed')}
                        </span>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
              <div className="flex items-center gap-3 border-border border-t px-3 py-1.5">
                <Button size="sm" onClick={onClear} data-testid="engine-history-clear">
                  {/* i18n-new: empties the query page's history */}
                  {t('Clear history')}
                </Button>
                <span className="text-fg-muted text-xs">
                  {/* i18n-new: under the query page's history: where it is kept */}
                  {t('Kept in this browser only.')}
                </span>
              </div>
            </>
          )}
        </div>
      )}
    </details>
  )
}
