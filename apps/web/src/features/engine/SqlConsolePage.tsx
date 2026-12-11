import type { EngineExecuteResponse, EngineStatementResult } from '@bettermyadmin/contracts'
import type { Cell, ContainerDescription, ObjectRef } from '@bettermyadmin/engine-api'
import { Button, MessageBox, NativeCheckbox, Panel, PanelBody, showMessage } from '@bettermyadmin/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState } from 'react'
import { engineApi } from '../../lib/engine/api.ts'
import { capsOf } from '../../lib/engine/caps.ts'
import { queryLanguagesOf } from '../../lib/engine/language.ts'
import { ngettext, t } from '../../lib/i18n'
import { qk } from '../../lib/queryKeys.ts'
import { useServerScope } from '../shell/scope.ts'
import { SqlEditor } from '../sql/editor/SqlEditor.tsx'
import type { SqlEditorHandle } from '../sql/editor/types.ts'
import { type GridRecord, RecordGrid } from './RecordGrid.tsx'
import { ExplainLink } from './admin/ExplainLink.tsx'
import { sqlDraft } from './admin/sql-draft.ts'
import { EngineCode, EngineErrorBox, fill } from './common.tsx'
import { errorMarks } from './records.ts'

const newTabId = () => `t${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`

/** A starting query for a record container, where the language is one this page can write it in. */
function starterQuery(language: string, container: ContainerDescription | undefined): string {
  if (container === undefined || language !== 'sql:postgresql') return ''
  const quote = (n: string) => `"${n.replaceAll('"', '""')}"`
  const names = container.ref.path.filter((s) => s.kind !== 'database').map((s) => quote(s.name))
  return `SELECT * FROM ${names.join('.')}`
}

/**
 * The query page (docs/architecture/18-multi-engine.md#queries-and-results): an editor in the
 * server's query language and, per statement of the script that was run, its rows, its message
 * and notices, or its error with the place marked in the editor. With a session kept for the page
 * (capability `query.session`) SET, temporary tables and an open transaction stay between runs: the
 * page shows the transaction's state and offers to commit it or roll it back. The session ends
 * with the page.
 */
export function SqlConsolePage({ ns, container }: { ns: ObjectRef; container?: ContainerDescription }) {
  const scope = useServerScope(ns.server)
  const qc = useQueryClient()
  const caps = capsOf(scope.data)
  const language = queryLanguagesOf(scope.data)[0]
  const session = caps.has('query.session')
  const canCancel = caps.has('query.cancel')
  const editor = useRef<SqlEditorHandle>(null)
  const tab = useRef(newTabId())
  const used = useRef(false)
  const [running, setRunning] = useState(false)
  const [continueOnError, setContinueOnError] = useState(false)
  const [result, setResult] = useState<EngineExecuteResponse | null>(null)
  const [failure, setFailure] = useState<unknown>(null)
  const [transaction, setTransaction] = useState<EngineExecuteResponse['transaction']>(null)
  const lastScript = useRef('')
  const initial = useMemo(
    () => sqlDraft.take() ?? starterQuery(language?.id ?? '', container),
    [language?.id, container],
  )

  const completion = useQuery({
    queryKey: qk.engineCompletion(ns),
    queryFn: () => engineApi.completion(ns),
    enabled: ns.path.length > 0,
    staleTime: 60_000,
    retry: false,
  })
  const autocomplete = useMemo(() => {
    if (completion.data === undefined) return null
    const tables: Record<string, { field: string; columnHint: string }[]> = {}
    for (const c of completion.data.containers) {
      const name = c.ref.path.at(-1)?.name
      if (name !== undefined) tables[name] = c.fields.map((field) => ({ field, columnHint: '' }))
    }
    return { tables, defaultTable: container?.ref.path.at(-1)?.name ?? '' }
  }, [completion.data, container])

  // the page's session ends with the page: an open transaction is rolled back by the server
  useEffect(() => {
    const id = tab.current
    const server = ns.server
    return () => {
      if (used.current) void engineApi.closeTab(server, id).catch(() => undefined)
    }
  }, [ns.server])

  const run = async (text: string, opts: { keep?: boolean } = {}) => {
    if (language === undefined || text.trim() === '' || running) return
    setRunning(true)
    setFailure(null)
    if (opts.keep !== true) {
      lastScript.current = text
      editor.current?.markErrors?.([])
    }
    used.current = session
    try {
      const r = await engineApi.execute(ns, {
        query: { language: language.id, text },
        limit: 250,
        onError: continueOnError ? 'continue' : 'stop',
        ...(session ? { tab: tab.current } : { runId: tab.current }),
      })
      setTransaction(r.transaction)
      if (opts.keep === true) {
        // a commit or rollback from the page's buttons: the results of the script stay
        const s = r.statements[0]
        if (s?.error != null) setFailure(s.error)
        else showMessage(s?.message ?? text, null, 'success')
      } else {
        setResult(r)
        editor.current?.markErrors?.(errorMarks(text, r.statements))
      }
      if (r.statements.some((s) => s.reloads && s.error === null))
        void qc.invalidateQueries({ queryKey: qk.engineNav(ns.server) })
      if (r.statements.some((s) => s.effect !== 'read' && s.effect !== 'session'))
        void qc.invalidateQueries({ queryKey: qk.engineAll(ns.server) })
    } catch (e) {
      setFailure(e)
    } finally {
      setRunning(false)
    }
  }
  const submit = () => void run(editor.current?.getValue() ?? '')
  const cancel = async () => {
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
      {failure !== null && <EngineErrorBox error={failure} />}
      {result !== null && (
        <div className="space-y-4" data-testid="engine-results">
          {result.statements.map((s) => (
            <StatementResult
              key={s.index}
              s={s}
              editorLanguage={language.editor}
              onApplied={() => {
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

/** One statement of a run: what it was, then its error, or its message, notices and rows. */
function StatementResult({
  s,
  editorLanguage,
  onApplied,
}: {
  s: EngineStatementResult
  editorLanguage: string
  onApplied: () => void
}) {
  const records: GridRecord[] = useMemo(
    () => s.rows.map((values, i) => ({ id: s.editable?.ids[i] ?? null, values: values as Cell[] })),
    [s],
  )
  const ms = s.ms >= 1000 ? `${(s.ms / 1000).toFixed(2)} s` : `${s.ms.toFixed(1)} ms`
  return (
    <Panel
      data-testid="engine-statement"
      data-index={s.index}
      data-error={s.error !== null ? 'true' : undefined}
      title={
        <span className="flex items-start gap-3 font-normal">
          <span className="text-fg-muted text-xs tabular-nums">#{s.index + 1}</span>
          <EngineCode
            text={s.text.length > 600 ? `${s.text.slice(0, 600)}…` : s.text}
            editor={editorLanguage}
            className="min-w-0 flex-1"
            mark={s.error?.position ?? null}
          />
          <span className="whitespace-nowrap text-fg-muted text-xs">{ms}</span>
        </span>
      }
    >
      <PanelBody className="space-y-2">
        {s.error !== null && <EngineErrorBox error={s.error} />}
        {s.notices.map((n, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: notices are positional
          <MessageBox key={i} type={n.level === 'warning' ? 'error' : 'notice'}>
            <span data-testid="engine-notice">
              {n.message}
              {n.code !== undefined && <span className="ml-2 font-mono text-xs opacity-80">[{n.code}]</span>}
            </span>
          </MessageBox>
        ))}
        {s.error === null && s.columns === null && (
          <MessageBox type="success">
            <span data-testid="engine-message">
              {s.message ?? s.type}
              {s.affected !== null && s.message === null
                ? ` — ${fill(ngettext('%1$d row affected.', '%1$d rows affected.', s.affected), s.affected)}`
                : ''}
            </span>
          </MessageBox>
        )}
        {s.columns !== null && (
          <>
            <RecordGrid
              columns={s.columns}
              records={records}
              container={s.editable?.container ?? null}
              can={{ update: s.editable !== null, delete: s.editable !== null, insert: false }}
              onApplied={onApplied}
              testId="engine-result-grid"
            />
            <p className="text-fg-muted text-xs" data-testid="engine-result-count">
              {/* i18n-new: how many rows a query result shows */}
              {fill(ngettext('%1$d row', '%1$d rows', s.rows.length), s.rows.length)}
              {s.hasMore && (
                <>
                  {' — '}
                  {/* i18n-new: under a query result that was cut at the page's row limit */}
                  {t('more rows exist; narrow the query or add a LIMIT to see others')}
                </>
              )}
            </p>
          </>
        )}
      </PanelBody>
    </Panel>
  )
}
