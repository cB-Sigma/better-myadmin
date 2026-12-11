import { NativeCheckbox } from '@bettermyadmin/ui'
import { t } from '../../../lib/i18n'
import { EngineCode } from '../common.tsx'
import { Mark } from '../objects/forms.tsx'
import { CLASS_TONE, type ChangePlan, classSummary, isDestructive } from './plan.ts'

/** The name of a safety class as the page prints it, and what it means. */
export function classLabel(c: string): { label: string; title: string } {
  switch (c) {
    case 'metadata':
      return {
        // i18n-new: safety class of a planned statement: it only changes the catalogue and is quick
        label: t('Quick'),
        // i18n-new: explanation of the safety class "Quick"
        title: t('Changes the definition only; no row is read or written.'),
      }
    case 'scan':
      return {
        // i18n-new: safety class of a planned statement: it reads the whole table
        label: t('Reads the table'),
        // i18n-new: explanation of the safety class "Reads the table"
        title: t('Reads or checks every row; takes time on a large table, writes go on.'),
      }
    case 'rewrite':
      return {
        // i18n-new: safety class of a planned statement: the table is written again
        label: t('Rewrites the table'),
        // i18n-new: explanation of the safety class "Rewrites the table"
        title: t(
          'Every row is written again; needs the space of a second copy and blocks the table meanwhile.',
        ),
      }
    case 'long-lock':
      return {
        // i18n-new: safety class of a planned statement: the table is locked for as long as it runs
        label: t('Long lock'),
        // i18n-new: explanation of the safety class "Long lock"
        title: t('Reads or writes of the table wait until the statement is done.'),
      }
    case 'destructive':
      return {
        // i18n-new: safety class of a planned statement: data is lost
        label: t('Destroys data'),
        // i18n-new: explanation of the safety class "Destroys data"
        title: t('Data or objects are lost and cannot be brought back.'),
      }
    case 'non-transactional':
      return {
        // i18n-new: safety class of a planned statement: it cannot run inside a transaction
        label: t('Not in a transaction'),
        // i18n-new: explanation of the safety class "Not in a transaction"
        title: t('Runs on its own: if a later statement fails, this one stays done.'),
      }
    default:
      return { label: c, title: '' }
  }
}

export function ClassMarks({ classes }: { classes: readonly string[] }) {
  return (
    <span className="inline-flex flex-wrap gap-1">
      {classes.map((c) => {
        const l = classLabel(c)
        return (
          <span key={c} data-safety={c}>
            <Mark tone={CLASS_TONE[c] ?? 'neutral'} title={l.title}>
              {l.label}
            </Mark>
          </span>
        )
      })}
    </span>
  )
}

/**
 * A planned change: what to know before it runs, then each statement with what it costs and why.
 * A plan that destroys data asks for a tick before it can be run.
 */
export function PlanView({
  plan,
  editor,
  understood,
  onUnderstood,
}: {
  plan: ChangePlan
  editor: string
  understood?: boolean
  onUnderstood?: (v: boolean) => void
}) {
  if (plan.steps.length === 0) return <p className="text-[13px]">{t('No change')}</p>
  return (
    <div className="space-y-2 text-[13px]" data-testid="plan-view">
      {plan.steps.length > 1 && (
        <div className="flex flex-wrap items-center gap-2" data-testid="plan-summary">
          {/* i18n-new: how many statements a planned change has; %d is the number */}
          <span>{t('%d statements').replace('%d', String(plan.steps.length))}</span>
          <ClassMarks classes={classSummary(plan)} />
        </div>
      )}
      {plan.warnings.length > 0 && (
        <ul
          className="list-disc space-y-0.5 rounded-(--radius) border border-warning/60 bg-bg-subtle py-1.5 ps-6 pe-2"
          data-testid="plan-warnings"
        >
          {plan.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      <ol className="max-h-[50vh] space-y-2 overflow-y-auto">
        {plan.steps.map((s, i) => (
          <li
            // biome-ignore lint/suspicious/noArrayIndexKey: the statements of a plan are positional
            key={i}
            className={`rounded-(--radius) border p-2 ${
              s.classes.includes('destructive') ? 'border-error/60' : 'border-border'
            }`}
            data-testid="plan-step"
            data-classes={s.classes.join(' ')}
          >
            <div className="mb-1 flex flex-wrap items-baseline gap-2">
              {plan.steps.length > 1 && <span className="text-fg-muted">{i + 1}.</span>}
              <ClassMarks classes={s.classes} />
              {s.note !== '' && <span className="whitespace-pre-line">{s.note}</span>}
            </div>
            <EngineCode text={s.sql} editor={editor} className="rounded-(--radius) bg-bg-subtle p-2" />
          </li>
        ))}
      </ol>
      {isDestructive(plan) && onUnderstood !== undefined && (
        // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
        <label className="flex items-center gap-2 font-medium text-error">
          <NativeCheckbox
            checked={understood === true}
            onChange={(e) => onUnderstood(e.target.checked)}
            data-testid="plan-understood"
          />
          {/* i18n-new: the tick a person gives before a change that loses data can be run */}
          {t('I understand that this destroys data and cannot be undone.')}
        </label>
      )}
    </div>
  )
}
