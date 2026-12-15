import type { ObjectRef } from '@bettermyadmin/engine-api'
import type { ExplainResult, PlanTree } from '@bettermyadmin/engine-api/server'
import { Button, NativeCheckbox, PageHeader, PmaIcon, Table } from '@bettermyadmin/ui'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useEffect, useMemo, useRef, useState } from 'react'
import { adminApi, adminKey } from '../../../lib/engine/admin.ts'
import { capsOf } from '../../../lib/engine/caps.ts'
import { editorLanguageOf, queryLanguagesOf } from '../../../lib/engine/language.ts'
import { refHref } from '../../../lib/engine/ref.ts'
import { t } from '../../../lib/i18n'
import { useServerScope } from '../../shell/scope.ts'
import { SqlEditor } from '../../sql/editor/SqlEditor.tsx'
import type { SqlEditorHandle } from '../../sql/editor/types.ts'
import { EngineCode, EngineErrorBox } from '../common.tsx'
import {
  CellTable,
  Mark,
  Pills,
  PropertyForm,
  type Values,
  cleanValues,
  defaultValues,
} from '../objects/forms.tsx'
import { explainDraft } from './explain-draft.ts'
import { type PlanRow, formatMs, nodeTarget, planRows } from './plan.ts'

/**
 * The plan of a statement: the switches the server's EXPLAIN has, then the plan as a tree with the
 * planner's estimates beside what really happened (when the statement was run), the plan as the
 * server printed it, and the statement that was sent.
 */
export default function ExplainPage({ ns }: { ns: ObjectRef }) {
  const server = ns.server
  const scope = useServerScope(server)
  const language = queryLanguagesOf(scope.data)[0]
  const editor = useRef<SqlEditorHandle>(null)
  // read while rendering, forgotten once on the screen: a render thrown away (a part still loading)
  // would otherwise take the statement with it and the page would open empty
  const handed = useMemo(() => explainDraft.peek(), [])
  useEffect(() => explainDraft.drop(handed), [handed])
  const initial = handed ?? ''
  const specs = useQuery({
    queryKey: adminKey(server, 'explain-options', ns),
    queryFn: () => adminApi.explainOptions(ns),
    staleTime: 300_000,
  })
  const [options, setOptions] = useState<Values | null>(null)
  // a server that only plans (SQLite) has no switch to run the statement
  const measures = capsOf(scope.data).has('query.explain.analyze')
  const [asked, setAnalyze] = useState(false)
  const analyze = asked && measures
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [answer, setAnswer] = useState<{ statement: string | null; result: ExplainResult } | null>(null)
  const values = options ?? defaultValues(specs.data ?? [])

  const run = async () => {
    const text = editor.current?.getValue().trim() ?? ''
    if (text === '' || language === undefined) return
    setBusy(true)
    setError(null)
    try {
      const r = await adminApi.explain(ns, {
        query: { language: language.id, text },
        analyze,
        options: cleanValues(specs.data ?? [], values),
      })
      setAnswer(r.result === null ? null : { statement: r.statement?.text ?? null, result: r.result })
    } catch (e) {
      setAnswer(null)
      setError(e)
    } finally {
      setBusy(false)
    }
  }
  if (language === undefined) return null
  return (
    <div className="space-y-3" data-testid="engine-explain-page">
      <PageHeader>
        <PmaIcon name="b_sql" /> {t('Explain SQL')}
      </PageHeader>
      <div className="rounded-(--radius) border border-border">
        <SqlEditor
          handleRef={editor}
          id="engine_explain_query"
          ariaLabel={t('SQL query')}
          initialValue={initial}
          rows={6}
          codemirror
          language={language.editor}
          lint={null}
          autocomplete={null}
          onSubmit={() => void run()}
        />
      </div>
      <div className="flex flex-wrap items-start gap-x-6 gap-y-2 text-[13px]">
        {measures && (
          // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
          <label className="flex items-center gap-1 pt-1">
            <NativeCheckbox
              checked={analyze}
              onChange={(e) => setAnalyze(e.target.checked)}
              data-testid="explain-analyze"
            />
            {/* i18n-new: switch of the plan page: really run the statement to measure it (EXPLAIN ANALYZE) */}
            {t('Run the statement and measure it (ANALYZE)')}
          </label>
        )}
        {specs.data !== undefined && specs.data.length > 0 && (
          <details data-testid="explain-options">
            {/* i18n-new: opens the list of switches of a query plan */}
            <summary className="cursor-pointer py-1">{t('Options')}</summary>
            <div className="columns-2 md:columns-3">
              <PropertyForm specs={specs.data} values={values} onChange={setOptions} />
            </div>
          </details>
        )}
      </div>
      {analyze && (
        <p className="text-[13px] text-fg-muted">
          {/* i18n-new: note under the ANALYZE switch of the plan page */}
          {t('The statement is really run. What it changes is rolled back where the server can do that.')}
        </p>
      )}
      <div className="flex items-center gap-3">
        <Button variant="primary" disabled={busy} onClick={() => void run()} data-testid="explain-run">
          {t('Go')}
        </Button>
        <Link to={`${refHref(ns)}/sql` as never} className="text-[13px]">
          {/* i18n-new: link from the plan page back to the page where statements are run */}
          {t('Back to the query page')}
        </Link>
      </div>
      {error !== null && <EngineErrorBox error={error} />}
      {answer !== null && <Answer answer={answer} editor={editorLanguageOf(scope.data)} />}
    </div>
  )
}

function Answer({
  answer,
  editor,
}: { answer: { statement: string | null; result: ExplainResult }; editor: string }) {
  const { result, statement } = answer
  const [view, setView] = useState<'plan' | 'raw'>('plan')
  const raw = result.format === 'tree' ? result.plan.raw : result.plan
  return (
    <div className="space-y-2" data-testid="explain-result">
      {statement !== null && (
        <EngineCode
          text={statement}
          editor={editor}
          className="rounded-(--radius) border border-border bg-bg-subtle p-2"
        />
      )}
      {result.format !== 'json' && (
        <Pills
          testId="explain-views"
          value={view}
          onChange={setView}
          items={[
            // i18n-new: view of a query plan as a tree of its steps
            { key: 'plan' as const, label: t('Plan') },
            // i18n-new: view of a query plan exactly as the server printed it
            { key: 'raw' as const, label: t('Raw output') },
          ]}
        />
      )}
      {result.format === 'tree' && view === 'plan' && <PlanView plan={result.plan} />}
      {result.format === 'table' && view === 'plan' && (
        <CellTable columns={result.plan.columns} rows={result.plan.rows} testId="explain-table" />
      )}
      {(result.format === 'json' || view === 'raw') && (
        <pre
          className="max-h-[32rem] overflow-auto rounded-(--radius) border border-border bg-bg-subtle p-2 text-xs"
          data-testid="explain-raw"
        >
          {typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2)}
        </pre>
      )}
    </div>
  )
}

const fmtRows = (n: number | null) => (n === null ? '' : Math.round(n).toLocaleString('en-US'))

function PlanView({ plan }: { plan: PlanTree }) {
  const rows = useMemo(() => planRows(plan.root), [plan])
  const [open, setOpen] = useState<string | null>(null)
  const ran = rows.some((r) => r.node.actual !== null)
  // an engine that prints the steps and nothing else (SQLite) has no column of numbers to show
  const estimated = rows.some((r) => r.node.cost !== null || r.node.rows !== null)
  return (
    <div className="space-y-2" data-testid="explain-plan">
      <div className="flex flex-wrap gap-2 text-[13px]">
        {plan.planningMs !== null && (
          // i18n-new: label of the time the server took to plan a statement
          <Mark>{`${t('Planning')}: ${formatMs(plan.planningMs)}`}</Mark>
        )}
        {plan.executionMs !== null && (
          // i18n-new: label of the time the server took to run a statement
          <Mark tone="good">{`${t('Execution')}: ${formatMs(plan.executionMs)}`}</Mark>
        )}
      </div>
      <div className="max-w-full overflow-x-auto">
        <Table data-testid="explain-nodes" className="w-full">
          <thead>
            <tr>
              {/* i18n-new: column of a query plan: what a step does */}
              <th>{t('Operation')}</th>
              {estimated && (
                <>
                  {/* i18n-new: column of a query plan: the planner's cost of a step */}
                  <th className="text-right">{t('Cost')}</th>
                  {/* i18n-new: column of a query plan: rows the planner expected */}
                  <th className="text-right">{t('Estimated rows')}</th>
                </>
              )}
              {ran && (
                <>
                  {/* i18n-new: column of a query plan: rows a step really gave */}
                  <th className="text-right">{t('Actual rows')}</th>
                  {/* i18n-new: column of a query plan: how many times a step was run */}
                  <th className="text-right">{t('Loops')}</th>
                  {/* i18n-new: column of a query plan: time of a step including the steps below it */}
                  <th className="text-right">{t('Time')}</th>
                  {/* i18n-new: column of a query plan: time spent in a step itself, without the steps below it */}
                  <th>{t('Own time')}</th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <PlanLine
                key={r.key}
                row={r}
                ran={ran}
                estimated={estimated}
                open={open === r.key}
                onToggle={() => setOpen(open === r.key ? null : r.key)}
              />
            ))}
          </tbody>
        </Table>
      </div>
    </div>
  )
}

function PlanLine({
  row,
  ran,
  estimated,
  open,
  onToggle,
}: { row: PlanRow; ran: boolean; estimated: boolean; open: boolean; onToggle: () => void }) {
  const n = row.node
  const target = nodeTarget(n)
  const off = row.misestimate !== null && row.misestimate.factor >= 10
  const conditions = Object.entries(n.conditions)
  return (
    <>
      <tr data-node={n.type} data-depth={row.depth} className="align-top">
        <td>
          <div style={{ paddingInlineStart: `${row.depth * 1.25}rem` }}>
            <button type="button" className="text-left" onClick={onToggle} aria-expanded={open}>
              <span className="text-fg-muted">{row.depth > 0 ? '└ ' : ''}</span>
              <span className="font-medium">{n.type}</span>
              {target !== '' && <span className="ms-1 font-mono text-xs text-fg-muted">{target}</span>}
            </button>
            {conditions.map(([label, text]) => (
              <div key={label} className="ps-4 font-mono text-xs text-fg-muted break-words">
                {label}: {text}
              </div>
            ))}
          </div>
        </td>
        {estimated && (
          <>
            <td className="text-right font-mono text-xs whitespace-nowrap">
              {n.cost === null ? '' : `${n.cost.startup.toFixed(2)}..${n.cost.total.toFixed(2)}`}
            </td>
            <td className="text-right font-mono text-xs">{fmtRows(n.rows)}</td>
          </>
        )}
        {ran && (
          <>
            <td className="text-right font-mono text-xs whitespace-nowrap">
              {fmtRows(row.actualRows)}
              {off && row.misestimate !== null && (
                <span className="ms-1">
                  <Mark
                    tone="warn"
                    // i18n-new: tooltip: the planner expected far fewer or far more rows than a plan step really gave
                    title={t('The estimate was far from what happened')}
                  >
                    {row.misestimate.direction === 'under' ? '↑' : '↓'}
                    {Math.round(row.misestimate.factor)}×
                  </Mark>
                </span>
              )}
            </td>
            <td className="text-right font-mono text-xs">{n.actual?.loops ?? ''}</td>
            <td className="text-right font-mono text-xs whitespace-nowrap">
              {formatMs(n.actual?.totalMs ?? null)}
            </td>
            <td className="min-w-36">
              {row.share !== null && (
                <div className="flex items-center gap-1">
                  <div className="h-2 w-20 overflow-hidden rounded-full bg-bg-subtle">
                    <div
                      className={`h-full ${row.share > 0.5 ? 'bg-error' : row.share > 0.2 ? 'bg-warning' : 'bg-accent'}`}
                      style={{ width: `${Math.round(row.share * 100)}%` }}
                    />
                  </div>
                  <span className="font-mono text-xs whitespace-nowrap">
                    {formatMs(Math.max(0, n.exclusiveMs ?? 0))}
                  </span>
                </div>
              )}
            </td>
          </>
        )}
      </tr>
      {open && (
        <tr data-node-details>
          <td colSpan={1 + (estimated ? 2 : 0) + (ran ? 4 : 0)}>
            <dl className="grid grid-cols-[max-content_1fr] gap-x-4 ps-6 font-mono text-xs">
              {Object.entries(n.details).map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="text-fg-muted">{k}</dt>
                  <dd className="break-words">{typeof v === 'string' ? v : JSON.stringify(v)}</dd>
                </div>
              ))}
            </dl>
          </td>
        </tr>
      )}
    </>
  )
}
