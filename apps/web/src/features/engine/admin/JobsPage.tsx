import type { EngineJobsResponse } from '@bettermyadmin/contracts'
import type { ObjectRef } from '@bettermyadmin/engine-api'
import {
  Button,
  Input,
  Loading,
  MessageBox,
  Modal,
  NativeCheckbox,
  NativeSelect,
  PageHeader,
  PmaIcon,
  Table,
} from '@bettermyadmin/ui'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { adminApi, adminKey, statementsText } from '../../../lib/engine/admin.ts'
import { t } from '../../../lib/i18n'
import { EngineErrorBox } from '../common.tsx'
import { parsePlan } from '../designer/plan.ts'
import { ChangeDialog, Mark, Section, useChangeDialog } from '../objects/forms.tsx'
import { JobDetailPanel, NewJob, StepJobActions } from './StepJobs.tsx'

type Job = EngineJobsResponse['jobs'][number]

const PAGE = 25
/** What the server shows of a hidden password: such a command is not offered for editing. */
const HIDDEN = '********'

function statusTone(status: string): 'good' | 'warn' | 'bad' | 'neutral' {
  if (status === 'succeeded') return 'good'
  if (status === 'failed') return 'bad'
  if (status === 'running' || status === 'starting') return 'warn'
  return 'neutral'
}

/**
 * The jobs the server runs on a schedule (PostgreSQL: pg_cron), at the server or in the database
 * that holds them: the jobs with their schedule and command, their run history page by page, and
 * scheduling, changing and removing a job, each shown as its statement first.
 */
export default function JobsPage({ scope }: { scope: ObjectRef }) {
  const server = scope.server
  const qc = useQueryClient()
  const dialog = useChangeDialog()
  const [editing, setEditing] = useState<Job | 'new' | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [job, setJob] = useState('')
  const [offset, setOffset] = useState(0)
  const jobs = useQuery({ queryKey: adminKey(server, 'jobs', scope), queryFn: () => adminApi.jobs(scope) })
  const runs = useQuery({
    queryKey: adminKey(server, 'job-runs', scope, job, offset),
    queryFn: () => adminApi.jobRuns(scope, { ...(job !== '' ? { job } : {}), offset, limit: PAGE }),
    placeholderData: keepPreviousData,
  })
  const kinds = new Set(jobs.data?.changeKinds ?? [])
  // jobs of steps and schedules (SQL Server Agent), or one schedule and one command (pg_cron)
  const steps = jobs.data?.model === 'steps'

  const run = (title: string, change: object, destructive = false, done?: () => void) =>
    dialog.ask({
      title,
      destructive,
      preview: async () => {
        const r = await adminApi.previewJobChange(scope, change)
        return { sql: statementsText(r), plan: parsePlan(r.statements) }
      },
      apply: async () => {
        await adminApi.applyJobChange(scope, change)
        void qc.invalidateQueries({ queryKey: adminKey(server, 'jobs') })
        void qc.invalidateQueries({ queryKey: adminKey(server, 'job-runs') })
        done?.()
      },
    })

  return (
    <div className="space-y-5" data-testid="engine-jobs">
      <PageHeader>
        {/* i18n-new: heading of the page of the jobs the server runs on a schedule (pg_cron) */}
        <PmaIcon name="b_events" /> {t('Jobs')}
      </PageHeader>
      {jobs.isPending ? (
        <Loading />
      ) : jobs.isError ? (
        <EngineErrorBox error={jobs.error} />
      ) : (
        <>
          <div className="flex items-center gap-3">
            <p className="text-[13px] text-fg-muted">
              {/* i18n-new: explanation under the heading of the jobs page */}
              {t('Commands the server runs on a schedule. A password in a command is never shown.')}
            </p>
            {steps && kinds.has('create-job') && (
              <Button
                size="sm"
                variant="primary"
                className="ms-auto"
                onClick={() => setEditing('new')}
                data-testid="jobs-create"
              >
                {/* i18n-new: opens the form that makes a job of steps (SQL Server Agent) */ t('New job')}
              </Button>
            )}
            {!steps && kinds.has('schedule') && (
              <Button
                size="sm"
                variant="primary"
                className="ms-auto"
                onClick={() => setEditing('new')}
                data-testid="jobs-schedule"
              >
                {/* i18n-new: opens the form that adds a scheduled job */ t('Schedule a job')}
              </Button>
            )}
          </div>
          {jobs.data.notice !== undefined && (
            <MessageBox type="notice">
              <span data-testid="jobs-notice">{jobs.data.notice}</span>
            </MessageBox>
          )}
          {dialog.previewError !== null && editing === null && <EngineErrorBox error={dialog.previewError} />}
          <div className="max-w-full overflow-x-auto">
            <Table zebra data-testid="jobs-table">
              <thead>
                <tr>
                  {/* i18n-new: column of the jobs list: the number of a job */}
                  <th>{t('Job')}</th>
                  <th>{t('Name')}</th>
                  {/* i18n-new: column of the jobs list: when a job runs (cron syntax) */}
                  <th>{t('Schedule')}</th>
                  {/* i18n-new: column of the jobs list: what a job runs */}
                  <th>{t('Command')}</th>
                  <th>{t('Database')}</th>
                  <th>{t('User')}</th>
                  {/* i18n-new: column of the jobs list: whether a job runs on its schedule */}
                  <th>{t('Active')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {jobs.data.jobs.map((j) => (
                  <tr key={j.id} data-job={j.name ?? j.id}>
                    <td>{j.id}</td>
                    <td>{j.name ?? ''}</td>
                    <td className="font-mono text-xs whitespace-nowrap">{j.schedule}</td>
                    <td className="max-w-[28rem] font-mono text-xs break-words">{j.command}</td>
                    <td>{j.database}</td>
                    <td>{j.user}</td>
                    <td data-active={j.active}>
                      {j.active ? <Mark tone="good">{t('Yes')}</Mark> : <Mark tone="neutral">{t('No')}</Mark>}
                    </td>
                    <td className="whitespace-nowrap">
                      <Button
                        size="sm"
                        variant="link"
                        onClick={() => {
                          setJob(j.id)
                          setOffset(0)
                        }}
                        data-action="runs"
                      >
                        {/* i18n-new: shows the run history of one job */ t('Runs')}
                      </Button>
                      {steps && (
                        <StepJobActions job={j} kinds={kinds} run={run} onOpen={() => setOpen(j.id)} />
                      )}
                      {!steps && kinds.has('alter') && (
                        <Button size="sm" variant="link" onClick={() => setEditing(j)} data-action="edit">
                          {t('Edit')}
                        </Button>
                      )}
                      {!steps && kinds.has('unschedule') && (
                        <Button
                          size="sm"
                          variant="link"
                          className="text-error"
                          data-action="unschedule"
                          onClick={() =>
                            void run(
                              // i18n-new: title of the confirmation of removing a scheduled job; %s is its name or number
                              t('Unschedule %s').replace('%s', j.name ?? j.id),
                              { kind: 'unschedule', id: j.id },
                              true,
                            )
                          }
                        >
                          {/* i18n-new: removes a scheduled job */ t('Unschedule')}
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
                {jobs.data.jobs.length === 0 && (
                  <tr>
                    <td colSpan={8} className="text-fg-muted">
                      {/* i18n-new: an empty list */ t('None.')}
                    </td>
                  </tr>
                )}
              </tbody>
            </Table>
          </div>
        </>
      )}

      {steps && open !== null && (
        <JobDetailPanel
          key={open}
          scope={scope}
          id={open}
          kinds={kinds}
          run={run}
          onClose={() => setOpen(null)}
        />
      )}

      <Section
        // i18n-new: heading of the run history of scheduled jobs
        title={t('Run history')}
        testId="jobs-runs"
        actions={
          // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
          <label className="flex items-center gap-2 text-[13px]">
            {/* i18n-new: filter of the run history by job */ t('Job')}
            <NativeSelect
              value={job}
              onChange={(e) => {
                setJob(e.target.value)
                setOffset(0)
              }}
              data-testid="jobs-runs-job"
            >
              {/* i18n-new: the run history shows the runs of every job */}
              <option value="">{t('Every job')}</option>
              {(jobs.data?.jobs ?? []).map((j) => (
                <option key={j.id} value={j.id}>
                  {j.name ?? j.id}
                </option>
              ))}
            </NativeSelect>
          </label>
        }
      >
        {runs.isPending ? (
          <Loading />
        ) : runs.isError ? (
          <EngineErrorBox error={runs.error} />
        ) : (
          <>
            <div className="max-w-full overflow-x-auto">
              <Table zebra data-testid="jobs-runs-table" data-total={runs.data.total}>
                <thead>
                  <tr>
                    {/* i18n-new: column of the run history: the number of a run */}
                    <th>{t('Run')}</th>
                    {/* i18n-new: column of the run history: the job of a run */}
                    <th>{t('Job')}</th>
                    <th>{t('Status')}</th>
                    {/* i18n-new: column of the run history: when a run began */}
                    <th>{t('Started')}</th>
                    {/* i18n-new: column of the run history: when a run ended */}
                    <th>{t('Ended')}</th>
                    {/* i18n-new: column of the run history: what the server answered */}
                    <th>{t('Message')}</th>
                  </tr>
                </thead>
                <tbody>
                  {runs.data.runs.map((r) => (
                    <tr key={r.run} data-run={r.run} data-status={r.status}>
                      <td>{r.run}</td>
                      <td>{r.job}</td>
                      <td>
                        <Mark tone={statusTone(r.status)}>{r.status}</Mark>
                      </td>
                      <td className="whitespace-nowrap">{r.start ?? ''}</td>
                      <td className="whitespace-nowrap">{r.end ?? ''}</td>
                      <td className="max-w-[28rem] font-mono text-xs break-words">{r.message ?? ''}</td>
                    </tr>
                  ))}
                  {runs.data.runs.length === 0 && (
                    <tr>
                      <td colSpan={6} className="text-fg-muted">
                        {/* i18n-new: an empty list */ t('None.')}
                      </td>
                    </tr>
                  )}
                </tbody>
              </Table>
            </div>
            <div className="flex items-center gap-2 text-[13px]">
              <Button
                size="sm"
                disabled={offset === 0}
                onClick={() => setOffset(Math.max(0, offset - PAGE))}
                data-testid="jobs-runs-newer"
              >
                {/* i18n-new: pages the run history towards the newest runs */ t('Newer')}
              </Button>
              <Button
                size="sm"
                disabled={offset + PAGE >= runs.data.total}
                onClick={() => setOffset(offset + PAGE)}
                data-testid="jobs-runs-older"
              >
                {/* i18n-new: pages the run history towards the oldest runs */ t('Older')}
              </Button>
              <span className="text-fg-muted">
                {/* i18n-new: the place in the run history; %1$s to %2$s of %3$s runs */}
                {t('%1$s to %2$s of %3$s')
                  .replace('%1$s', String(runs.data.total === 0 ? 0 : offset + 1))
                  .replace('%2$s', String(offset + runs.data.runs.length))
                  .replace('%3$s', String(runs.data.total))}
              </span>
            </div>
          </>
        )}
      </Section>

      {editing !== null && steps && (
        <NewJob
          error={dialog.previewError}
          hidden={dialog.change !== null}
          onClose={() => {
            setEditing(null)
            dialog.clearError()
          }}
          onSubmit={(title, change) => void run(title, change, false, () => setEditing(null))}
        />
      )}
      {editing !== null && !steps && (
        <JobEditor
          job={editing === 'new' ? null : editing}
          error={dialog.previewError}
          hidden={dialog.change !== null}
          onClose={() => {
            setEditing(null)
            dialog.clearError()
          }}
          onSubmit={(title, change) => void run(title, change, false, () => setEditing(null))}
        />
      )}
      <ChangeDialog server={server} change={dialog.change} onClose={dialog.close} />
    </div>
  )
}

function JobEditor({
  job,
  error,
  hidden,
  onClose,
  onSubmit,
}: {
  job: Job | null
  error: unknown
  hidden: boolean
  onClose: () => void
  onSubmit: (title: string, change: Record<string, unknown>) => void
}) {
  // a command shown with a hidden password is not the stored one: it is left as it is unless retyped
  const masked = job?.command.includes(HIDDEN) === true
  const [form, setForm] = useState({
    name: job?.name ?? '',
    schedule: job?.schedule ?? '',
    command: job === null || masked ? '' : job.command,
    database: job?.database ?? '',
    user: job?.user ?? '',
    active: job?.active ?? true,
  })
  const set = (k: keyof typeof form, v: string | boolean) => setForm({ ...form, [k]: v })
  const change = (): Record<string, unknown> => {
    if (job === null) {
      return {
        kind: 'schedule',
        name: form.name,
        schedule: form.schedule,
        command: form.command,
        ...(form.database !== '' ? { database: form.database } : {}),
        ...(form.user !== '' ? { user: form.user } : {}),
        ...(form.active ? {} : { active: false }),
      }
    }
    return {
      kind: 'alter',
      id: job.id,
      ...(form.schedule !== job.schedule ? { schedule: form.schedule } : {}),
      ...(form.command !== '' && form.command !== job.command ? { command: form.command } : {}),
      ...(form.database !== job.database ? { database: form.database } : {}),
      ...(form.user !== job.user ? { user: form.user } : {}),
      ...(form.active !== job.active ? { active: form.active } : {}),
    }
  }
  const ready =
    job === null
      ? form.name.trim() !== '' && form.schedule.trim() !== '' && form.command.trim() !== ''
      : Object.keys(change()).length > 2
  const title =
    job === null
      ? /* i18n-new: opens the form that adds a scheduled job */ t('Schedule a job')
      : // i18n-new: title of the form that changes a scheduled job; %s is its name or number
        t('Edit job %s').replace('%s', job.name ?? job.id)
  const field = (k: 'name' | 'schedule' | 'database' | 'user', label: string, placeholder = '') => (
    // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
    <label className="flex flex-col gap-0.5">
      {label}
      <Input
        value={form[k]}
        placeholder={placeholder}
        disabled={k === 'name' && job !== null}
        onChange={(e) => set(k, e.target.value)}
        data-testid={`job-${k}`}
      />
    </label>
  )
  return (
    <Modal
      open={!hidden}
      onClose={onClose}
      title={title}
      closeLabel={t('Close')}
      footer={
        <>
          <Button onClick={onClose}>{t('Cancel')}</Button>
          <Button
            variant="primary"
            disabled={!ready}
            data-testid="job-submit"
            onClick={() => onSubmit(title, change())}
          >
            {t('Preview SQL')}
          </Button>
        </>
      }
    >
      <div className="space-y-2 text-[13px]" data-testid="job-editor">
        {field('name', t('Name'))}
        {field(
          'schedule',
          // i18n-new: when a job runs (cron syntax)
          t('Schedule'),
          // i18n-new: placeholder of the schedule of a job: cron syntax, or an interval in seconds
          t('*/5 * * * *  or  30 seconds'),
        )}
        <label className="flex flex-col gap-0.5">
          {t('Command')}
          <textarea
            className="min-h-24 rounded-(--radius) border border-border bg-bg p-1 font-mono text-xs"
            value={form.command}
            placeholder={
              masked
                ? // i18n-new: placeholder of the command of a job whose stored command holds a hidden password
                  t('Unchanged: the stored command holds a password. Type a new command to replace it.')
                : ''
            }
            onChange={(e) => set('command', e.target.value)}
            data-testid="job-command"
          />
        </label>
        {field(
          'database',
          t('Database'),
          // i18n-new: placeholder of the database of a job: empty runs it in the database of the job list
          t('this database'),
        )}
        {field(
          'user',
          t('User'),
          // i18n-new: placeholder of the user of a job: empty runs it as the account signed in
          t('you'),
        )}
        {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
        <label className="flex items-center gap-1">
          <NativeCheckbox
            checked={form.active}
            onChange={(e) => set('active', e.target.checked)}
            data-testid="job-active"
          />
          {/* i18n-new: a job runs on its schedule (unchecked: it is kept but does not run) */ t('Active')}
        </label>
        {error !== null && <EngineErrorBox error={error} />}
      </div>
    </Modal>
  )
}
