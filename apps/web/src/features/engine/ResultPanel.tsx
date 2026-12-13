import type { EngineStatementResult } from '@bettermyadmin/contracts'
import type { Cell, ColumnMeta, ObjectRef } from '@bettermyadmin/engine-api'
import { Button, MessageBox, NativeSelect, Panel, PanelBody, showMessage } from '@bettermyadmin/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState } from 'react'
import { adminApi, adminKey } from '../../lib/engine/admin.ts'
import { engineApi } from '../../lib/engine/api.ts'
import { ngettext, pgettext, t } from '../../lib/i18n'
import { qk } from '../../lib/queryKeys.ts'
import { type AppliedChanges, type GridRecord, RecordGrid } from './RecordGrid.tsx'
import { EarlierResult, ResultHeading, ResultMessages } from './ResultMessages.tsx'
import { EngineCode, EngineErrorBox, fill } from './common.tsx'
import { Pills } from './objects/forms.tsx'
import { type SortKey, nextSort } from './records.ts'
import { copyText, resultCsv, resultJson, resultTsv, saveTextFile } from './resultExport.ts'
import {
  RESULT_ALL_LIMIT,
  RESULT_PAGE_DEFAULT,
  RESULT_PAGE_SIZES,
  type ResultView,
  canPage,
  cutFields,
  mergeApplied,
  resultFileName,
  sortableColumns,
  viewOf,
} from './results.ts'
import { SpatialMapButton } from './spatial/SpatialMap.tsx'
import { useResultReferences } from './useReferences.ts'

/** How a statement of the page is sent again: the language and the page's session. */
export interface ResultSession {
  ns: ObjectRef
  language: string
  /** `{ tab }` with a kept session, `{ runId }` without. */
  target: { tab: string } | { runId: string }
  /** The connection answers stored records (capability `edit.returning`). */
  returning: boolean
}

/**
 * One statement of a run (docs/architecture/18-multi-engine.md#the-postgresql-pages-second-slice):
 * what it was, then its error, or its message, notices and rows. A result the server can page is
 * browsed here page by page and re-ordered by its columns — each time the statement alone is sent
 * again with a limit, an offset and an order — and can be saved as CSV or JSON, the page shown or
 * all of it. Edits of an editable result are put in place from what the server stored.
 *
 * A unit of an engine that says several things in an order that matters (`s.messages`: a T-SQL
 * batch) is shown as that engine's own tools show it: its results, each in a grid of its own, and
 * its messages — counts, what the script printed, every failure with its line — as two views of
 * the panel. Results come first when there are any and nothing failed; Messages otherwise.
 */
export function ResultPanel({
  s,
  editorLanguage,
  session,
  onChanged,
  onStale,
  replacing = false,
  runs = 1,
  onGoToLine,
  onRetry,
}: {
  s: EngineStatementResult
  editorLanguage: string
  session: ResultSession
  /** Rows were stored: other pages of the server may show them. */
  onChanged: () => void
  /** Rows were stored and this panel could not show them as stored by itself. */
  onStale: () => void
  /** The page is running a script whose results replace this one: nothing is sent for it meanwhile. */
  replacing?: boolean
  /** How many times the script ran this unit (`GO 5`); `s.run` says which of them this is. */
  runs?: number
  /** Selects a line of the script in the editor (a failure of a batch names one). */
  onGoToLine?: (line: number) => void
  /** Runs the statement again: offered when it failed because the database was locked (kind `busy`). */
  onRetry?: () => void
}) {
  const qc = useQueryClient()
  const [view, setView] = useState<ResultView>(() => viewOf(s))
  const [offset, setOffset] = useState(0)
  const [limit, setLimit] = useState(RESULT_PAGE_DEFAULT)
  const [sort, setSort] = useState<readonly SortKey[]>([])
  const [working, setBusy] = useState(false)
  const busy = working || replacing
  // the statement shown now: an answer for one a later run replaced is not put in its place
  const current = useRef(s)
  current.current = s
  const [failure, setFailure] = useState<unknown>(null)
  const [total, setTotal] = useState<number | null>(null)
  // an engine that orders what a unit said: its results and its messages are two views of the panel
  const ordered = s.messages !== undefined
  const earlier = s.earlier ?? []
  const resultCount = earlier.length + (s.columns !== null ? 1 : 0)
  const startPane = (): 'results' | 'messages' =>
    resultCount > 0 && s.error === null ? 'results' : 'messages'
  const [pane, setPane] = useState<'results' | 'messages'>(startPane)
  const panel = useRef<HTMLDivElement>(null)
  const showResult = (set: number) => {
    setPane('results')
    // once the grids are there
    window.setTimeout(() => {
      panel.current?.querySelector(`[data-set="${set}"]`)?.scrollIntoView({ block: 'nearest' })
    }, 0)
  }
  // a new run of the script starts from its first page
  // biome-ignore lint/correctness/useExhaustiveDependencies: the statement is the trigger
  useEffect(() => {
    setPane(startPane())
    setView(viewOf(s))
    setOffset(0)
    setLimit(RESULT_PAGE_DEFAULT)
    setSort([])
    setFailure(null)
    setTotal(null)
  }, [s])

  const columns = s.columns
  // a value that comes from a referencing field of a table links to the record it names
  const references = useResultReferences(columns as readonly ColumnMeta[] | null)
  // a result is exported by the server through its database's route
  const dbAt = session.ns.path.findIndex((p) => p.kind === 'database')
  const database: ObjectRef | null =
    dbAt === -1 ? null : { server: session.ns.server, path: session.ns.path.slice(0, dbAt + 1) }
  const transfer = useQuery({
    queryKey: adminKey(session.ns.server, 'transfer-options', database?.path ?? []),
    queryFn: () => adminApi.transferOptions(database as ObjectRef),
    // the server runs the statement again to write the file: only one that is a single query
    enabled: database !== null && columns !== null && s.effect === 'read' && s.error === null && s.single,
    staleTime: 300_000,
    retry: false,
  })
  // GeoJSON is written by the server, the coordinates transformed there: offered for a result with
  // a spatial column
  const spatialResult = columns?.some((c) => c.rep === 'geometry') === true
  const serverFormats =
    s.effect === 'read' && s.error === null && s.single
      ? (transfer.data?.resultFormats ?? []).filter((f) => f !== 'geojson' || spatialResult)
      : []
  /** The label the server gives a format ('OpenDocument Spreadsheet'), else its id. */
  const formatLabel = (id: string): string => {
    const known = ((transfer.data?.bulk ?? []) as { id: string; label: string }[]).find((f) => f.id === id)
    return known?.label ?? (id === 'geojson' ? 'GeoJSON' : id.toUpperCase())
  }
  const pageable = canPage(s)
  const sortable = useMemo(() => (columns === null ? new Set<string>() : sortableColumns(columns)), [columns])
  const records: GridRecord[] = useMemo(
    () =>
      view.rows.map((values, i) => ({
        id: view.ids[i] ?? null,
        values,
        truncated: columns === null ? undefined : cutFields(view, i, columns),
      })),
    [view, columns],
  )

  /** Sends the statement alone again; null when it failed (the failure is shown). */
  const fetchPage = async (o: number, l: number, order: readonly SortKey[]) => {
    const r = await engineApi.execute(session.ns, {
      query: { language: session.language, text: s.text },
      limit: l,
      offset: o,
      ...(order.length > 0 ? { orderBy: order.map((k) => ({ column: k.field, dir: k.dir })) } : {}),
      onError: 'stop',
      ...session.target,
    })
    const again = r.statements[0]
    if (again === undefined) throw new Error(t('No data'))
    if (again.error !== null) throw again.error
    return again
  }
  const show = async (o: number, l: number, order: readonly SortKey[]) => {
    if (busy) return
    setBusy(true)
    setFailure(null)
    try {
      const again = await fetchPage(o, l, order)
      if (current.current !== s) return
      setView(viewOf(again))
      setOffset(o)
      setLimit(l)
      setSort(order)
    } catch (e) {
      if (current.current === s) setFailure(e)
    } finally {
      setBusy(false)
    }
  }

  // The server counts: the statement is sent again with `count`, and the engine writes the
  // counting query around it (`EngineStatementResult.total`).
  const count = async () => {
    setBusy(true)
    setFailure(null)
    try {
      const r = await engineApi.execute(session.ns, {
        query: { language: session.language, text: s.text },
        limit: 1,
        count: true,
        onError: 'stop',
        ...session.target,
      })
      const st = r.statements[0]
      if (current.current !== s) return
      if (st === undefined || st.error !== null) throw st?.error ?? new Error(t('No data'))
      if (st.totalError != null) throw st.totalError
      if (typeof st.total === 'number') setTotal(st.total)
      // i18n-new: the server has no way to count the rows of this query result
      else showMessage(t('The rows of this result cannot be counted.'), null, 'warning')
    } catch (e) {
      if (current.current === s) setFailure(e)
    } finally {
      setBusy(false)
    }
  }

  // The whole result as a file the server writes: the statement is run again there, read-only,
  // and the browser saves the download without the page holding the rows.
  const exportResult = async (format: string) => {
    if (database === null) return
    setBusy(true)
    setFailure(null)
    try {
      const ticket = await adminApi.exportBulk(database, {
        source: { query: { language: session.language, text: s.text } },
        format,
        compression: 'none',
      })
      window.location.assign(adminApi.downloadUrl(session.ns.server, ticket.id))
    } catch (e) {
      setFailure(e)
    } finally {
      setBusy(false)
    }
  }

  const save = async (format: 'csv' | 'json', all: boolean) => {
    if (columns === null) return
    let rows: readonly (readonly Cell[])[] = view.rows
    let cut = false
    if (all) {
      setBusy(true)
      setFailure(null)
      try {
        const whole = await fetchPage(0, RESULT_ALL_LIMIT, sort)
        rows = whole.rows as Cell[][]
        cut = whole.hasMore
      } catch (e) {
        setFailure(e)
        return
      } finally {
        setBusy(false)
      }
    }
    const text = format === 'csv' ? resultCsv(columns, rows) : resultJson(columns, rows)
    saveTextFile(
      resultFileName(columns[0]?.source?.container.path.at(-1)?.name ?? 'result', format),
      format === 'csv' ? 'text/csv' : 'application/json',
      text,
    )
    if (cut)
      showMessage(
        fill(
          // i18n-new: after saving "all rows" of a query result that has more rows than one request answers
          ngettext(
            'The file holds the first %1$d row; the result has more.',
            'The file holds the first %1$d rows; the result has more.',
            rows.length,
          ),
          rows.length,
        ),
        null,
        'warning',
      )
  }

  const copyPage = async () => {
    if (columns === null) return
    const ok = await copyText(resultTsv(columns, view.rows))
    if (ok)
      showMessage(
        fill(
          // i18n-new: after the rows of a query result were put on the clipboard
          ngettext(
            '%1$d row copied to the clipboard.',
            '%1$d rows copied to the clipboard.',
            view.rows.length,
          ),
          view.rows.length,
        ),
        null,
        'success',
      )
    // i18n-new: the browser refused to put text on the clipboard
    else showMessage(t('The browser did not allow copying to the clipboard.'), null, 'error')
  }

  const applied = async (a: AppliedChanges) => {
    onChanged()
    const container = s.editable?.container
    if (columns === null || container === undefined) return
    const stored = a.response.results.filter((r) => r.error === undefined)
    if (stored.length === 0) return
    // every stored update came back as a record: the rows are put in place, the page and its order stay
    const answered = a.response.results.every(
      (r, i) => r.error !== undefined || a.origins[i]?.kind !== 'update' || r.record !== undefined,
    )
    if (session.returning && answered) {
      // the container's field order reads a record the server answers as a list of values
      let fields: string[] = []
      try {
        const d = await qc.fetchQuery({
          queryKey: qk.engineContainerFields(container),
          queryFn: () => engineApi.describe(container),
          staleTime: 30_000,
        })
        fields = d.fields.map((f) => f.path.join('.'))
      } catch {
        // without it only records answered by field name are put in place
      }
      setView((v) => mergeApplied(v, columns, fields, a.response, a.origins))
      return
    }
    // otherwise the statement alone is asked again when that is safe, else the page decides
    if (pageable) await show(offset, limit, sort)
    else onStale()
  }

  const ms = s.ms >= 1000 ? `${(s.ms / 1000).toFixed(2)} s` : `${s.ms.toFixed(1)} ms`
  const first = offset + 1
  const last = offset + view.rows.length
  return (
    <Panel
      data-testid="engine-statement"
      data-index={s.index}
      data-error={s.error !== null ? 'true' : undefined}
      title={
        <span className="flex items-start gap-3 font-normal">
          <span className="whitespace-nowrap text-fg-muted text-xs tabular-nums">
            #{s.index + 1}
            {s.run !== undefined && (
              <span data-testid="engine-statement-run">
                {' · '}
                {/* i18n-new: beside the number of a batch the script repeats (GO 5): which run this is, of how many */}
                {t('run %1$d of %2$d', s.run, Math.max(runs, s.run))}
              </span>
            )}
          </span>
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
        {ordered && s.error?.kind === 'busy' && (
          <EngineErrorBox error={s.error} onRetry={onRetry} retrying={replacing} />
        )}
        {ordered && (
          <div ref={panel} className="space-y-2">
            {resultCount > 0 && (
              <Pills
                testId="engine-result-panes"
                value={pane}
                onChange={setPane}
                items={[
                  {
                    key: 'results',
                    // i18n-new: the view of a batch's panel that shows its result grids; %d is how many
                    label: t('Results (%d)', resultCount + (s.resultsDropped ?? 0)),
                  },
                  {
                    key: 'messages',
                    // i18n-new: the view of a batch's panel that lists what the server said; %d is how many entries
                    label: t('Messages (%d)', s.messages?.length ?? 0),
                  },
                ]}
              />
            )}
            {(pane === 'messages' || resultCount === 0) && (
              <ResultMessages
                messages={s.messages ?? []}
                onGoToLine={onGoToLine}
                onShowResult={resultCount > 0 ? showResult : undefined}
              />
            )}
            {pane === 'results' &&
              earlier.map((set, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: results are positional
                <EarlierResult key={i} set={set} number={i + 1} of={resultCount} />
              ))}
            {pane === 'results' && (s.resultsDropped ?? 0) > 0 && (
              <MessageBox type="notice">
                <span data-testid="engine-results-dropped">
                  {fill(
                    // i18n-new: a batch returned more results than the page carries; %1$d is how many are not shown
                    ngettext(
                      '%1$d more result of this batch is not shown.',
                      '%1$d more results of this batch are not shown.',
                      s.resultsDropped ?? 0,
                    ),
                    s.resultsDropped ?? 0,
                  )}
                </span>
              </MessageBox>
            )}
          </div>
        )}
        {!ordered && s.error !== null && (
          <EngineErrorBox error={s.error} onRetry={onRetry} retrying={replacing} />
        )}
        {!ordered &&
          s.notices.map((n, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: notices are positional
            <MessageBox key={i} type={n.level === 'warning' ? 'error' : 'notice'}>
              <span data-testid="engine-notice">
                {n.message}
                {n.code !== undefined && (
                  <span className="ml-2 font-mono text-xs opacity-80">[{n.code}]</span>
                )}
              </span>
            </MessageBox>
          ))}
        {!ordered && s.error === null && columns === null && (
          <MessageBox type="success">
            <span data-testid="engine-message">
              {s.message ?? s.type}
              {s.affected !== null && s.message === null
                ? ` — ${fill(ngettext('%1$d row affected.', '%1$d rows affected.', s.affected), s.affected)}`
                : ''}
            </span>
          </MessageBox>
        )}
        {columns !== null && (!ordered || pane === 'results') && (
          <section className="space-y-2" data-set={ordered ? earlier.length : undefined}>
            {ordered && resultCount > 1 && <ResultHeading number={resultCount} of={resultCount} />}
            {failure !== null && <EngineErrorBox error={failure} />}
            <div
              className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]"
              data-testid="engine-result-bar"
              aria-busy={busy}
            >
              <span data-testid="engine-result-count">
                {view.rows.length === 0
                  ? // i18n-new: a query result (or a page of it) without rows
                    t('No rows.')
                  : offset === 0 && !view.hasMore
                    ? // i18n-new: how many rows a query result has
                      fill(ngettext('%1$d row', '%1$d rows', view.rows.length), view.rows.length)
                    : // i18n-new: which rows of a query result the page shows (first and last, counted from 1)
                      t('Rows %1$d – %2$d', first, last)}
                {total !== null && (
                  <span data-testid="engine-result-total">
                    {' '}
                    {fill(
                      // i18n-new: the counted number of rows of a query result, after "Rows 1 – 250"
                      ngettext('of %1$d', 'of %1$d', total),
                      total,
                    )}
                  </span>
                )}
                {view.hasMore && !pageable && (
                  <>
                    {' — '}
                    {/* i18n-new: under a query result that was cut at the page's row limit */}
                    {t('more rows exist; narrow the query or add a LIMIT to see others')}
                  </>
                )}
              </span>
              {pageable && (offset > 0 || view.hasMore) && (
                <nav className="flex items-center gap-1" aria-label={t('Page number:')}>
                  <Button
                    size="sm"
                    disabled={busy || offset === 0}
                    onClick={() => void show(0, limit, sort)}
                    aria-label={pgettext('First page', 'Begin')}
                  >
                    «
                  </Button>
                  <Button
                    size="sm"
                    disabled={busy || offset === 0}
                    onClick={() => void show(Math.max(0, offset - limit), limit, sort)}
                    data-testid="engine-result-prev"
                  >
                    ‹ {pgettext('Previous page', 'Previous')}
                  </Button>
                  <Button
                    size="sm"
                    disabled={busy || !view.hasMore}
                    onClick={() => void show(offset + limit, limit, sort)}
                    data-testid="engine-result-next"
                  >
                    {pgettext('Next page', 'Next')} ›
                  </Button>
                </nav>
              )}
              {pageable && (
                // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
                <label className="flex items-center gap-1">
                  {t('Number of rows:')}
                  <NativeSelect
                    value={String(limit)}
                    disabled={busy}
                    onChange={(e) => void show(0, Number(e.target.value), sort)}
                    data-testid="engine-result-limit"
                  >
                    {RESULT_PAGE_SIZES.map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </NativeSelect>
                </label>
              )}
              {pageable && total === null && view.hasMore && (
                <Button
                  size="sm"
                  variant="link"
                  disabled={busy}
                  onClick={() => void count()}
                  data-testid="engine-result-count-all"
                >
                  {/* i18n-new: counts the rows of a query result that is shown page by page */}
                  {t('Count rows')}
                </Button>
              )}
              <span className="ms-auto flex flex-wrap items-center gap-1.5">
                <SpatialMapButton
                  ns={session.ns}
                  columns={columns as readonly ColumnMeta[]}
                  records={records}
                />
                <Button size="sm" onClick={() => void copyPage()} data-testid="engine-result-copy">
                  {/* i18n-new: copies the shown rows of a query result to the clipboard, tab-separated */}
                  {t('Copy rows')}
                </Button>
                <NativeSelect
                  value=""
                  disabled={busy}
                  // i18n-new: label of the menu that saves a query result as a file
                  aria-label={t('Save result as')}
                  className="max-w-[16rem]"
                  data-testid="engine-result-export"
                  onChange={(e) => {
                    const [format, scope] = e.target.value.split(':')
                    if (scope === 'server' && format !== undefined) void exportResult(format)
                    else if (format === 'csv' || format === 'json') void save(format, scope === 'all')
                  }}
                >
                  {/* i18n-new: the closed state of the menu that saves a query result as a file */}
                  <option value="">{t('Save as…')}</option>
                  {/* i18n-new: saves the rows the page shows as a CSV file */}
                  <option value="csv:page">{t('CSV — this page')}</option>
                  {/* i18n-new: saves the rows the page shows as a JSON file */}
                  <option value="json:page">{t('JSON — this page')}</option>
                  {serverFormats.map((f) => (
                    <option key={f} value={`${f}:server`}>
                      {/* i18n-new: the server runs the query again and sends every row as a file; %s is the format (CSV, JSON) */}
                      {t('%s — export this result (the server runs the query again)', formatLabel(f))}
                    </option>
                  ))}
                  {pageable && serverFormats.length === 0 && (
                    <>
                      {/* i18n-new: runs the query again without the page limit and saves every row as CSV */}
                      <option value="csv:all">{t('CSV — all rows (runs the query again)')}</option>
                      {/* i18n-new: runs the query again without the page limit and saves every row as JSON */}
                      <option value="json:all">{t('JSON — all rows (runs the query again)')}</option>
                    </>
                  )}
                </NativeSelect>
              </span>
            </div>
            <div className={busy ? 'opacity-60' : ''}>
              <RecordGrid
                columns={columns as readonly ColumnMeta[]}
                records={records}
                container={s.editable?.container ?? null}
                can={{ update: s.editable !== null, delete: s.editable !== null, insert: false }}
                returning={session.returning}
                cutLocked
                {...(references !== undefined ? { references } : {})}
                onApplied={applied}
                sort={sort}
                {...(pageable
                  ? {
                      onSort: (field: string, add: boolean) => {
                        if (!sortable.has(field)) {
                          // i18n-new: a query result has two columns of this name, so it cannot be ordered by it
                          showMessage(t('The result has more than one column of this name.'), null, 'warning')
                          return
                        }
                        void show(0, limit, nextSort(sort, field, add))
                      },
                    }
                  : {})}
                testId="engine-result-grid"
              />
            </div>
          </section>
        )}
      </PanelBody>
    </Panel>
  )
}
