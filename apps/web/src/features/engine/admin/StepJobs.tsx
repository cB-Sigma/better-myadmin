import type { EngineJobDetail, EngineJobsResponse } from '@bettermyadmin/contracts'
import type { ObjectRef } from '@bettermyadmin/engine-api'
import { Button, Input, Loading, Modal, NativeCheckbox, NativeSelect, Table } from '@bettermyadmin/ui'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { adminApi, adminKey } from '../../../lib/engine/admin.ts'
import { t } from '../../../lib/i18n'
import { EngineErrorBox } from '../common.tsx'
import { Mark, Section } from '../objects/forms.tsx'

type Job = EngineJobsResponse['jobs'][number]
type Run = (title: string, change: object, destructive?: boolean, done?: () => void) => unknown

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
type Weekday = (typeof WEEKDAYS)[number]
const WEEKDAY_LABEL: Record<Weekday, string> = {
  sun: 'Sunday',
  mon: 'Monday',
  tue: 'Tuesday',
  wed: 'Wednesday',
  thu: 'Thursday',
  fri: 'Friday',
  sat: 'Saturday',
}

/** A schedule as the form holds it; `none` is a job without a schedule (it is started by hand). */
export interface ScheduleForm {
  every: 'none' | 'once' | 'day' | 'week' | 'month' | 'start' | 'idle'
  name: string
  interval: string
  weekdays: Weekday[]
  day: string
  at: string
  date: string
  repeat: boolean
  unit: 'second' | 'minute' | 'hour'
  each: string
  until: string
}
export const NEW_SCHEDULE: ScheduleForm = {
  every: 'day',
  name: '',
  interval: '1',
  weekdays: ['mon'],
  day: '1',
  at: '02:00',
  date: '',
  repeat: false,
  unit: 'minute',
  each: '15',
  until: '',
}

/** The neutral schedule (`JobScheduleSpec`) of the form; null without a schedule. */
export function scheduleSpec(f: ScheduleForm): Record<string, unknown> | null {
  if (f.every === 'none') return null
  if (f.every === 'start' || f.every === 'idle') return { every: f.every }
  const n = Number(f.interval) || 1
  return {
    every: f.every,
    ...(f.every === 'day' || f.every === 'week' || f.every === 'month' ? { interval: n } : {}),
    ...(f.every === 'week' ? { weekdays: f.weekdays } : {}),
    ...(f.every === 'month' ? { day: Number(f.day) || 1 } : {}),
    ...(f.at !== '' ? { at: f.at } : {}),
    ...(f.date !== '' ? { date: f.date } : {}),
    ...(f.repeat
      ? {
          repeat: { unit: f.unit, every: Number(f.each) || 1, ...(f.until !== '' ? { until: f.until } : {}) },
        }
      : {}),
  }
}

function ScheduleFields({ form, set }: { form: ScheduleForm; set: (f: ScheduleForm) => void }) {
  const calendar =
    form.every === 'once' || form.every === 'day' || form.every === 'week' || form.every === 'month'
  return (
    <div className="space-y-2" data-testid="job-schedule-fields">
      {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
      <label className="flex items-center gap-2">
        {/* i18n-new: how often a job runs */ t('Runs')}
        <NativeSelect
          value={form.every}
          onChange={(e) => set({ ...form, every: e.target.value as ScheduleForm['every'] })}
          data-testid="job-schedule-every"
        >
          {/* i18n-new: a job without a schedule: it is only started by hand */}
          <option value="none">{t('Only when started')}</option>
          {/* i18n-new: a job's schedule: once */}
          <option value="once">{t('Once')}</option>
          {/* i18n-new: a job's schedule: daily */}
          <option value="day">{t('Daily')}</option>
          {/* i18n-new: a job's schedule: weekly */}
          <option value="week">{t('Weekly')}</option>
          {/* i18n-new: a job's schedule: monthly */}
          <option value="month">{t('Monthly')}</option>
          {/* i18n-new: a job's schedule: when the job scheduler starts */}
          <option value="start">{t('When the scheduler starts')}</option>
          {/* i18n-new: a job's schedule: when the server's processors are idle */}
          <option value="idle">{t('When the server is idle')}</option>
        </NativeSelect>
      </label>
      {form.every !== 'none' && (
        // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
        <label className="flex items-center gap-2">
          {/* i18n-new: the name of a job's schedule */ t('Schedule name')}
          <Input
            className="max-w-60"
            value={form.name}
            onChange={(e) => set({ ...form, name: e.target.value })}
            data-testid="job-schedule-name"
          />
        </label>
      )}
      {(form.every === 'day' || form.every === 'week' || form.every === 'month') && (
        // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
        <label className="flex items-center gap-2">
          {/* i18n-new: a schedule repeats every N days, weeks or months */ t('Every')}
          <Input
            className="max-w-16"
            inputMode="numeric"
            value={form.interval}
            onChange={(e) => set({ ...form, interval: e.target.value })}
            data-testid="job-schedule-interval"
          />
          {form.every === 'day'
            ? /* i18n-new: unit of a schedule that repeats every N days */ t('days')
            : form.every === 'week'
              ? /* i18n-new: unit of a schedule that repeats every N weeks */ t('weeks')
              : /* i18n-new: unit of a schedule that repeats every N months */ t('months')}
        </label>
      )}
      {form.every === 'week' && (
        <div className="flex flex-wrap gap-3">
          {WEEKDAYS.map((d) => (
            // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
            <label key={d} className="flex items-center gap-1">
              <NativeCheckbox
                checked={form.weekdays.includes(d)}
                onChange={(e) =>
                  set({
                    ...form,
                    weekdays: e.target.checked ? [...form.weekdays, d] : form.weekdays.filter((x) => x !== d),
                  })
                }
                data-weekday={d}
              />
              {t(WEEKDAY_LABEL[d])}
            </label>
          ))}
        </div>
      )}
      {form.every === 'month' && (
        // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
        <label className="flex items-center gap-2">
          {/* i18n-new: the day of the month a monthly schedule runs on */ t('Day of the month')}
          <Input
            className="max-w-16"
            inputMode="numeric"
            value={form.day}
            onChange={(e) => set({ ...form, day: e.target.value })}
            data-testid="job-schedule-day"
          />
        </label>
      )}
      {calendar && (
        <div className="flex flex-wrap items-center gap-3">
          {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
          <label className="flex items-center gap-2">
            {/* i18n-new: the time of day a schedule runs at */ t('At')}
            <Input
              type="time"
              className="max-w-32"
              value={form.at}
              onChange={(e) => set({ ...form, at: e.target.value })}
              data-testid="job-schedule-at"
            />
          </label>
          {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
          <label className="flex items-center gap-2">
            {form.every === 'once'
              ? /* i18n-new: the day a schedule that runs once runs on */ t('On')
              : /* i18n-new: the first day a schedule applies */ t('Starting')}
            <Input
              type="date"
              className="max-w-40"
              value={form.date}
              onChange={(e) => set({ ...form, date: e.target.value })}
              data-testid="job-schedule-date"
            />
          </label>
        </div>
      )}
      {calendar && form.every !== 'once' && (
        <div className="flex flex-wrap items-center gap-2">
          {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
          <label className="flex items-center gap-1">
            <NativeCheckbox
              checked={form.repeat}
              onChange={(e) => set({ ...form, repeat: e.target.checked })}
              data-testid="job-schedule-repeat"
            />
            {
              /* i18n-new: a schedule runs again within the day, every N seconds, minutes or hours */ t(
                'Repeat every',
              )
            }
          </label>
          <Input
            className="max-w-16"
            inputMode="numeric"
            disabled={!form.repeat}
            value={form.each}
            onChange={(e) => set({ ...form, each: e.target.value })}
            data-testid="job-schedule-each"
          />
          <NativeSelect
            disabled={!form.repeat}
            value={form.unit}
            onChange={(e) => set({ ...form, unit: e.target.value as ScheduleForm['unit'] })}
          >
            <option value="second">
              {/* i18n-new: unit of a schedule that repeats within a day every N seconds */ t('seconds')}
            </option>
            <option value="minute">
              {/* i18n-new: unit of a schedule that repeats within a day every N minutes */ t('minutes')}
            </option>
            <option value="hour">
              {/* i18n-new: unit of a schedule that repeats within a day every N hours */ t('hours')}
            </option>
          </NativeSelect>
          {/* i18n-new: the time of day a repeating schedule stops at */ t('until')}
          <Input
            type="time"
            className="max-w-32"
            disabled={!form.repeat}
            value={form.until}
            onChange={(e) => set({ ...form, until: e.target.value })}
          />
        </div>
      )}
    </div>
  )
}

interface StepForm {
  name: string
  database: string
  command: string
}

function StepFields({ form, set }: { form: StepForm; set: (f: StepForm) => void }) {
  return (
    <div className="space-y-2">
      {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
      <label className="flex flex-col gap-0.5">
        {/* i18n-new: the name of a step of a job */ t('Step name')}
        <Input
          value={form.name}
          onChange={(e) => set({ ...form, name: e.target.value })}
          data-testid="job-step-name"
        />
      </label>
      {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
      <label className="flex flex-col gap-0.5">
        {t('Database')}
        <Input
          value={form.database}
          placeholder="master"
          onChange={(e) => set({ ...form, database: e.target.value })}
          data-testid="job-step-database"
        />
      </label>
      <label className="flex flex-col gap-0.5">
        {t('Command')}
        <textarea
          className="min-h-24 rounded-(--radius) border border-border bg-bg p-1 font-mono text-xs"
          value={form.command}
          onChange={(e) => set({ ...form, command: e.target.value })}
          data-testid="job-step-command"
        />
      </label>
    </div>
  )
}
const stepChange = (f: StepForm) => ({
  name: f.name.trim(),
  command: f.command,
  ...(f.database.trim() !== '' ? { database: f.database.trim() } : {}),
})

/** A job of steps and schedules made at once: its first step, and a schedule if it has one. */
export function NewJob({
  error,
  hidden,
  onClose,
  onSubmit,
}: {
  error: unknown
  hidden: boolean
  onClose: () => void
  onSubmit: (title: string, change: object) => void
}) {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [active, setActive] = useState(true)
  const [step, setStep] = useState<StepForm>({ name: '', database: '', command: '' })
  const [schedule, setSchedule] = useState<ScheduleForm>({ ...NEW_SCHEDULE, every: 'none' })
  const spec = scheduleSpec(schedule)
  // i18n-new: opens the form that makes a job of steps (SQL Server Agent)
  const title = t('New job')
  const ready =
    name.trim() !== '' &&
    step.name.trim() !== '' &&
    step.command.trim() !== '' &&
    (spec === null || schedule.name.trim() !== '')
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
            onClick={() =>
              onSubmit(title, {
                kind: 'create-job',
                name: name.trim(),
                ...(description.trim() !== '' ? { description: description.trim() } : {}),
                ...(active ? {} : { active: false }),
                steps: [stepChange(step)],
                ...(spec !== null ? { schedules: [{ name: schedule.name.trim(), spec }] } : {}),
              })
            }
          >
            {t('Preview SQL')}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-[13px]" data-testid="job-editor">
        {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
        <label className="flex flex-col gap-0.5">
          {t('Name')}
          <Input value={name} onChange={(e) => setName(e.target.value)} data-testid="job-name" />
        </label>
        {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
        <label className="flex flex-col gap-0.5">
          {t('Description')}
          <Input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            data-testid="job-description"
          />
        </label>
        {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
        <label className="flex items-center gap-1">
          <NativeCheckbox
            checked={active}
            onChange={(e) => setActive(e.target.checked)}
            data-testid="job-active"
          />
          {/* i18n-new: a job runs on its schedule (unchecked: it is kept but does not run) */ t('Active')}
        </label>
        <fieldset className="space-y-2 rounded-(--radius) border border-border p-2">
          {/* i18n-new: the first step of a new job */}
          <legend>{t('First step')}</legend>
          <StepFields form={step} set={setStep} />
        </fieldset>
        <fieldset className="space-y-2 rounded-(--radius) border border-border p-2">
          <legend>{/* i18n-new: when a job runs (SQL Server Agent schedule) */ t('Schedule')}</legend>
          <ScheduleFields form={schedule} set={setSchedule} />
        </fieldset>
        {error !== null && <EngineErrorBox error={error} />}
      </div>
    </Modal>
  )
}

/** One job of steps: its steps and schedules, each changed in place with the statements shown first. */
export function JobDetailPanel({
  scope,
  id,
  kinds,
  run,
  onClose,
}: {
  scope: ObjectRef
  id: string
  kinds: Set<string>
  run: Run
  onClose: () => void
}) {
  const q = useQuery({
    queryKey: adminKey(scope.server, 'jobs', scope, 'one', id),
    queryFn: () => adminApi.job(scope, id),
  })
  const [step, setStep] = useState<{ id: number | null; form: StepForm } | null>(null)
  const [schedule, setSchedule] = useState<ScheduleForm | null>(null)
  if (q.isPending) return <Loading />
  if (q.isError) return <EngineErrorBox error={q.error} />
  const d: EngineJobDetail = q.data
  const name = d.job.name ?? d.job.id
  const scheduleSpecOf = schedule === null ? null : scheduleSpec(schedule)
  return (
    <Section
      title={`${/* i18n-new: a scheduled job (SQL Server Agent) */ t('Job')}: ${name}`}
      testId="job-detail"
      actions={
        <Button size="sm" variant="link" onClick={onClose}>
          {t('Close')}
        </Button>
      }
    >
      <div className="space-y-4 text-[13px]">
        <p className="flex flex-wrap gap-3">
          {d.description !== null && <span>{d.description}</span>}
          {d.category !== null && <span className="text-fg-muted">{d.category}</span>}
          {d.running && (
            // i18n-new: a job is running now
            <Mark tone="warn">{t('Running')}</Mark>
          )}
          {d.lastRun !== null && (
            <span data-testid="job-last-run" data-status={d.lastRun.status}>
              {/* i18n-new: how the last run of a job ended, and when */ t('Last run')}:{' '}
              <Mark
                tone={
                  d.lastRun.status === 'succeeded'
                    ? 'good'
                    : d.lastRun.status === 'failed'
                      ? 'bad'
                      : 'neutral'
                }
              >
                {d.lastRun.status}
              </Mark>{' '}
              {d.lastRun.at ?? ''}
            </span>
          )}
        </p>

        <div>
          {/* i18n-new: heading of the steps of a job */}
          <h3 className="mb-1 font-semibold">{t('Steps')}</h3>
          <Table zebra data-testid="job-steps">
            <thead>
              <tr>
                <th>#</th>
                <th>{t('Name')}</th>
                {/* i18n-new: column of the steps of a job: what runs the command (T-SQL, CmdExec, ...) */}
                <th>{t('Type')}</th>
                <th>{t('Database')}</th>
                <th>{t('Command')}</th>
                {/* i18n-new: column of the steps of a job: what follows success */}
                <th>{t('On success')}</th>
                {/* i18n-new: column of the steps of a job: what follows failure */}
                <th>{t('On failure')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {d.steps.map((s) => (
                <tr key={s.id} data-step={s.name}>
                  <td>{s.id}</td>
                  <td>{s.name}</td>
                  <td>{s.subsystem}</td>
                  <td>{s.database ?? ''}</td>
                  <td className="max-w-[24rem] font-mono text-xs break-words">{s.command}</td>
                  <td>{s.onSuccess}</td>
                  <td>{s.onFailure}</td>
                  <td className="whitespace-nowrap">
                    {kinds.has('alter-step') && (
                      <Button
                        size="sm"
                        variant="link"
                        data-action="edit-step"
                        onClick={() =>
                          setStep({
                            id: s.id,
                            form: { name: s.name, database: s.database ?? '', command: s.command },
                          })
                        }
                      >
                        {t('Edit')}
                      </Button>
                    )}
                    {kinds.has('delete-step') && d.steps.length > 1 && (
                      <Button
                        size="sm"
                        variant="link"
                        className="text-error"
                        data-action="delete-step"
                        onClick={() =>
                          void run(
                            `${t('Delete')}: ${s.name}`,
                            { kind: 'delete-step', id: d.job.id, stepId: s.id },
                            true,
                          )
                        }
                      >
                        {t('Delete')}
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
          {kinds.has('add-step') && (
            <Button
              size="sm"
              className="mt-1"
              onClick={() => setStep({ id: null, form: { name: '', database: '', command: '' } })}
              data-testid="job-add-step"
            >
              {/* i18n-new: adds a step at the end of a job */ t('Add a step')}
            </Button>
          )}
        </div>

        <div>
          {/* i18n-new: heading of the schedules of a job */}
          <h3 className="mb-1 font-semibold">{t('Schedules')}</h3>
          <Table zebra data-testid="job-schedules">
            <thead>
              <tr>
                <th>{t('Name')}</th>
                <th>{/* i18n-new: when a job runs (SQL Server Agent schedule) */ t('Schedule')}</th>
                {/* i18n-new: column: whether a schedule of a job is in use */}
                <th>{t('Active')}</th>
                {/* i18n-new: column: when a schedule runs its job next */}
                <th>{t('Next run')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {d.schedules.map((s) => (
                <tr key={s.id} data-schedule={s.name}>
                  <td>{s.name}</td>
                  <td>{s.description}</td>
                  <td data-active={s.enabled}>
                    {s.enabled ? <Mark tone="good">{t('Yes')}</Mark> : <Mark tone="neutral">{t('No')}</Mark>}
                  </td>
                  <td className="whitespace-nowrap">{s.next ?? ''}</td>
                  <td className="whitespace-nowrap">
                    {kinds.has('alter-schedule') && (
                      <Button
                        size="sm"
                        variant="link"
                        data-action="toggle-schedule"
                        onClick={() =>
                          void run(
                            `${/* i18n-new: when a job runs (SQL Server Agent schedule) */ t('Schedule')}: ${s.name}`,
                            {
                              kind: 'alter-schedule',
                              id: d.job.id,
                              scheduleId: Number(s.id),
                              active: !s.enabled,
                            },
                          )
                        }
                      >
                        {s.enabled ? t('Disable') : t('Enable')}
                      </Button>
                    )}
                    {kinds.has('delete-schedule') && (
                      <Button
                        size="sm"
                        variant="link"
                        className="text-error"
                        data-action="delete-schedule"
                        onClick={() =>
                          void run(
                            `${t('Delete')}: ${s.name}`,
                            { kind: 'delete-schedule', id: d.job.id, scheduleId: Number(s.id) },
                            true,
                          )
                        }
                      >
                        {t('Delete')}
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
              {d.schedules.length === 0 && (
                <tr>
                  <td colSpan={5} className="text-fg-muted">
                    {
                      /* i18n-new: a job without a schedule */ t(
                        'None: the job runs only when it is started.',
                      )
                    }
                  </td>
                </tr>
              )}
            </tbody>
          </Table>
          {kinds.has('add-schedule') && (
            <Button
              size="sm"
              className="mt-1"
              onClick={() => setSchedule({ ...NEW_SCHEDULE })}
              data-testid="job-add-schedule"
            >
              {/* i18n-new: adds a schedule to a job */ t('Add a schedule')}
            </Button>
          )}
        </div>
      </div>

      {step !== null && (
        <Modal
          open
          onClose={() => setStep(null)}
          title={
            step.id === null
              ? /* i18n-new: adds a step to a job */ t('Add a step')
              : `${t('Edit')}: ${step.form.name}`
          }
          closeLabel={t('Close')}
          footer={
            <>
              <Button onClick={() => setStep(null)}>{t('Cancel')}</Button>
              <Button
                variant="primary"
                disabled={step.form.name.trim() === '' || step.form.command.trim() === ''}
                data-testid="job-step-submit"
                onClick={() => {
                  const change =
                    step.id === null
                      ? { kind: 'add-step', id: d.job.id, step: stepChange(step.form) }
                      : { kind: 'alter-step', id: d.job.id, stepId: step.id, step: stepChange(step.form) }
                  setStep(null)
                  void run(
                    step.id === null
                      ? /* i18n-new: adds a step to a job */ t('Add a step')
                      : `${t('Edit')}: ${step.form.name}`,
                    change,
                  )
                }}
              >
                {t('Preview SQL')}
              </Button>
            </>
          }
        >
          <div className="text-[13px]" data-testid="job-step-editor">
            <StepFields form={step.form} set={(form) => setStep({ ...step, form })} />
          </div>
        </Modal>
      )}
      {schedule !== null && (
        <Modal
          open
          onClose={() => setSchedule(null)}
          title={/* i18n-new: adds a schedule to a job */ t('Add a schedule')}
          closeLabel={t('Close')}
          footer={
            <>
              <Button onClick={() => setSchedule(null)}>{t('Cancel')}</Button>
              <Button
                variant="primary"
                disabled={scheduleSpecOf === null || schedule.name.trim() === ''}
                data-testid="job-schedule-submit"
                onClick={() => {
                  const change = {
                    kind: 'add-schedule',
                    id: d.job.id,
                    name: schedule.name.trim(),
                    spec: scheduleSpecOf,
                  }
                  setSchedule(null)
                  void run(/* i18n-new: adds a schedule to a job */ t('Add a schedule'), change)
                }}
              >
                {t('Preview SQL')}
              </Button>
            </>
          }
        >
          <div className="text-[13px]" data-testid="job-schedule-editor">
            <ScheduleFields form={schedule} set={setSchedule} />
          </div>
        </Modal>
      )}
    </Section>
  )
}

/** The actions of a job of steps in the list: open, start, enable or disable, delete. */
export function StepJobActions({
  job,
  kinds,
  run,
  onOpen,
}: {
  job: Job
  kinds: Set<string>
  run: Run
  onOpen: () => void
}) {
  const name = job.name ?? job.id
  return (
    <>
      <Button size="sm" variant="link" onClick={onOpen} data-action="open">
        {/* i18n-new: opens the steps and schedules of a job */ t('Open')}
      </Button>
      {kinds.has('start-job') && (
        <Button
          size="sm"
          variant="link"
          data-action="start"
          // i18n-new: title of the confirmation of starting a job now; %s is its name
          onClick={() => void run(t('Start %s now').replace('%s', name), { kind: 'start-job', id: job.id })}
        >
          {/* i18n-new: starts a job now, whatever its schedule */ t('Run now')}
        </Button>
      )}
      {kinds.has('alter-job') && (
        <Button
          size="sm"
          variant="link"
          data-action="toggle"
          onClick={() =>
            void run(`${/* i18n-new: a scheduled job (SQL Server Agent) */ t('Job')}: ${name}`, {
              kind: 'alter-job',
              id: job.id,
              active: !job.active,
            })
          }
        >
          {job.active ? t('Disable') : t('Enable')}
        </Button>
      )}
      {kinds.has('delete-job') && (
        <Button
          size="sm"
          variant="link"
          className="text-error"
          data-action="delete"
          onClick={() => void run(`${t('Delete')}: ${name}`, { kind: 'delete-job', id: job.id }, true)}
        >
          {t('Delete')}
        </Button>
      )}
    </>
  )
}
