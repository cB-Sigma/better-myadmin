import type {
  EngineBrowseResponse,
  EngineReplacePreview,
  EngineReplaceRequest,
} from '@bettermyadmin/contracts'
import type { ContainerDescription, ObjectRef, TypeInfo } from '@bettermyadmin/engine-api'
import {
  Button,
  Loading,
  MessageBox,
  NativeCheckbox,
  NativeSelect,
  PmaIcon,
  type PmaIconName,
  Table,
} from '@bettermyadmin/ui'
import { useQueries, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Chart, LinearScale, PointElement, ScatterController, Tooltip } from 'chart.js'
import zoomPlugin from 'chartjs-plugin-zoom'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { engineApi } from '../../lib/engine/api.ts'
import { capsOf } from '../../lib/engine/caps.ts'
import { ngettext, t } from '../../lib/i18n'
import { qk } from '../../lib/queryKeys.ts'
import { useServerScope } from '../shell/scope.ts'
import { useDatabaseCaps } from './admin/tabs.ts'
import { EngineErrorBox, fill } from './common.tsx'
import { buildFilter } from './records.ts'
import { type ExampleEntry, emptyEntry, entryOperator, exampleRows } from './searchForm.ts'
import { type AxisKind, type ZoomPoint, axisKind, axisLabel, zoomPoints } from './zoomData.ts'

Chart.register(ScatterController, PointElement, LinearScale, Tooltip, zoomPlugin)

/**
 * Zoom search and Find and replace of a record container on any engine
 * (docs/architecture/18-multi-engine.md): the pills of the Search tab, a scatter plot of two fields
 * of the records a filter selects, and a find and replace in one text field (`edit.findReplace`).
 * pma: resources/templates/table/zoom_search/index.twig, table/find_replace/index.twig,
 *      resources/js/table/zoom_search.ts, find_replace.ts
 */

type SearchPill = 'search' | 'zoom-search' | 'find-replace'

export function EngineSearchPills({
  base,
  active,
  container,
}: { base: string; active: SearchPill; container: ObjectRef }) {
  const caps = useDatabaseCaps(container)
  const pills: [SearchPill, PmaIconName, string][] = [
    ['search', 'b_search', t('Table search')],
    ['zoom-search', 'b_select', t('Zoom search')],
    ...(caps.has('edit.findReplace')
      ? [['find-replace', 'b_find_replace', t('Find and replace')] as [SearchPill, PmaIconName, string]]
      : []),
  ]
  return (
    <ul className="bma-subnav mb-2 flex gap-2 text-sm" data-testid="engine-search-pills">
      {pills.map(([key, icon, label]) => (
        <li key={key}>
          <Link
            to={`${base}/${key}` as string}
            className={`inline-flex items-center gap-1 rounded px-2 py-1 ${active === key ? 'bg-accent text-accent-fg' : 'text-accent hover:underline'}`}
            {...(active === key ? { 'aria-current': 'page' as const } : {})}
          >
            <PmaIcon name={icon} alt="" />
            {label}
          </Link>
        </li>
      ))}
    </ul>
  )
}

const nsOf = (ref: ObjectRef): ObjectRef => ({ server: ref.server, path: ref.path.slice(0, -1) })

/** The type catalogue's entry of each field's type: its representation and its operators. */
function useFieldTypes(d: ContainerDescription) {
  const ns = nsOf(d.ref)
  const fields = useMemo(
    () => d.fields.map((f) => ({ name: f.path.join('.'), type: f.nativeType })),
    [d.fields],
  )
  const wanted = useMemo(() => [...new Set(fields.map((f) => f.type))], [fields])
  const queries = useQueries({
    queries: wanted.map((nativeType) => ({
      queryKey: qk.engineTypeInfo(ns, nativeType),
      queryFn: () => engineApi.typeInfo(ns, nativeType),
      staleTime: 300_000,
    })),
  })
  const info = new Map<string, TypeInfo>()
  wanted.forEach((nativeType, i) => {
    const data = queries[i]?.data
    if (data !== undefined) info.set(nativeType, data)
  })
  const typeOf = new Map(fields.map((f) => [f.name, f.type]))
  return {
    fields,
    pending: queries.some((q) => q.isPending),
    failed: queries.find((q) => q.isError)?.error,
    infoOf: (field: string) => info.get(typeOf.get(field) ?? ''),
  }
}

/** pma's default of $cfg['maxRowPlotLimit'] */
const MAX_PLOT = 500

// ── Zoom search ───────────────────────────────────────────────────────────────────────────────

export function EngineZoomSearch({
  description: d,
  base,
}: { description: ContainerDescription; base: string }) {
  const types = useFieldTypes(d)
  const caps = capsOf(useServerScope(d.ref.server).data)
  const plottable = types.fields.filter((f) => axisKind(types.infoOf(f.name)?.rep) !== null)
  const [axes, setAxes] = useState<[string, string]>(['', ''])
  const [entries, setEntries] = useState<ReadonlyMap<string, ExampleEntry>>(new Map())
  const [label, setLabel] = useState('')
  const [max, setMax] = useState(MAX_PLOT)
  const [error, setError] = useState<unknown>(null)
  const [result, setResult] = useState<{ page: EngineBrowseResponse; x: string; y: string } | null>(null)
  const [running, setRunning] = useState(false)
  if (types.pending) return <Loading />
  const [x, y] = [axes[0] || plottable[0]?.name || '', axes[1] || plottable[1]?.name || '']
  const operatorsOf = (field: string) => types.infoOf(field)?.operators
  const set = (field: string, patch: Partial<ExampleEntry>) =>
    setEntries((prev) => new Map(prev).set(field, { ...(prev.get(field) ?? emptyEntry()), ...patch }))

  const go = async () => {
    // zoom_search.ts: #inputFormSubmitId
    if (x === '' || y === '') return setError(new Error(t('Select two columns')))
    if (x === y) return setError(new Error(t('Select two different columns')))
    const rows = exampleRows([x, y], entries, operatorsOf)
    setRunning(true)
    try {
      const limit = Math.max(1, Math.min(10_000, max))
      const page = await engineApi.browse(d.ref, {
        filter: buildFilter(rows, 'all', operatorsOf),
        sort: [],
        page: caps.has('paging.offset') ? { offset: 0, limit } : { after: null, limit },
        count: 'none',
      })
      setResult({ page, x, y })
      setError(null)
    } catch (e) {
      setError(e)
    } finally {
      setRunning(false)
    }
  }

  const axisRow = (k: 0 | 1, title: string) => {
    const field = k === 0 ? x : y
    const entry = entries.get(field) ?? emptyEntry()
    const op = entryOperator(entry, operatorsOf(field))
    return (
      <tr data-axis={k === 0 ? 'x' : 'y'}>
        <th scope="row" className="text-left">
          {title}
        </th>
        <td>
          <NativeSelect
            aria-label={title}
            value={field}
            onChange={(e) => setAxes((a) => (k === 0 ? [e.target.value, a[1]] : [a[0], e.target.value]))}
            data-testid={`zoom-${k === 0 ? 'x' : 'y'}`}
          >
            {plottable.map((f) => (
              <option key={f.name} value={f.name}>
                {f.name}
              </option>
            ))}
          </NativeSelect>
        </td>
        <td>
          {op !== undefined && (
            <NativeSelect
              aria-label={`${t('Operator')}: ${field}`}
              value={op.op}
              onChange={(e) => set(field, { op: e.target.value })}
              data-testid={`zoom-${k === 0 ? 'x' : 'y'}-op`}
            >
              {(operatorsOf(field) ?? []).map((o) => (
                <option key={o.op} value={o.op}>
                  {o.label}
                </option>
              ))}
            </NativeSelect>
          )}
        </td>
        <td>
          {op !== undefined && op.operands !== 0 && (
            <input
              type="text"
              aria-label={`${t('Value')}: ${field}`}
              className="h-7 w-48 rounded border border-border bg-bg px-2"
              value={entry.values[0] ?? ''}
              onChange={(e) => set(field, { values: [e.target.value, entry.values[1] ?? ''] })}
              data-testid={`zoom-${k === 0 ? 'x' : 'y'}-value`}
              autoComplete="off"
            />
          )}
        </td>
      </tr>
    )
  }

  return (
    <div className="space-y-3">
      <EngineSearchPills base={base} active="zoom-search" container={d.ref} />
      {types.failed !== undefined && <EngineErrorBox error={types.failed} />}
      {plottable.length < 2 ? (
        <MessageBox type="notice">
          {/* i18n-new: Zoom search of a table with fewer than two numeric or date/time columns */}
          {t('Zoom search needs two columns that hold numbers, dates or times.')}
        </MessageBox>
      ) : (
        <form
          data-testid="engine-zoom-search"
          onSubmit={(e) => {
            e.preventDefault()
            void go()
          }}
        >
          <p className="mb-2 text-[13px] text-fg-muted">
            {t('Do a "query by example" (wildcard: "%") for two different columns')}
          </p>
          <Table zebra className="w-auto">
            <thead>
              <tr>
                <th />
                <th>{t('Column')}</th>
                <th>{t('Operator')}</th>
                <th>{t('Value')}</th>
              </tr>
            </thead>
            <tbody>
              {/* i18n-new: the field of the horizontal axis of the zoom search plot */}
              {axisRow(0, t('X axis:'))}
              {/* i18n-new: the field of the vertical axis of the zoom search plot */}
              {axisRow(1, t('Y axis:'))}
            </tbody>
          </Table>
          <div className="mt-2 flex flex-wrap items-center gap-3 text-[13px]">
            {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
            <label className="flex items-center gap-1">
              {t('Use this column to label each point')}
              <NativeSelect value={label} onChange={(e) => setLabel(e.target.value)} data-testid="zoom-label">
                <option value="">{t('None')}</option>
                {types.fields.map((f) => (
                  <option key={f.name} value={f.name}>
                    {f.name}
                  </option>
                ))}
              </NativeSelect>
            </label>
            <label className="flex items-center gap-1">
              {t('Maximum rows to plot')}
              <input
                type="number"
                min={1}
                max={10_000}
                className="h-7 w-24 rounded border border-border bg-bg px-2"
                value={max}
                onChange={(e) => setMax(Number(e.target.value) || MAX_PLOT)}
                data-testid="zoom-max"
              />
            </label>
            <Button type="submit" variant="primary" disabled={running} data-testid="zoom-go">
              {t('Go')}
            </Button>
          </div>
        </form>
      )}
      {error !== null && <EngineErrorBox error={error} />}
      {result !== null && (
        <ZoomPlot
          page={result.page}
          x={result.x}
          y={result.y}
          label={label === '' ? null : label}
          kindOf={(f) => axisKind(types.infoOf(f)?.rep) ?? 'number'}
        />
      )}
    </div>
  )
}

function ZoomPlot({
  page,
  x,
  y,
  label,
  kindOf,
}: {
  page: EngineBrowseResponse
  x: string
  y: string
  label: string | null
  kindOf: (field: string) => AxisKind
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const chart = useRef<Chart<'scatter'> | null>(null)
  const [picked, setPicked] = useState<number | null>(null)
  const [firstAt, setFirstAt] = useState('')
  const columns = page.columns ?? []
  const points = useMemo(
    () => zoomPoints(columns, page.records, x, y, label),
    [columns, page.records, x, y, label],
  )
  const xk = kindOf(x)
  const yk = kindOf(y)
  useEffect(() => {
    if (canvas.current === null) return
    const c = new Chart(canvas.current, {
      type: 'scatter',
      data: { datasets: [{ data: points, pointRadius: 4 }] },
      options: {
        animation: false,
        maintainAspectRatio: false,
        scales: {
          x: {
            type: 'linear',
            title: { display: true, text: x },
            ticks: { callback: (v) => axisLabel(Number(v), xk) },
          },
          y: {
            type: 'linear',
            title: { display: true, text: y },
            ticks: { callback: (v) => axisLabel(Number(v), yk) },
          },
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label: (ctx) => {
                const p = ctx.raw as ZoomPoint
                const at = `(${axisLabel(p.x, xk)}, ${axisLabel(p.y, yk)})`
                return p.label === '' ? at : `${p.label} ${at}`
              },
            },
          },
          zoom: {
            zoom: { wheel: { enabled: true }, pinch: { enabled: true }, mode: 'xy' },
            pan: { enabled: true, mode: 'xy' },
          },
        },
        onClick: (_e, elements) => {
          const el = elements[0]
          if (el !== undefined) setPicked((points[el.index] as ZoomPoint).index)
        },
      },
    })
    chart.current = c
    // where the first point is drawn, for a pointer that has to find it
    const first = c.getDatasetMeta(0).data[0]
    setFirstAt(first === undefined ? '' : `${Math.round(first.x)},${Math.round(first.y)}`)
    return () => {
      c.destroy()
      chart.current = null
    }
  }, [points, x, y, xk, yk])
  const record = picked === null ? undefined : page.records[picked]
  return (
    <div
      className="space-y-2"
      data-testid="zoom-result"
      data-points={points.length}
      data-records={page.records.length}
    >
      <div className="flex items-center gap-3 text-[13px]">
        <span className="text-fg-muted">
          {/* i18n-new: how to use the zoom search plot */}
          {t(
            'Use the mouse wheel to zoom in or out of the plot, drag to move it, and click a point to see its row.',
          )}
        </span>
        <Button size="sm" onClick={() => chart.current?.resetZoom()} data-testid="zoom-reset">
          {t('Reset zoom')}
        </Button>
      </div>
      <div className="relative h-[420px] w-full max-w-[900px]">
        <canvas ref={canvas} data-testid="zoom-canvas" data-first-point={firstAt} />
      </div>
      {record !== undefined && (
        <Table zebra className="w-auto" data-testid="zoom-record">
          <tbody>
            {columns.map((c, i) => {
              const v = (record.values as readonly unknown[])[i]
              return (
                <tr key={c.name} data-field={c.name}>
                  <th scope="row" className="text-left">
                    {c.name}
                  </th>
                  <td className="font-mono text-xs">{cellText(v)}</td>
                </tr>
              )
            })}
          </tbody>
        </Table>
      )}
    </div>
  )
}

function cellText(v: unknown): ReactNode {
  if (v === null || v === undefined) return <em>NULL</em>
  if (typeof v === 'string') return v
  if (typeof v === 'object' && 'v' in v) return String((v as { v: unknown }).v)
  if (typeof v === 'object' && 'bytes' in v) {
    const n = (v as { bytes: number }).bytes
    // i18n-new: the length of a binary value in the row of a zoom search point
    return fill(ngettext('%1$d byte', '%1$d bytes', n), n)
  }
  return JSON.stringify(v)
}

// ── Find and replace ──────────────────────────────────────────────────────────────────────────

export function EngineFindReplace({
  description: d,
  base,
}: { description: ContainerDescription; base: string }) {
  const types = useFieldTypes(d)
  const qc = useQueryClient()
  const caps = capsOf(useServerScope(d.ref.server).data)
  const textual = types.fields.filter((f) => types.infoOf(f.name)?.rep === 'text')
  const [find, setFind] = useState('')
  const [replaceWith, setReplaceWith] = useState('')
  const [column, setColumn] = useState('')
  const [regex, setRegex] = useState(false)
  const [preview, setPreview] = useState<{ req: EngineReplaceRequest; res: EngineReplacePreview } | null>(
    null,
  )
  const [done, setDone] = useState<{ affected: number; text: string } | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  if (types.pending) return <Loading />
  const field = column || textual[0]?.name || ''

  const run = async (f: () => Promise<void>) => {
    setBusy(true)
    try {
      await f()
      setError(null)
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }
  const look = () =>
    run(async () => {
      const req = { field: [field], find, replaceWith, regex }
      setPreview({ req, res: await engineApi.replacePreview(d.ref, req) })
      setDone(null)
    })
  const replace = () =>
    run(async () => {
      if (preview === null) return
      const r = await engineApi.replace(d.ref, preview.req)
      setDone({ affected: r.affected, text: r.executed.map((q) => q.text).join(';\n') })
      setPreview(null)
      await qc.invalidateQueries({ queryKey: qk.engineContainer(d.ref) })
    })

  return (
    <div className="space-y-3">
      <EngineSearchPills base={base} active="find-replace" container={d.ref} />
      {types.failed !== undefined && <EngineErrorBox error={types.failed} />}
      {done !== null && (
        <MessageBox type="success">
          <div data-testid="replace-done" data-affected={done.affected}>
            {t('Your SQL query has been executed successfully.')}{' '}
            {fill(ngettext('%1$d row affected.', '%1$d rows affected.', done.affected), done.affected)}
          </div>
          <pre className="mt-1 whitespace-pre-wrap font-mono text-xs">{done.text}</pre>
        </MessageBox>
      )}
      {error !== null && <EngineErrorBox error={error} />}
      {textual.length === 0 ? (
        <MessageBox type="notice">
          {/* i18n-new: Find and replace on a table without a text column */}
          {t('This table has no column that holds text.')}
        </MessageBox>
      ) : (
        <form
          data-testid="engine-find-replace"
          onSubmit={(e) => {
            e.preventDefault()
            void look()
          }}
          className="space-y-2 text-[13px]"
        >
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-1">
              {t('Find:')}
              <input
                required
                className="h-7 w-56 rounded border border-border bg-bg px-2"
                value={find}
                onChange={(e) => setFind(e.target.value)}
                data-testid="replace-find"
              />
            </label>
            <label className="flex items-center gap-1">
              {t('Replace with:')}
              <input
                className="h-7 w-56 rounded border border-border bg-bg px-2"
                value={replaceWith}
                onChange={(e) => setReplaceWith(e.target.value)}
                data-testid="replace-with"
              />
            </label>
            {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
            <label className="flex items-center gap-1">
              {t('Column:')}
              <NativeSelect
                value={field}
                onChange={(e) => setColumn(e.target.value)}
                data-testid="replace-column"
              >
                {textual.map((f) => (
                  <option key={f.name} value={f.name}>
                    {f.name}
                  </option>
                ))}
              </NativeSelect>
            </label>
          </div>
          {caps.has('edit.findReplaceRegex') && (
            <div className="flex items-center gap-1">
              <NativeCheckbox
                id="engine_replace_regex"
                checked={regex}
                onChange={(e) => setRegex(e.target.checked)}
                data-testid="replace-regex"
              />
              <label htmlFor="engine_replace_regex">{t('Use regular expression')}</label>
            </div>
          )}
          <Button type="submit" variant="primary" disabled={busy} data-testid="replace-go">
            {t('Go')}
          </Button>
        </form>
      )}
      {preview !== null && (
        <div className="space-y-2">
          <h3 className="font-semibold">{t('Find and replace - preview')}</h3>
          <Table zebra className="w-auto" data-testid="replace-preview">
            <thead>
              <tr>
                <th>{t('Count')}</th>
                <th>{t('Original string')}</th>
                <th>{t('Replaced string')}</th>
              </tr>
            </thead>
            <tbody>
              {preview.res.rows.map((r) => (
                <tr key={r.original}>
                  <td className="text-right">{r.count}</td>
                  <td>{r.original}</td>
                  <td>{r.replaced}</td>
                </tr>
              ))}
            </tbody>
          </Table>
          <Button
            variant="primary"
            disabled={busy || preview.res.rows.length === 0}
            onClick={() => void replace()}
            data-testid="replace-apply"
          >
            {t('Replace')}
          </Button>
        </div>
      )}
    </div>
  )
}
