import type { ContainerDescription, Count, ObjectRef, TypeInfo } from '@bettermyadmin/engine-api'
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Loading,
  MessageBox,
  NativeCheckbox,
  NativeSelect,
  Textarea,
  useConfirm,
} from '@bettermyadmin/ui'
import { keepPreviousData, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { useLocation, useRouter } from '@tanstack/react-router'
import { ArrowDown, ArrowUp, Plus, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useConfig } from '../../lib/config.ts'
import { engineApi } from '../../lib/engine/api.ts'
import { ngettext, pgettext, t } from '../../lib/i18n'
import { qk } from '../../lib/queryKeys.ts'
import { type GridRecord, RecordGrid } from './RecordGrid.tsx'
import {
  type ColumnView,
  columnViewKey,
  emptyColumnView,
  loadColumnView,
  moveColumn,
  orderedNames,
  saveColumnView,
  stepColumn,
  toggleColumn,
} from './columnView.ts'
import { EngineErrorBox, fill } from './common.tsx'
import { columnReferences } from './foreign.ts'
import { copySelection } from './recordForm.ts'
import {
  type BrowseState,
  type FilterRow,
  LIMITS,
  MAX_LIMIT,
  buildFilter,
  defaultLimitOf,
  formatBrowseState,
  nextSort,
  pageSizeOf,
  parseBrowseState,
} from './records.ts'
import { SpatialMapButton } from './spatial/SpatialMap.tsx'

const nsOf = (ref: ObjectRef): ObjectRef => ({ server: ref.server, path: ref.path.slice(0, -1) })

/**
 * The Browse page of a record container (docs/architecture/18-multi-engine.md#records): a page of
 * its records in the grid, ordered and filtered as the address says — the page, the order and the
 * filter live in the query string, so a reload or a link shows the same rows. The filter is built
 * from the operators the type catalogue declares for each column's type.
 */
export function BrowsePage({ description: d, base }: { description: ContainerDescription; base: string }) {
  const router = useRouter()
  const qc = useQueryClient()
  const search = useLocation({ select: (l) => l.searchStr })
  // the page size of an address that names none is the user's preference (Settings, Main panel)
  const defaultLimit = defaultLimitOf(useConfig().MaxRows)
  const state = useMemo(() => parseBrowseState(search, defaultLimit), [search, defaultLimit])
  const go = (next: BrowseState) =>
    router.history.push(`${base}/browse${formatBrowseState(next, defaultLimit)}`)
  const ns = nsOf(d.ref)
  const confirm = useConfirm()

  // which columns are shown and in what order: this browser's, per container
  const viewKey = columnViewKey(d.ref.server, d.ref.path)
  const [view, setView] = useState<ColumnView>(() => loadColumnView(viewKey))
  useEffect(() => setView(loadColumnView(viewKey)), [viewKey])
  const arrange = (next: ColumnView) => {
    setView(next)
    saveColumnView(viewKey, next)
  }
  const [columnsOpen, setColumnsOpen] = useState(false)
  const [customSize, setCustomSize] = useState('')

  // the operators of the types the filter uses (and of every column once the builder is open)
  const [builderOpen, setBuilderOpen] = useState(state.rows.length > 0)
  const typeOf = useMemo(() => new Map(d.fields.map((f) => [f.path.join('.'), f.nativeType])), [d.fields])
  const wanted = useMemo(() => {
    const names = builderOpen ? d.fields.map((f) => f.path.join('.')) : state.rows.map((r) => r.field)
    return [...new Set(names.flatMap((n) => typeOf.get(n) ?? []))]
  }, [builderOpen, d.fields, state.rows, typeOf])
  const types = useQueries({
    queries: wanted.map((nativeType) => ({
      queryKey: qk.engineTypeInfo(ns, nativeType),
      queryFn: () => engineApi.typeInfo(ns, nativeType),
      staleTime: 300_000,
    })),
  })
  const typesReady = types.every((q) => !q.isPending)
  const info = new Map<string, TypeInfo>()
  wanted.forEach((nativeType, i) => {
    const data = types[i]?.data
    if (data !== undefined) info.set(nativeType, data)
  })
  const operatorsOf = (field: string) => info.get(typeOf.get(field) ?? '')?.operators
  const filter = buildFilter(state.rows, state.match, operatorsOf)
  const request = {
    filter,
    sort: state.sort.map((k) => ({ field: [k.field], dir: k.dir })),
    page: { offset: state.pos, limit: state.limit },
    truncate: 200,
    count: 'auto' as const,
  }
  const q = useQuery({
    queryKey: qk.engineRecords(d.ref, request),
    queryFn: ({ signal }) => engineApi.browse(d.ref, request, signal),
    // a filter is only complete once the operators of its types are known
    enabled: state.rows.length === 0 || typesReady,
    placeholderData: keepPreviousData,
    staleTime: 0,
  })

  const [exact, setExact] = useState<Count | null>(null)
  const [counting, setCounting] = useState(false)
  const [countError, setCountError] = useState<unknown>(null)
  const filterKey = JSON.stringify(filter)
  // biome-ignore lint/correctness/useExhaustiveDependencies: another filter, another count
  useEffect(() => {
    setExact(null)
    setCountError(null)
  }, [filterKey, q.dataUpdatedAt])
  const countExactly = async () => {
    setCounting(true)
    setCountError(null)
    try {
      setExact(await engineApi.count(d.ref, { filter, mode: 'exact' }))
    } catch (e) {
      setCountError(e)
    } finally {
      setCounting(false)
    }
  }

  const features = d.features
  const records: GridRecord[] = useMemo(
    () =>
      (q.data?.records ?? []).map((r) => ({
        id: r.id,
        values: Array.isArray(r.values) ? r.values : [],
        truncated: r.truncated,
        version: r.version,
      })),
    [q.data],
  )
  const columnNames = useMemo(
    () => [...new Set((q.data?.columns ?? []).map((c) => c.name))],
    [q.data?.columns],
  )
  // a value of a referencing column links to the record it names
  const references = useMemo(
    () => columnReferences(q.data?.columns ?? [], () => d.relations),
    [q.data?.columns, d.relations],
  )
  const hiddenCount = view.hidden.filter((n) => columnNames.includes(n)).length
  /** Show all: every record at once, as far as one request brings them; asked first when they are many. */
  const showAll = async () => {
    const known = (exact ?? q.data?.count ?? null)?.value ?? null
    if (known === null || known > 500) {
      const ok = await confirm({
        question: t(
          'Do you really want to see all of the rows? For a big table this could crash the browser.',
        ),
        force: true,
      })
      if (!ok) return
    }
    go({ ...state, limit: MAX_LIMIT, pos: 0 })
  }
  const count = exact ?? q.data?.count ?? null
  // up to how many expected rows the server counts exactly by itself: said where a count is an estimate
  const estimateLimit = q.data?.count?.exactLimit
  const from = state.pos
  const to = state.pos + records.length
  const hasNext =
    count !== null && count.quality === 'exact' ? to < count.value : records.length === state.limit
  const lastPos =
    count !== null && count.quality === 'exact' && count.value > 0
      ? Math.floor((count.value - 1) / state.limit) * state.limit
      : null

  return (
    <div data-testid="engine-browse" className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px]">
        <span data-testid="engine-browse-range">
          {records.length > 0 ? t('Showing rows %1s - %2s', from, to - 1) : null}
        </span>
        {count !== null && (
          <span
            data-testid="engine-count"
            data-quality={count.quality}
            data-exact-limit={count.quality !== 'exact' ? estimateLimit : undefined}
            title={
              count.quality !== 'exact' && estimateLimit !== undefined
                ? // i18n-new: tooltip of an estimated row count; %d is the number of rows up to which the server counts exactly
                  t('Tables expected to hold more than %d rows are counted from the statistics.').replace(
                    '%d',
                    estimateLimit.toLocaleString(),
                  )
                : undefined
            }
          >
            {count.quality === 'exact'
              ? fill(
                  // i18n-new: the number of rows of a table, counted exactly
                  ngettext('%1$d row in total', '%1$d rows in total', count.value),
                  count.value,
                )
              : fill(
                  // i18n-new: the number of rows of a table as the server's statistics estimate it
                  ngettext('about %1$d row (estimated)', 'about %1$d rows (estimated)', count.value),
                  count.value,
                )}
          </span>
        )}
        {count !== null && count.quality !== 'exact' && (
          <Button
            size="sm"
            variant="link"
            disabled={counting}
            onClick={() => void countExactly()}
            data-testid="engine-count-exact"
          >
            {/* i18n-new: runs an exact count of the rows where only an estimate is shown */}
            {t('Count exactly')}
          </Button>
        )}
        <span className="ms-auto flex items-center gap-2">
          {q.data !== undefined && q.data.columns !== null && (
            <SpatialMapButton ns={ns} columns={q.data.columns} records={records} />
          )}
          <Button size="sm" onClick={() => setColumnsOpen(true)} data-testid="engine-columns-toggle">
            {t('Columns')}
            {hiddenCount > 0 ? ` (${columnNames.length - hiddenCount}/${columnNames.length})` : ''}
          </Button>
          <Button
            size="sm"
            variant={builderOpen ? 'primary' : 'secondary'}
            onClick={() => setBuilderOpen((o) => !o)}
            data-testid="engine-filter-toggle"
          >
            {t('Filter')}
            {state.rows.length > 0 ? ` (${state.rows.length})` : ''}
          </Button>
          <Button
            size="sm"
            onClick={() => void qc.invalidateQueries({ queryKey: qk.engineContainer(d.ref) })}
          >
            {t('Refresh')}
          </Button>
        </span>
      </div>
      {countError !== null && <EngineErrorBox error={countError} />}

      {builderOpen && (
        <FilterBuilder
          key={search}
          fields={d.fields.map((f) => f.path.join('.'))}
          operatorsOf={operatorsOf}
          enumOf={(field) => info.get(typeOf.get(field) ?? '')?.enumValues}
          state={state}
          onApply={(rows, match) => go({ ...state, rows, match, pos: 0 })}
        />
      )}

      {q.data?.unstableOrder === true && records.length > 0 && (
        <MessageBox type="notice">
          <span data-testid="engine-unstable-order">
            {/* i18n-new: notice above the rows of a table that has no key while no sort order is chosen */}
            {t(
              'This table has no key and no sort order is chosen: the server may return its rows in a different order each time, so a row can show on two pages or on none. Sort by a column for a steady order.',
            )}
          </span>
        </MessageBox>
      )}

      {q.isError ? (
        <EngineErrorBox error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />
      ) : q.data === undefined ? (
        <Loading />
      ) : q.data.columns === null ? null : (
        <div className={q.isPlaceholderData ? 'opacity-60' : ''}>
          <RecordGrid
            columns={q.data.columns}
            records={records}
            container={d.ref}
            can={{
              update: features.includes('update'),
              delete: features.includes('delete'),
              insert: features.includes('insert'),
            }}
            keyless={d.keys.length === 0 && d.kind === 'table'}
            sort={state.sort}
            onSort={(field, add) => go({ ...state, sort: nextSort(state.sort, field, add), pos: 0 })}
            onApplied={() => qc.invalidateQueries({ queryKey: qk.engineContainer(d.ref) })}
            onReload={() => qc.invalidateQueries({ queryKey: qk.engineContainer(d.ref) })}
            references={references}
            view={view}
            onMoveColumn={(name, before) => arrange(moveColumn(columnNames, view, name, before))}
            rowLinks={{
              edit: (id) => `${base}/edit?id=${encodeURIComponent(id)}`,
              copy: (id) => `${base}/insert?copy=${encodeURIComponent(id)}`,
            }}
            onCopySelected={(ids) => router.history.push(`${base}/insert${copySelection.hand(ids)}`)}
            exportName={d.ref.path.at(-1)?.name ?? 'rows'}
          />
        </div>
      )}

      <nav
        className="flex flex-wrap items-center gap-2 text-[13px]"
        aria-label={t('Page number:')}
        data-testid="engine-pager"
      >
        <Button
          size="sm"
          disabled={state.pos === 0}
          onClick={() => go({ ...state, pos: 0 })}
          aria-label={pgettext('First page', 'Begin')}
        >
          «
        </Button>
        <Button
          size="sm"
          disabled={state.pos === 0}
          onClick={() => go({ ...state, pos: Math.max(0, state.pos - state.limit) })}
          data-testid="engine-prev"
        >
          ‹ {pgettext('Previous page', 'Previous')}
        </Button>
        <Button
          size="sm"
          disabled={!hasNext}
          onClick={() => go({ ...state, pos: state.pos + state.limit })}
          data-testid="engine-next"
        >
          {pgettext('Next page', 'Next')} ›
        </Button>
        {lastPos !== null && (
          <Button
            size="sm"
            disabled={!hasNext}
            onClick={() => go({ ...state, pos: lastPos })}
            aria-label={pgettext('Last page', 'End')}
          >
            »
          </Button>
        )}
        {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
        <label className="ms-2 flex items-center gap-1">
          {t('Number of rows:')}
          <NativeSelect
            value={String(state.limit)}
            onChange={(e) => go({ ...state, limit: Number(e.target.value), pos: 0 })}
            data-testid="engine-limit"
          >
            {[...new Set([...LIMITS, defaultLimit, state.limit])]
              .sort((a, b) => a - b)
              .map((n) => (
                <option key={n} value={n}>
                  {n === MAX_LIMIT ? t('All') : n}
                </option>
              ))}
          </NativeSelect>
        </label>
        <form
          className="flex items-center gap-1"
          onSubmit={(e) => {
            e.preventDefault()
            const n = pageSizeOf(customSize)
            if (n === null) return
            setCustomSize('')
            go({ ...state, limit: n, pos: 0 })
          }}
        >
          <input
            type="number"
            min={1}
            max={MAX_LIMIT}
            className="h-7 w-24 rounded border border-border bg-bg px-2"
            // i18n-new: placeholder of the box of the browse page where a number of rows per page is typed
            placeholder={t('other')}
            // i18n-new: label of the box of the browse page where a number of rows per page is typed
            aria-label={t('Another number of rows')}
            value={customSize}
            onChange={(e) => setCustomSize(e.target.value)}
            data-testid="engine-page-size"
          />
          <Button
            size="sm"
            type="submit"
            disabled={pageSizeOf(customSize) === null}
            data-testid="engine-page-size-go"
          >
            {t('Go')}
          </Button>
        </form>
        {state.limit === MAX_LIMIT ? (
          <Button
            size="sm"
            onClick={() => go({ ...state, limit: defaultLimit, pos: 0 })}
            data-testid="engine-show-paged"
          >
            {/* i18n-new: on the browse page while every row is shown: goes back to pages */}
            {t('Show in pages')}
          </Button>
        ) : (
          <Button size="sm" onClick={() => void showAll()} data-testid="engine-show-all">
            {t('Show all')}
          </Button>
        )}
        {state.limit === MAX_LIMIT && hasNext && (
          <span className="text-fg-muted" data-testid="engine-show-all-more">
            {/* i18n-new: on the browse page with Show all, when the table holds more rows than one request brings; %d is that number */}
            {t('The server sends at most %d rows at once; the others are on the next pages.', MAX_LIMIT)}
          </span>
        )}
      </nav>
      {columnsOpen && (
        <ColumnsDialog
          names={columnNames}
          view={view}
          onChange={arrange}
          onClose={() => setColumnsOpen(false)}
        />
      )}
    </div>
  )
}

/**
 * Which columns the grid shows and in what order: a tick per column, and a column moved up or down
 * the list (a heading can also be dragged onto another in the grid). "Show all" puts everything
 * back as the table has it.
 */
function ColumnsDialog({
  names,
  view,
  onChange,
  onClose,
}: {
  names: readonly string[]
  view: ColumnView
  onChange: (view: ColumnView) => void
  onClose: () => void
}) {
  const ordered = orderedNames(names, view)
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent size="sm" aria-describedby={undefined} closeLabel={t('Close')}>
        <DialogHeader>
          <DialogTitle>{t('Columns')}</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <ul className="space-y-0.5 text-[13px]" data-testid="engine-columns">
            {ordered.map((n, i) => (
              <li key={n} className="flex items-center gap-2" data-column={n}>
                {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
                <label className="flex min-w-0 flex-1 items-center gap-2">
                  <NativeCheckbox
                    checked={!view.hidden.includes(n)}
                    onChange={() => onChange(toggleColumn(names, view, n))}
                    data-testid="engine-column-shown"
                  />
                  <span className="truncate">{n}</span>
                </label>
                <Button
                  size="icon"
                  variant="ghost"
                  disabled={i === 0}
                  // i18n-new: in the Columns dialog of the browse page: moves a column one place towards the start; %s is the column
                  aria-label={t('Move %s up', n)}
                  onClick={() => onChange(stepColumn(names, view, n, -1))}
                  data-testid="engine-column-up"
                >
                  <ArrowUp aria-hidden />
                </Button>
                <Button
                  size="icon"
                  variant="ghost"
                  disabled={i === ordered.length - 1}
                  // i18n-new: in the Columns dialog of the browse page: moves a column one place towards the end; %s is the column
                  aria-label={t('Move %s down', n)}
                  onClick={() => onChange(stepColumn(names, view, n, 1))}
                  data-testid="engine-column-down"
                >
                  <ArrowDown aria-hidden />
                </Button>
              </li>
            ))}
          </ul>
        </DialogBody>
        <DialogFooter>
          <Button onClick={() => onChange(emptyColumnView())} data-testid="engine-columns-reset">
            {t('Show all')}
          </Button>
          <Button variant="primary" onClick={onClose} data-testid="engine-columns-done">
            {t('Close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * The filter builder: one line per condition — a column, an operator of the column's type, and as
 * many values as the operator takes — matched all or any. Nothing is asked of the server until
 * Go; Reset removes the filter.
 */
function FilterBuilder({
  fields,
  operatorsOf,
  enumOf,
  state,
  onApply,
}: {
  fields: readonly string[]
  operatorsOf: (field: string) => TypeInfo['operators'] | undefined
  enumOf: (field: string) => readonly string[] | undefined
  state: BrowseState
  onApply: (rows: FilterRow[], match: 'all' | 'any') => void
}) {
  const first = fields[0] ?? ''
  const blank = (): FilterRow => ({ field: first, op: '', values: [''] })
  const [rows, setRows] = useState<FilterRow[]>(state.rows.length > 0 ? state.rows : [blank()])
  const [match, setMatch] = useState(state.match)
  const set = (i: number, patch: Partial<FilterRow>) =>
    setRows((prev) => prev.map((r, j) => (j === i ? { ...r, ...patch } : r)))
  const submit = () =>
    onApply(
      rows.flatMap((r) => {
        const ops = operatorsOf(r.field)
        const op = r.op !== '' ? r.op : (ops?.[0]?.op ?? '')
        return op === '' ? [] : [{ ...r, op }]
      }),
      match,
    )
  return (
    <form
      className="space-y-1.5 rounded-(--radius) border border-border bg-bg-subtle p-2 text-[13px]"
      data-testid="engine-filter"
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      {rows.map((row, i) => {
        const ops = operatorsOf(row.field)
        const op = ops?.find((o) => o.op === row.op) ?? ops?.[0]
        const choices = enumOf(row.field)
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: the conditions are positional
          <div key={i} className="flex flex-wrap items-start gap-1.5" data-filter-row={i}>
            <NativeSelect
              aria-label={t('Column')}
              value={row.field}
              onChange={(e) => set(i, { field: e.target.value, op: '', values: [''] })}
            >
              {fields.map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </NativeSelect>
            <NativeSelect
              aria-label={t('Operator')}
              value={op?.op ?? ''}
              onChange={(e) => set(i, { op: e.target.value })}
            >
              {(ops ?? []).map((o) => (
                <option key={o.op} value={o.op}>
                  {o.label}
                </option>
              ))}
            </NativeSelect>
            {op?.operands === 'list' ? (
              <Textarea
                aria-label={t('Value')}
                style={{ width: '16rem' }}
                rows={2}
                // i18n-new: placeholder of the values of an IN (…) condition of the filter
                placeholder={t('One value per line, or separated by commas')}
                value={row.values[0] ?? ''}
                onChange={(e) => set(i, { values: [e.target.value] })}
              />
            ) : (
              Array.from({ length: op?.operands === 2 ? 2 : op?.operands === 1 ? 1 : 0 }, (_, k) =>
                choices !== undefined ? (
                  <NativeSelect
                    // biome-ignore lint/suspicious/noArrayIndexKey: first and second operand
                    key={k}
                    aria-label={t('Value')}
                    value={row.values[k] ?? ''}
                    onChange={(e) => {
                      const values = [...row.values]
                      values[k] = e.target.value
                      set(i, { values })
                    }}
                  >
                    <option value="" />
                    {choices.map((v) => (
                      <option key={v} value={v}>
                        {v}
                      </option>
                    ))}
                  </NativeSelect>
                ) : (
                  <Input
                    // biome-ignore lint/suspicious/noArrayIndexKey: first and second operand
                    key={k}
                    aria-label={t('Value')}
                    style={{ width: '12rem' }}
                    value={row.values[k] ?? ''}
                    onChange={(e) => {
                      const values = [...row.values]
                      values[k] = e.target.value
                      set(i, { values })
                    }}
                  />
                ),
              )
            )}
            <Button
              size="icon"
              variant="ghost"
              // i18n-new: removes one condition from the filter of the browse page
              aria-label={t('Remove this condition')}
              onClick={() =>
                setRows((prev) => (prev.length > 1 ? prev.filter((_, j) => j !== i) : [blank()]))
              }
            >
              <X aria-hidden />
            </Button>
          </div>
        )
      })}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button
          size="sm"
          onClick={() => setRows((prev) => [...prev, blank()])}
          data-testid="engine-filter-add"
        >
          <Plus aria-hidden />
          {/* i18n-new: adds one more condition line to the filter of the browse page */}
          {t('Add condition')}
        </Button>
        {rows.length > 1 && (
          // i18n-new: label of the choice whether every or any condition of the filter must hold
          // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
          <label className="flex items-center gap-1">
            {/* i18n-new: label of the choice whether every or any condition of the filter must hold */}
            {t('Match')}
            <NativeSelect value={match} onChange={(e) => setMatch(e.target.value === 'any' ? 'any' : 'all')}>
              {/* i18n-new: every condition of the filter must hold (AND) */}
              <option value="all">{t('all conditions')}</option>
              {/* i18n-new: one condition of the filter is enough (OR) */}
              <option value="any">{t('any condition')}</option>
            </NativeSelect>
          </label>
        )}
        <span className="ms-auto flex gap-2">
          <Button size="sm" onClick={() => onApply([], 'all')} data-testid="engine-filter-reset">
            {t('Reset')}
          </Button>
          <Button size="sm" variant="primary" type="submit" data-testid="engine-filter-go">
            {t('Go')}
          </Button>
        </span>
      </div>
    </form>
  )
}
