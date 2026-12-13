import { Loading, NativeSelect, PageHeader, PmaIcon, Table } from '@bettermyadmin/ui'
import { useQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { adminApi, adminKey } from '../../../lib/engine/admin.ts'
import { capsOf } from '../../../lib/engine/caps.ts'
import { t } from '../../../lib/i18n'
import { useServerScope } from '../../shell/scope.ts'
import { EngineErrorBox } from '../common.tsx'
import { CellTable, Pills, Section } from '../objects/forms.tsx'
import { readableValue } from '../readable.ts'
import { StatusAdvisor, StatusMonitor } from './StatusMonitor.tsx'

/** The values of a snapshot by the part of their name before the first dot ('server.backends'). */
export function groupStatus(
  values: Readonly<Record<string, string>>,
): { group: string; rows: [string, string][] }[] {
  const groups = new Map<string, [string, string][]>()
  for (const [key, value] of Object.entries(values)) {
    const dot = key.indexOf('.')
    const group = dot < 0 ? '' : key.slice(0, dot)
    const list = groups.get(group) ?? []
    list.push([dot < 0 ? key : key.slice(dot + 1), value])
    groups.set(group, list)
  }
  return [...groups].map(([group, rows]) => ({ group, rows }))
}

/** A number the way a person reads it; anything else as it is. */
export function prettyValue(v: string): string {
  return /^-?\d{5,}$/.test(v) ? Number(v).toLocaleString('en-US') : v
}

/**
 * The state of the server: its counters as tables by area, one row per database, and the
 * statements that cost most where the server collects them.
 */
export default function StatusPage({ server }: { server: number }) {
  const root = useMemo(() => ({ server, path: [] }), [server])
  const scope = useServerScope(server)
  const caps = capsOf(scope.data)
  const [part, setPart] = useState<'server' | 'databases' | 'statements' | 'monitor' | 'advisor'>('server')
  const [orderBy, setOrderBy] = useState('')
  const [every, setEvery] = useState(0)
  const refetchInterval = every === 0 ? (false as const) : every * 1000
  const snapshot = useQuery({
    queryKey: adminKey(server, 'status'),
    queryFn: () => adminApi.status(server),
    enabled: part === 'server',
    refetchInterval,
  })
  const databases = useQuery({
    queryKey: adminKey(server, 'status-databases'),
    queryFn: () => adminApi.statusDatabases(server),
    enabled: part === 'databases',
    refetchInterval,
  })
  const statements = useQuery({
    queryKey: adminKey(server, 'status-statements', orderBy),
    queryFn: () => adminApi.topStatements(root, orderBy === '' ? undefined : orderBy, 50),
    enabled: part === 'statements',
  })
  const groups = useMemo(() => groupStatus(snapshot.data?.values ?? {}), [snapshot.data])
  const head = groups[0]
  return (
    <div className="space-y-3" data-testid="engine-status">
      <PageHeader>
        <PmaIcon name="s_status" /> {t('Status')}
      </PageHeader>
      <div className="flex flex-wrap items-center gap-3">
        <Pills
          testId="status-parts"
          value={part}
          onChange={setPart}
          items={[
            { key: 'server' as const, label: t('Server') },
            { key: 'databases' as const, label: t('Databases') },
            { key: 'monitor' as const, label: t('Monitor') },
            ...(caps.has('status.advisor') ? [{ key: 'advisor' as const, label: t('Advisor') }] : []),
            ...(caps.has('status.statements')
              ? // i18n-new: the statements that used most time on the server
                [{ key: 'statements' as const, label: t('Top statements') }]
              : []),
          ]}
        />
        {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
        <label
          className={`ms-auto flex items-center gap-1 text-[13px] ${part === 'monitor' || part === 'advisor' ? 'hidden' : ''}`}
        >
          {t('Refresh rate')}
          <NativeSelect value={String(every)} onChange={(e) => setEvery(Number(e.target.value))}>
            {[0, 5, 15, 60].map((s) => (
              <option key={s} value={s}>
                {s === 0
                  ? /* i18n-new: no automatic refresh */ t('Off')
                  : s < 60
                    ? `${s} s`
                    : `${s / 60} min`}
              </option>
            ))}
          </NativeSelect>
        </label>
      </div>
      {part === 'server' &&
        (snapshot.isPending ? (
          <Loading />
        ) : snapshot.isError ? (
          <EngineErrorBox error={snapshot.error} />
        ) : (
          <div className="space-y-4">
            {head !== undefined && (
              <div
                className="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-2"
                data-testid="status-tiles"
              >
                {snapshot.data.startedAt !== null && (
                  // i18n-new: label of the time the database server was started
                  <Tile name={t('Started')} value={snapshot.data.startedAt.replace('T', ' ').slice(0, 19)} />
                )}
                {head.rows.map(([name, value]) => (
                  <Tile
                    key={name}
                    name={name.replaceAll('_', ' ')}
                    value={readableValue(name, value) ?? prettyValue(value)}
                  />
                ))}
              </div>
            )}
            <div className="flex flex-wrap items-start gap-6">
              {groups.slice(1).map((g) => (
                <Section key={g.group} title={g.group} testId={`status-group-${g.group}`}>
                  <Table zebra>
                    <tbody>
                      {g.rows.map(([name, value]) => (
                        <tr key={name}>
                          <th scope="row" className="font-mono text-[13px] font-normal">
                            {name}
                          </th>
                          <td className="text-right font-mono text-[13px]">{prettyValue(value)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </Table>
                </Section>
              ))}
            </div>
          </div>
        ))}
      {part === 'monitor' && <StatusMonitor server={server} />}
      {part === 'advisor' && <StatusAdvisor server={server} />}
      {part === 'databases' &&
        (databases.isPending ? (
          <Loading />
        ) : databases.isError ? (
          <EngineErrorBox error={databases.error} />
        ) : (
          <CellTable columns={databases.data.columns} rows={databases.data.rows} testId="status-databases" />
        ))}
      {part === 'statements' &&
        (statements.isPending ? (
          <Loading />
        ) : statements.isError ? (
          <EngineErrorBox error={statements.error} />
        ) : statements.data.table === null ? (
          <p className="text-[13px] text-fg-muted" data-testid="status-statements-none">
            {/* i18n-new: the server keeps no statistics of statements (PostgreSQL: pg_stat_statements is not installed) */}
            {t('This server does not collect statement statistics.')}
          </p>
        ) : (
          <div className="space-y-2">
            {statements.data.orders.length > 0 && (
              // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
              <label className="flex items-center gap-1 text-[13px]">
                {/* i18n-new: label of the order of the top statements */ t('Sort by:')}
                <NativeSelect
                  value={orderBy === '' ? statements.data.orders[0] : orderBy}
                  onChange={(e) => setOrderBy(e.target.value)}
                  data-testid="status-statements-order"
                >
                  {statements.data.orders.map((o) => (
                    <option key={o} value={o}>
                      {o}
                    </option>
                  ))}
                </NativeSelect>
              </label>
            )}
            <CellTable
              columns={statements.data.table.columns}
              rows={statements.data.table.rows}
              testId="status-statements"
            />
          </div>
        ))}
    </div>
  )
}

function Tile({ name, value }: { name: string; value: string }) {
  return (
    <div className="rounded-(--radius) border border-border bg-bg-subtle px-3 py-2" data-tile={name}>
      <div className="text-xs text-fg-muted">{name}</div>
      <div className="truncate text-lg font-medium" title={value}>
        {value}
      </div>
    </div>
  )
}
