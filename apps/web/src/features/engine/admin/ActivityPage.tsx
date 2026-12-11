import type { Cell, ColumnMeta } from '@bettermyadmin/engine-api'
import {
  Button,
  Loading,
  NativeCheckbox,
  NativeSelect,
  PageHeader,
  PmaIcon,
  Table,
  showMessage,
  useConfirm,
} from '@bettermyadmin/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { adminApi, adminKey } from '../../../lib/engine/admin.ts'
import { capsOf } from '../../../lib/engine/caps.ts'
import { t } from '../../../lib/i18n'
import { useServerScope } from '../../shell/scope.ts'
import { EngineErrorBox } from '../common.tsx'
import { CellTable, CellText, Mark, Pills, cellDisplay, isEmptyList } from '../objects/forms.tsx'

const INTERVALS = [0, 2, 5, 15, 60] as const

/** How a session's state reads at a glance, when the table has a column of that name. */
function stateTone(state: string): 'good' | 'warn' | 'bad' | 'neutral' {
  if (state === 'active') return 'good'
  if (state.startsWith('idle in transaction')) return 'warn'
  if (state === 'disabled' || state.includes('aborted')) return 'bad'
  return 'neutral'
}

/**
 * What runs on the server: its sessions with what they do and wait for, and the locks. A session
 * can be asked to stop its statement, or be ended; both ask first and name the session.
 */
export default function ActivityPage({ server }: { server: number }) {
  const scope = useServerScope(server)
  const caps = capsOf(scope.data)
  const [part, setPart] = useState<'sessions' | 'locks'>('sessions')
  const [every, setEvery] = useState<number>(0)
  const [full, setFull] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const qc = useQueryClient()
  const confirm = useConfirm()
  const sessions = useQuery({
    queryKey: adminKey(server, 'activity'),
    queryFn: () => adminApi.activity(server),
    refetchInterval: every === 0 ? false : every * 1000,
  })
  const locks = useQuery({
    queryKey: adminKey(server, 'locks'),
    queryFn: () => adminApi.locks(server),
    enabled: part === 'locks',
    refetchInterval: every === 0 ? false : every * 1000,
  })
  const d = sessions.data
  const columns = (d?.columns ?? []) as ColumnMeta[]
  const at = (name: string) => columns.findIndex((c) => c.name === name)
  const stateAt = at('state')
  const blockedAt = at('blocked_by')
  const queryAt = at('query')

  const signal = async (what: 'cancel' | 'terminate', row: readonly Cell[]) => {
    if (d === undefined) return
    const id = cellDisplay(row[d.idColumn]).text
    const facts = columns
      .map((c, i) => ({ c, v: row[i] }))
      .filter(
        ({ c, v }, i) =>
          i !== d.idColumn &&
          i !== queryAt &&
          v !== null &&
          ['database', 'role', 'application', 'client'].includes(c.name),
      )
      .map(({ c, v }) => `${c.name} ${cellDisplay(v).text}`)
      .join(', ')
    const who = facts === '' ? id : `${id} (${facts})`
    const ok = await confirm({
      question:
        what === 'cancel'
          ? // i18n-new: confirmation before a running statement of another session is stopped; %s is the session's id and who it is
            t('Cancel the statement session %s is running?').replace('%s', who)
          : // i18n-new: confirmation before a session is disconnected; %s is the session's id and who it is
            t('End session %s? Its open transaction is rolled back.').replace('%s', who),
      destructive: what === 'terminate',
    })
    if (!ok) return
    setError(null)
    try {
      await adminApi.signal(server, what, id)
      showMessage(
        what === 'cancel'
          ? // i18n-new: a session was asked to stop its statement
            t('The session was asked to cancel its statement.')
          : // i18n-new: a session was disconnected
            t('The session was ended.'),
        null,
        'success',
      )
      void qc.invalidateQueries({ queryKey: adminKey(server, 'activity') })
    } catch (e) {
      setError(e)
    }
  }

  return (
    <div className="space-y-3" data-testid="engine-activity">
      <PageHeader>
        <PmaIcon name="s_process" /> {/* i18n-new: heading of the page of running sessions */}
        {t('Activity')}
      </PageHeader>
      <div className="flex flex-wrap items-center gap-3">
        <Pills
          testId="activity-parts"
          value={part}
          onChange={setPart}
          items={[
            // i18n-new: the connections to the server and what each is doing
            { key: 'sessions' as const, label: t('Sessions') },
            ...(d?.can.locks === true
              ? [
                  {
                    key: 'locks' as const,
                    label:
                      /* i18n-new: part of the activity page: the locks sessions hold and wait for */ t(
                        'Locks',
                      ),
                  },
                ]
              : []),
          ]}
        />
        {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
        <label className="ms-auto flex items-center gap-1 text-[13px]">
          {t('Refresh rate')}
          <NativeSelect
            value={String(every)}
            onChange={(e) => setEvery(Number(e.target.value))}
            data-testid="activity-refresh"
          >
            {INTERVALS.map((s) => (
              <option key={s} value={s}>
                {/* i18n-new: the page is not reloaded on its own */}
                {s === 0 ? t('Off') : s < 60 ? `${s} s` : `${s / 60} min`}
              </option>
            ))}
          </NativeSelect>
        </label>
        {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
        <label className="flex items-center gap-1 text-[13px]">
          <NativeCheckbox checked={full} onChange={(e) => setFull(e.target.checked)} />
          {t('Show full queries')}
        </label>
        <Button
          size="sm"
          onClick={() => void (part === 'locks' ? locks.refetch() : sessions.refetch())}
          data-testid="activity-reload"
        >
          {t('Refresh')}
        </Button>
      </div>
      {error !== null && <EngineErrorBox error={error} />}
      {part === 'sessions' &&
        (sessions.isPending ? (
          <Loading />
        ) : sessions.isError ? (
          <EngineErrorBox error={sessions.error} />
        ) : (
          <div className="max-w-full overflow-x-auto">
            <Table zebra data-testid="activity-sessions">
              <thead>
                <tr>
                  {(d?.can.cancel === true || d?.can.terminate === true) && <th />}
                  {columns.map((c) => (
                    <th key={c.name} className="whitespace-nowrap">
                      {c.name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {(d?.rows ?? []).map((row) => {
                  const id = cellDisplay(row[d?.idColumn ?? 0]).text
                  const blockedBy = blockedAt >= 0 ? cellDisplay(row[blockedAt]) : null
                  const blocked =
                    blockedBy !== null &&
                    !blockedBy.isNull &&
                    blockedBy.text !== '' &&
                    !isEmptyList(blockedBy.text)
                  // a row without a state is a process of the server itself, not a session to signal
                  const session = stateAt < 0 || row[stateAt] !== null
                  return (
                    <tr key={id} data-session={id} className={blocked ? 'bg-warning/10' : ''}>
                      {(d?.can.cancel === true || d?.can.terminate === true) && (
                        <td className="whitespace-nowrap">
                          {session && d.can.cancel && caps.has('activity.cancel') && (
                            <Button
                              size="sm"
                              variant="link"
                              onClick={() => void signal('cancel', row)}
                              data-action="cancel"
                            >
                              {/* i18n-new: stops the statement a session is running, keeping the session */}
                              {t('Cancel query')}
                            </Button>
                          )}{' '}
                          {session && d.can.terminate && caps.has('activity.terminate') && (
                            <Button
                              size="sm"
                              variant="link"
                              className="text-error"
                              onClick={() => void signal('terminate', row)}
                              data-action="terminate"
                            >
                              {t('Kill')}
                            </Button>
                          )}
                        </td>
                      )}
                      {row.map((cell, i) => (
                        <td
                          // biome-ignore lint/suspicious/noArrayIndexKey: cells are positional
                          key={i}
                          data-column={columns[i]?.name}
                          className={
                            // cut short the statement stays on one line, so every row is as tall
                            // as the next; in full it wraps and keeps its line breaks
                            i !== queryAt
                              ? 'whitespace-nowrap'
                              : full
                                ? 'min-w-64 max-w-[36rem] font-mono text-xs break-words whitespace-pre-wrap'
                                : 'whitespace-nowrap font-mono text-xs'
                          }
                        >
                          {i === stateAt && cell !== null ? (
                            <Mark tone={stateTone(cellDisplay(cell).text)}>{cellDisplay(cell).text}</Mark>
                          ) : i === blockedAt && blocked ? (
                            <Mark tone="warn">{cellDisplay(cell).text}</Mark>
                          ) : cell === null ? (
                            ''
                          ) : (
                            <CellText
                              cell={cell}
                              max={i === queryAt && !full ? 90 : 4000}
                              oneLine={i === queryAt && !full}
                            />
                          )}
                        </td>
                      ))}
                    </tr>
                  )
                })}
              </tbody>
            </Table>
          </div>
        ))}
      {part === 'locks' &&
        (locks.isPending ? (
          <Loading />
        ) : locks.isError ? (
          <EngineErrorBox error={locks.error} />
        ) : (
          <CellTable columns={locks.data.columns} rows={locks.data.rows} testId="activity-locks" />
        ))}
    </div>
  )
}
