import type { AdvisorFinding, StatusChart } from '@bettermyadmin/engine-api/server'
import { Loading, MessageBox, NativeSelect, Table } from '@bettermyadmin/ui'
import { useQuery } from '@tanstack/react-query'
import {
  Chart,
  Colors,
  Legend,
  LineController,
  LineElement,
  LinearScale,
  PointElement,
  Tooltip,
} from 'chart.js'
import { useEffect, useRef, useState } from 'react'
import { adminApi, adminKey } from '../../../lib/engine/admin.ts'
import { t } from '../../../lib/i18n'
import { EngineErrorBox } from '../common.tsx'
import { Mark } from '../objects/forms.tsx'
import { type Reading, addReading, formatUnit, seriesOfChart } from './monitorSeries.ts'

Chart.register(LineController, LineElement, PointElement, LinearScale, Legend, Tooltip, Colors)

/**
 * The monitor of an engine-neutral server: the status snapshot read every few seconds, its
 * charts (`StatusPort.charts`) drawn from the readings kept since the page opened.
 */
export function StatusMonitor({ server }: { server: number }) {
  const [every, setEvery] = useState(5)
  const [readings, setReadings] = useState<Reading[]>([])
  const charts = useQuery({
    queryKey: adminKey(server, 'status-charts'),
    queryFn: () => adminApi.statusCharts(server),
    retry: false,
  })
  const snapshot = useQuery({
    queryKey: adminKey(server, 'status-monitor'),
    queryFn: () => adminApi.status(server),
    refetchInterval: every * 1000,
  })
  const at = snapshot.dataUpdatedAt
  const values = snapshot.data?.values
  useEffect(() => {
    if (values !== undefined && at > 0) setReadings((list) => addReading(list, { at, values }))
  }, [at, values])
  if (charts.isError) return <EngineErrorBox error={charts.error} />
  if (charts.isPending) return <Loading />
  return (
    <div className="space-y-3" data-testid="status-monitor" data-readings={readings.length}>
      {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
      <label className="flex items-center gap-1 text-[13px]">
        {t('Refresh rate')}
        <NativeSelect
          value={String(every)}
          onChange={(e) => setEvery(Number(e.target.value))}
          data-testid="monitor-every"
        >
          {[2, 5, 10, 30].map((s) => (
            <option key={s} value={s}>{`${s} s`}</option>
          ))}
        </NativeSelect>
      </label>
      {snapshot.isError && <EngineErrorBox error={snapshot.error} />}
      <div className="grid grid-cols-[repeat(auto-fill,minmax(22rem,1fr))] gap-4">
        {charts.data.map((c) => (
          <MonitorChart key={c.id} chart={c} readings={readings} />
        ))}
      </div>
    </div>
  )
}

function MonitorChart({ chart, readings }: { chart: StatusChart; readings: readonly Reading[] }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const drawn = useRef<Chart<'line', { x: number; y: number }[]> | null>(null)
  useEffect(() => {
    if (canvas.current === null) return
    const c = new Chart<'line', { x: number; y: number }[]>(canvas.current, {
      type: 'line',
      data: {
        datasets: chart.series.map((s) => ({ label: s.label, data: [], tension: 0.3, pointRadius: 0 })),
      },
      options: {
        animation: false,
        maintainAspectRatio: false,
        scales: {
          x: {
            type: 'linear',
            ticks: { maxTicksLimit: 5, callback: (v) => new Date(Number(v)).toLocaleTimeString() },
          },
          y: { beginAtZero: true, ticks: { callback: (v) => formatUnit(chart.unit, Number(v)) } },
        },
        plugins: {
          legend: { position: 'bottom', labels: { boxWidth: 10 } },
          tooltip: {
            callbacks: { label: (i) => `${i.dataset.label}: ${formatUnit(chart.unit, i.parsed.y ?? 0)}` },
          },
        },
      },
    })
    drawn.current = c
    return () => {
      c.destroy()
      drawn.current = null
    }
  }, [chart])
  const data = seriesOfChart(chart, readings)
  const last = data.map((d) => d.data[d.data.length - 1]?.y)
  useEffect(() => {
    const c = drawn.current
    if (c === null) return
    data.forEach((d, i) => {
      const set = c.data.datasets[i]
      if (set !== undefined) set.data = d.data
    })
    c.update('none')
  })
  return (
    <figure className="rounded-(--radius) border border-border p-2" data-chart={chart.id}>
      <figcaption className="flex flex-wrap items-baseline gap-2 text-[13px] font-medium">
        {chart.label}
        <span className="ms-auto font-mono text-xs font-normal text-fg-muted" data-testid="monitor-last">
          {last.map((v) => (v === undefined ? '–' : formatUnit(chart.unit, v))).join(' · ')}
        </span>
      </figcaption>
      <div className="h-44">
        <canvas ref={canvas} />
      </div>
    </figure>
  )
}

const TONE = { critical: 'bad', warning: 'warn', info: 'neutral' } as const

/** The advisor's findings (`StatusPort.advise`), the most severe first. */
export function StatusAdvisor({ server }: { server: number }) {
  const findings = useQuery({
    queryKey: adminKey(server, 'status-advisor'),
    queryFn: () => adminApi.advisor(server),
  })
  if (findings.isPending) return <Loading />
  if (findings.isError) return <EngineErrorBox error={findings.error} />
  if (findings.data.length === 0) {
    return (
      <MessageBox type="success">
        {/* i18n-new: the advisor found nothing to recommend */}
        {t('The advisor found nothing to recommend.')}
      </MessageBox>
    )
  }
  return (
    <Table zebra data-testid="status-advisor">
      <thead>
        <tr>
          <th>{t('Issue:').replace(/\s*[:：]\s*$/, '')}</th>
          <th>{t('Value')}</th>
          <th>{t('Justification:').replace(/\s*[:：]\s*$/, '')}</th>
          <th>{t('Recommendation:').replace(/\s*[:：]\s*$/, '')}</th>
        </tr>
      </thead>
      <tbody>
        {findings.data.map((f: AdvisorFinding) => (
          <tr key={f.id} data-rule={f.id} data-severity={f.severity}>
            <td>
              <div className="flex flex-col items-start gap-1">
                <Mark tone={TONE[f.severity]}>{f.severity}</Mark>
                <span className="font-medium">{f.label}</span>
              </div>
            </td>
            <td className="font-mono text-[13px]">{f.value}</td>
            <td className="text-[13px]">{f.justification}</td>
            <td className="text-[13px]">
              {f.recommendation}
              {f.settings !== undefined && f.settings.length > 0 && (
                <div className="mt-1 font-mono text-xs text-fg-muted">{f.settings.join(', ')}</div>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </Table>
  )
}
