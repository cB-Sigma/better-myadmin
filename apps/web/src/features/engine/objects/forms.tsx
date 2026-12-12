import { type Cell, type ColumnMeta, type PropertySpec, cellText } from '@bettermyadmin/engine-api'
import { Button, Input, Modal, NativeCheckbox, NativeSelect, Table, Textarea } from '@bettermyadmin/ui'
import { type ReactNode, useId, useState } from 'react'
import { editorLanguageOf } from '../../../lib/engine/language.ts'
import { t } from '../../../lib/i18n'
import { useServerScope } from '../../shell/scope.ts'
import { EngineCode, EngineErrorBox } from '../common.tsx'
import { PlanView } from '../designer/PlanView.tsx'
import { RecordList } from '../designer/RecordList.tsx'
import { builderFor } from '../designer/builders/DefinitionBuilder.tsx'
import { TYPE_LIST_ID, useFormContext, useFormMode, useTypeNames } from '../designer/context.tsx'
import { type ChangePlan, isDestructive } from '../designer/plan.ts'
import { readableName, readableValue } from '../readable.ts'
import { sizeText } from '../structureFacts.ts'

/**
 * Forms and tables the administration, transfer and object pages share. A form is drawn from the
 * fields an engine describes as data (`PropertySpec`: object properties, dump options, the switches
 * of a maintenance operation); the values travel as cells by field name.
 */

export type Values = Record<string, Cell>

const TRUE = new Set(['true', 't', 'on', '1'])
export const isOn = (c: Cell | undefined): boolean => typeof c === 'string' && TRUE.has(c)

/** The values a form starts with: each field's default, where it has one. */
export function defaultValues(specs: readonly PropertySpec[], on?: 'create' | 'alter'): Values {
  const out: Values = {}
  for (const s of fieldsFor(specs, on)) if (s.default !== undefined) out[s.name] = s.default
  return out
}

/** The fields that apply when creating, or when altering. */
export function fieldsFor(specs: readonly PropertySpec[], on?: 'create' | 'alter'): PropertySpec[] {
  return specs.filter((s) => on === undefined || s.on === undefined || s.on.includes(on))
}

/** Values ready to send: empty text of an optional field is "not given". */
export function cleanValues(specs: readonly PropertySpec[], values: Values): Values {
  const out: Values = {}
  for (const s of specs) {
    const v = values[s.name]
    if (v === undefined || v === null) continue
    if (typeof v === 'string' && v === '' && s.type !== 'text' && s.type !== 'textarea') continue
    out[s.name] = v
  }
  return out
}

const listOf = (c: Cell | undefined): string[] =>
  typeof c === 'object' && c !== null && 'list' in c
    ? c.list.filter((i): i is string => typeof i === 'string')
    : []

/**
 * The control of one field, without its label: what a described form puts beside the label, and
 * what a list of records puts in a cell.
 */
export function PropertyControl({
  spec,
  value,
  onChange,
  disabled = false,
  id,
  compact = false,
}: {
  spec: PropertySpec
  value: Cell | undefined
  onChange: (value: Cell) => void
  disabled?: boolean
  id?: string
  /** In a cell of a list: narrower, one line where the field allows it. */
  compact?: boolean
}) {
  const types = useTypeNames()
  const mode = useFormMode()
  const form = useFormContext()
  const text = typeof value === 'string' ? value : ''
  const width = compact ? 'w-full min-w-28' : 'max-w-md'
  let control: ReactNode
  switch (spec.type) {
    case 'boolean':
      control = (
        <NativeCheckbox
          id={id}
          checked={isOn(value)}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked ? 'true' : 'false')}
          data-field={spec.name}
        />
      )
      break
    case 'select':
      control = (
        <NativeSelect
          id={id}
          value={text}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          data-field={spec.name}
        >
          {spec.required !== true && <option value="" />}
          {(spec.options ?? []).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </NativeSelect>
      )
      break
    case 'multiselect': {
      const chosen = new Set(listOf(value))
      control = (
        <span className="flex flex-wrap gap-x-3 gap-y-1" data-field={spec.name}>
          {(spec.options ?? []).map((o) => (
            // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
            <label key={o.value} className="flex items-center gap-1">
              <NativeCheckbox
                checked={chosen.has(o.value)}
                disabled={disabled}
                onChange={(e) => {
                  const next = new Set(chosen)
                  if (e.target.checked) next.add(o.value)
                  else next.delete(o.value)
                  onChange({ list: (spec.options ?? []).map((x) => x.value).filter((x) => next.has(x)) })
                }}
              />
              {o.label}
            </label>
          ))}
        </span>
      )
      break
    }
    case 'list':
      if (spec.item !== undefined) {
        control = (
          <RecordList
            name={spec.name}
            item={spec.item}
            mode={mode}
            value={value}
            onChange={onChange}
            disabled={disabled}
          />
        )
        break
      }
      // names, one per line
      control = (
        <Textarea
          id={id}
          rows={3}
          className="max-w-md font-mono text-xs"
          value={listOf(value).join('\n')}
          disabled={disabled}
          onChange={(e) => onChange({ list: e.target.value.split('\n').filter((l) => l.trim() !== '') })}
          data-field={spec.name}
        />
      )
      break
    case 'textarea':
    case 'expression': {
      const plain = (
        <Textarea
          id={id}
          rows={compact ? 1 : spec.type === 'expression' ? 2 : spec.name === 'definition' ? 12 : 3}
          className={`${spec.name === 'definition' && !compact ? 'w-full' : width} ${
            spec.type === 'expression' || spec.name === 'definition' ? 'font-mono text-xs' : ''
          }`}
          value={text}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          data-field={spec.name}
        />
      )
      // a definition the engine describes parts of, where the page has a form for them
      const Builder = compact ? null : builderFor(spec)
      control =
        Builder === null || spec.parts === undefined ? (
          plain
        ) : (
          <Builder
            spec={{ ...spec, parts: spec.parts }}
            value={value}
            onChange={onChange}
            disabled={disabled}
            sql={plain}
          />
        )
      break
    }
    case 'type':
      control = (
        <Input
          id={id}
          className={width}
          value={text}
          list={types.length > 0 ? TYPE_LIST_ID : undefined}
          required={spec.required === true}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          data-field={spec.name}
          autoComplete="off"
          spellCheck={false}
        />
      )
      break
    default:
      control = (
        <Input
          id={id}
          className={spec.type === 'integer' ? (compact ? 'w-24' : 'max-w-40') : width}
          inputMode={spec.type === 'integer' ? 'numeric' : undefined}
          value={text}
          required={spec.required === true}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          data-field={spec.name}
        />
      )
  }
  return control
}

/** One field of a described form. */
export function PropertyField({
  spec,
  value,
  onChange,
  disabled = false,
  fixed = false,
}: {
  spec: PropertySpec
  value: Cell | undefined
  onChange: (value: Cell) => void
  disabled?: boolean
  /** Shown and not editable because it was set for good when the object was created. */
  fixed?: boolean
}) {
  const id = useId()
  const control = (
    <PropertyControl spec={spec} value={value} onChange={onChange} disabled={disabled} id={id} />
  )
  // a list of records, and a definition edited in parts, take the width of the form: the label is
  // a heading above
  if ((spec.type === 'list' && spec.item !== undefined) || builderFor(spec) !== null)
    return (
      <tr>
        <td colSpan={2} className="!px-0">
          <div className="mb-1 font-medium">
            {spec.label}
            {spec.required === true && <span className="text-error"> *</span>}
          </div>
          {control}
          {spec.help !== undefined && <div className="mt-0.5 text-xs text-fg-muted">{spec.help}</div>}
        </td>
      </tr>
    )
  return (
    <tr>
      <th scope="row" className="whitespace-nowrap align-top font-normal">
        <label htmlFor={id}>
          {spec.label}
          {spec.required === true && <span className="text-error"> *</span>}
        </label>
      </th>
      <td>
        {control}
        {fixed && (
          <div className="mt-0.5 text-xs text-fg-muted" data-fixed={spec.name}>
            {/* i18n-new: under a field of a form that was set when the object was created and cannot be changed */}
            {t('Set when it was created; it cannot be changed.')}
          </div>
        )}
        {spec.help !== undefined && <div className="mt-0.5 text-xs text-fg-muted">{spec.help}</div>}
      </td>
    </tr>
  )
}

/** A described form: the fields in their order, grouped where the engine named groups. */
export function PropertyForm({
  specs,
  values,
  onChange,
  disabled,
  locked,
}: {
  specs: readonly PropertySpec[]
  values: Values
  onChange: (values: Values) => void
  disabled?: boolean
  /** Field names shown but not editable (a value that cannot change after the object exists). */
  locked?: ReadonlySet<string>
}) {
  if (specs.length === 0) return null
  const groups = new Map<string, PropertySpec[]>()
  for (const s of specs) groups.set(s.group ?? '', [...(groups.get(s.group ?? '') ?? []), s])
  return (
    <div className="space-y-2">
      {[...groups].map(([group, fields]) => (
        <fieldset
          key={group}
          className={group === '' ? '' : 'w-fit rounded-(--radius) border border-border p-2'}
        >
          {group !== '' && <legend className="px-1 text-[13px] font-medium">{group}</legend>}
          <Table className="[&_td]:border-0 [&_th]:border-0">
            <tbody>
              {fields.map((s) => (
                <PropertyField
                  key={s.name}
                  spec={s}
                  value={values[s.name]}
                  disabled={disabled === true || locked?.has(s.name) === true}
                  fixed={locked?.has(s.name) === true && s.fixed === true}
                  onChange={(v) => onChange({ ...values, [s.name]: v })}
                />
              ))}
            </tbody>
          </Table>
        </fieldset>
      ))}
    </div>
  )
}

/** A cell as the tables of these pages print it. */
export function cellDisplay(cell: Cell | undefined): { text: string; isNull: boolean } {
  if (cell === undefined || cell === null) return { text: 'NULL', isNull: true }
  const text = cellText(cell)
  if (text !== null) return { text, isNull: false }
  return { text: JSON.stringify(cell), isNull: false }
}

/**
 * Whether a printed cell is a list with nothing in it (`{}` of an array, `[]`): the tables of the
 * administration pages leave such a cell empty, as they do for "nobody" and "nothing".
 */
export const isEmptyList = (text: string): boolean => text === '{}' || text === '[]'

/**
 * A value the server answered with, short: long text is cut and kept in the title. A list without
 * members prints as nothing; `oneLine` folds line breaks and runs of blanks into one blank.
 */
export function CellText({
  cell,
  max = 160,
  oneLine = false,
}: { cell: Cell | undefined; max?: number; oneLine?: boolean }) {
  const d = cellDisplay(cell)
  if (d.isNull) return <i className="text-fg-muted">NULL</i>
  if (isEmptyList(d.text)) return null
  if (oneLine) {
    const folded = d.text.replace(/\s+/g, ' ').trim()
    if (folded.length <= max) return <>{folded}</>
    return <span title={d.text.slice(0, 4000)}>{folded.slice(0, max)}…</span>
  }
  if (d.text.length <= max) return <>{d.text}</>
  return <span title={d.text.slice(0, 4000)}>{d.text.slice(0, max)}…</span>
}

/** Whether a property's name says its number is a count of bytes (`size`, `total_bytes`, `tableBytes`). */
export const isSizeName = (name: string): boolean => /(^|[_ ])size$|bytes$/i.test(name)

/**
 * What a property of an object reads as: a switch as Yes or No, a count of bytes as a size (the
 * exact number stays in the title), anything else as the server printed it.
 */
export function propertyText(name: string, cell: Cell | undefined): { text: string; title?: string } | null {
  const d = cellDisplay(cell)
  if (d.isNull) return null
  if (d.text === 'true') return { text: t('Yes') }
  if (d.text === 'false') return { text: t('No') }
  if (isSizeName(name) && /^\d+$/.test(d.text))
    return { text: sizeText(Number(d.text)), title: `${Number(d.text).toLocaleString('en-US')} B` }
  const readable = readableValue(name, d.text)
  if (readable !== null) return { text: readable, title: d.text }
  return null
}

/** A property's value in the tables of the object pages. */
export function PropertyValue({
  name,
  cell,
  max = 160,
}: { name: string; cell: Cell | undefined; max?: number }) {
  const p = propertyText(name, cell)
  if (p === null) return <CellText cell={cell} max={max} />
  return <span title={p.title}>{p.text}</span>
}

/** What the server answered as a table. */
export function CellTable({
  columns,
  rows,
  testId,
  rowAction,
  empty,
  readable = false,
}: {
  /** The columns are the server's identifiers: print them as labels, and their values readable. */
  readable?: boolean
  columns: readonly ColumnMeta[]
  rows: readonly (readonly Cell[])[]
  testId?: string
  /** A last column of actions per row. */
  rowAction?: (row: readonly Cell[], index: number) => ReactNode
  empty?: string
}) {
  if (rows.length === 0)
    return (
      <p
        className="text-[13px] text-fg-muted"
        data-testid={testId !== undefined ? `${testId}-empty` : undefined}
      >
        {/* i18n-new: shown in place of a table that has no rows on the administration pages */}
        {empty ?? t('Nothing to show.')}
      </p>
    )
  return (
    <div className="max-w-full overflow-x-auto">
      <Table zebra data-testid={testId}>
        <thead>
          <tr>
            {columns.map((c, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: columns are positional
              <th key={i} className="whitespace-nowrap" data-key={c.name}>
                {readable ? readableName(c.name) : c.name}
              </th>
            ))}
            {rowAction !== undefined && <th />}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows are positional
            <tr key={i}>
              {r.map((c, j) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: cells are positional
                <td key={j} className="max-w-[28rem] align-top break-words">
                  {readable ? (
                    <PropertyValue name={columns[j]?.name ?? ''} cell={c} />
                  ) : (
                    <CellText cell={c} />
                  )}
                </td>
              ))}
              {rowAction !== undefined && <td className="whitespace-nowrap">{rowAction(r, i)}</td>}
            </tr>
          ))}
        </tbody>
      </Table>
    </div>
  )
}

/** A change that waits for its confirmation: the statements, and how to run them. */
export interface PendingChange {
  title: string
  /** The statements as one text; null while they are being asked for. */
  sql: string | null
  /** The statements one by one with what each costs, where the engine plans its changes. */
  plan?: ChangePlan
  /** What the page says about the change, above the statements (what is lost). */
  warning?: ReactNode
  destructive?: boolean
  apply: () => Promise<unknown>
}

/**
 * The confirmation of a change: its statements as the server will run them, then Go. An error of
 * the server stays in the dialog, so nothing typed into the form behind it is lost.
 */
export function ChangeDialog({
  server,
  change,
  onClose,
  onDone,
}: {
  server: number
  change: PendingChange | null
  onClose: () => void
  onDone?: () => void
}) {
  const scope = useServerScope(server)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [understood, setUnderstood] = useState(false)
  const planned = change?.plan?.classed ? change.plan : null
  const destroys = planned !== null && isDestructive(planned)
  const close = () => {
    setError(null)
    setUnderstood(false)
    onClose()
  }
  const go = async () => {
    if (change === null) return
    setBusy(true)
    setError(null)
    try {
      await change.apply()
      onDone?.()
      close()
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      open={change !== null}
      onClose={close}
      title={change?.title ?? ''}
      closeLabel={t('Close')}
      {...(planned !== null ? { size: 'lg' as const } : {})}
      footer={
        <>
          <Button onClick={close} data-testid="change-cancel">
            {t('Cancel')}
          </Button>
          <Button
            variant={change?.destructive === true || destroys ? 'destructive' : 'primary'}
            disabled={busy || change === null || change.sql === null || (destroys && !understood)}
            onClick={() => void go()}
            data-testid="change-go"
          >
            {t('Go')}
          </Button>
        </>
      }
    >
      <div className="space-y-2" data-testid="change-dialog">
        {change?.warning !== undefined && <div className="text-[13px]">{change.warning}</div>}
        {planned !== null && (
          <PlanView
            plan={planned}
            editor={editorLanguageOf(scope.data)}
            understood={understood}
            onUnderstood={setUnderstood}
          />
        )}
        {planned === null && change !== null && change.sql !== null && change.sql !== '' && (
          <EngineCode
            text={change.sql}
            editor={editorLanguageOf(scope.data)}
            className="max-h-80 overflow-y-auto rounded-(--radius) border border-border bg-bg-subtle p-2"
          />
        )}
        {change !== null && change.sql === '' && <p className="text-[13px]">{t('No change')}</p>}
        {error !== null && <EngineErrorBox error={error} />}
      </div>
    </Modal>
  )
}

/**
 * Holds the change a page is asking about: `ask` fetches the statements of the change and opens the
 * dialog; a failure of the preview itself is shown by the page (`previewError`).
 */
export function useChangeDialog() {
  const [change, setChange] = useState<PendingChange | null>(null)
  const [previewError, setPreviewError] = useState<unknown>(null)
  const ask = async (
    c: Omit<PendingChange, 'sql' | 'plan'> & {
      preview: () => Promise<string | { sql: string; plan: ChangePlan }>
    },
  ): Promise<void> => {
    setPreviewError(null)
    try {
      const got = await c.preview()
      const { preview: _preview, ...rest } = c
      setChange(typeof got === 'string' ? { ...rest, sql: got } : { ...rest, ...got })
    } catch (e) {
      setPreviewError(e)
    }
  }
  return { change, ask, close: () => setChange(null), previewError, clearError: () => setPreviewError(null) }
}

/** A section of a page: a heading and what is below it. */
export function Section({
  title,
  children,
  actions,
  testId,
}: { title: ReactNode; children: ReactNode; actions?: ReactNode; testId?: string }) {
  return (
    <section className="space-y-2" data-testid={testId}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-medium">{title}</h3>
        {actions !== undefined && <span className="ms-auto flex flex-wrap gap-2">{actions}</span>}
      </div>
      {children}
    </section>
  )
}

/** A choice between the parts of a page, as a row of pills. */
export function Pills<K extends string>({
  items,
  value,
  onChange,
  testId,
}: {
  items: readonly { key: K; label: string }[]
  value: K
  onChange: (key: K) => void
  testId?: string
}) {
  return (
    <div className="flex flex-wrap gap-1" role="tablist" data-testid={testId}>
      {items.map((i) => (
        <button
          key={i.key}
          type="button"
          role="tab"
          aria-selected={i.key === value}
          data-pill={i.key}
          onClick={() => onChange(i.key)}
          className={`rounded-(--radius) border px-2.5 py-1 text-[13px] ${
            i.key === value
              ? 'border-accent bg-accent text-accent-fg'
              : 'border-border bg-transparent text-fg hover:bg-bg-subtle'
          }`}
        >
          {i.label}
        </button>
      ))}
    </div>
  )
}

/** A small label beside a value: a state, a context, something pending. */
export function Mark({
  children,
  tone = 'neutral',
  title,
}: { children: ReactNode; tone?: 'neutral' | 'good' | 'warn' | 'bad'; title?: string }) {
  const tones = {
    neutral: 'border-border text-fg-muted',
    good: 'border-success/50 text-success',
    warn: 'border-warning/60 text-warning',
    bad: 'border-error/60 text-error',
  }
  return (
    <span
      title={title}
      className={`inline-block rounded-full border px-1.5 text-[11px] leading-4 whitespace-nowrap ${tones[tone]}`}
    >
      {children}
    </span>
  )
}
