import type { Cell, DefinitionParts, DefinitionPartsSpec, PropertySpec } from '@bettermyadmin/engine-api'
import { Button, Input, NativeCheckbox, NativeSelect, PmaIcon, Table, Textarea } from '@bettermyadmin/ui'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useEffect, useId, useState } from 'react'
import { adminApi, adminKey } from '../../../../lib/engine/admin.ts'
import { engineApi } from '../../../../lib/engine/api.ts'
import { t } from '../../../../lib/i18n'
import { EngineErrorBox } from '../../common.tsx'
import { TYPE_LIST_ID, useFormContext } from '../context.tsx'
import {
  type ConstraintParts,
  type IndexColumn,
  type IndexKeyParts,
  type RoutineArgument,
  type RoutineParts,
  blankOf,
  choicesOf,
  constraintFilled,
  indexKeyFilled,
  indexKeySent,
  partsCell,
  partsIn,
  routineFilled,
} from './parts.ts'

/**
 * Forms for definitions an engine keeps as one text: a constraint, the key of an index, a routine.
 * The engine says which fields have such a form (`PropertySpec.parts`), takes the text apart into
 * the parts and puts the parts together again; the page shows the parts as fields and sends them
 * back as they are. A definition the engine cannot take apart whole is edited as text, and a person
 * can always choose to (docs/architecture/18-multi-engine.md, designer pages).
 */

interface BuilderProps {
  /** The field: its `parts` say what the form offers. */
  spec: PropertySpec & { parts: DefinitionPartsSpec }
  /** The definition as text, or the parts of it this form made. */
  value: Cell | undefined
  onChange: (value: Cell) => void
  disabled: boolean
  /** The plain text field, shown when the definition is edited as text. */
  sql: ReactNode
}

/** The form of the parts of a field, where the engine describes parts the page has a form for. */
export function builderFor(spec: PropertySpec): ((p: BuilderProps) => ReactNode) | null {
  switch (spec.parts?.shape) {
    case 'constraint':
      return ConstraintBuilder
    case 'index-key':
      return IndexColumnsBuilder
    case 'routine':
      return RoutineBuilder
    default:
      return null
  }
}

/**
 * The parts of a definition and the text of it, one at a time: the text is taken apart by the
 * engine when the form opens on one and when a person comes back from typing it, and put together
 * by the engine when a person asks for the text.
 */
function useParts<T extends DefinitionParts>({
  spec,
  value,
  onChange,
  filled,
  start,
  named,
  sent = (parts) => parts,
  startsFilled = false,
}: Pick<BuilderProps, 'spec' | 'value' | 'onChange'> & {
  /** True when the parts are enough to be a definition. */
  filled: (parts: T) => boolean
  /** The parts of a new definition. */
  start: () => T
  /** What the form calls a new object whose text names it. */
  named?: { name: string; namespace?: string } | undefined
  /** The parts as they go to the engine, where that is not as the form shows them. */
  sent?: (parts: T) => DefinitionParts
  /** A new definition is one as it starts: it is the value before anything is typed. */
  startsFilled?: boolean
}) {
  const { database, kind } = useFormContext()
  const text = typeof value === 'string' ? value : ''
  const [state, setState] = useState<{ parts: T | null; mode: 'parts' | 'text' | 'reading'; whole: boolean }>(
    () => {
      const held = partsIn<T>(value)
      if (held !== null) return { parts: held, mode: 'parts', whole: true }
      return text.trim() === ''
        ? { parts: start(), mode: 'parts', whole: true }
        : { parts: null, mode: 'reading', whole: true }
    },
  )
  const [error, setError] = useState<unknown>(null)
  const send = (parts: T) => onChange(filled(parts) ? partsCell(parts, sent(parts)) : '')
  const read = async (definition: string) => {
    setError(null)
    if (database === null) return setState({ parts: null, mode: 'text', whole: false })
    setState((s) => ({ ...s, mode: 'reading' }))
    try {
      const parts = await adminApi.definitionParts(database, kind, spec.name, definition)
      setState(
        parts === null
          ? { parts: null, mode: 'text', whole: false }
          : { parts: parts as T, mode: 'parts', whole: true },
      )
    } catch (e) {
      setError(e)
      setState({ parts: null, mode: 'text', whole: true })
    }
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the form opens
  useEffect(() => {
    if (state.mode === 'reading') void read(text)
    else if (startsFilled && text.trim() === '' && state.parts !== null && partsIn(value) === null)
      send(state.parts)
  }, [])
  const asText = async (want: boolean) => {
    setError(null)
    if (!want) {
      if (text.trim() === '')
        return setState((s) => ({ parts: s.parts ?? start(), mode: 'parts', whole: true }))
      return read(text)
    }
    const parts = state.parts
    setState((s) => ({ ...s, mode: 'text', whole: true }))
    if (typeof value === 'string' || parts === null || database === null) return
    try {
      onChange(
        filled(parts) ? await adminApi.definitionText(database, kind, spec.name, sent(parts), named) : '',
      )
    } catch (e) {
      setError(e)
      onChange('')
    }
  }
  return {
    parts: state.mode === 'parts' ? state.parts : null,
    mode: state.mode,
    /** False when the engine could not take the text apart whole. */
    whole: state.whole,
    error,
    set: (next: T) => {
      setState({ parts: next, mode: 'parts', whole: true })
      send(next)
    },
    asText,
  }
}

/** The switch between the parts and the text, and the reason when only the text is possible. */
function Frame({
  mode,
  whole,
  error,
  onAsText,
  sql,
  children,
  testId,
}: {
  mode: 'parts' | 'text' | 'reading'
  /** False when the definition has something the parts cannot carry. */
  whole: boolean
  error: unknown
  onAsText: (v: boolean) => void
  sql: ReactNode
  children: ReactNode
  testId: string
}) {
  return (
    <div className="space-y-2" data-testid={testId} data-mode={mode === 'text' ? 'sql' : mode}>
      {!whole && (
        <p className="text-xs text-fg-muted" data-testid="builder-forced">
          {/* i18n-new: under a definition the structured form cannot show in parts */}
          {t('This definition has parts the form has no fields for; it is edited as SQL.')}
        </p>
      )}
      {mode !== 'reading' && (
        // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
        <label className="flex w-fit items-center gap-1.5 text-[13px]">
          <NativeCheckbox
            checked={mode === 'text'}
            onChange={(e) => onAsText(e.target.checked)}
            data-testid="builder-as-sql"
          />
          {/* i18n-new: switch of a structured form (constraint, index, function) to typing the SQL itself */}
          {t('Edit as SQL')}
        </label>
      )}
      {error !== null && <EngineErrorBox error={error} />}
      {mode === 'text' ? sql : mode === 'parts' ? children : null}
    </div>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
      <span className="w-40 shrink-0 pt-1 text-[13px]">{label}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  )
}

/** The fields of the container the object hangs on, by name. */
function useContainerFields(): string[] {
  const { container } = useFormContext()
  const q = useQuery({
    queryKey: adminKey(container?.server ?? 0, 'designer-fields', container),
    queryFn: () => engineApi.describe(container as NonNullable<typeof container>),
    enabled: container !== null,
    staleTime: 30_000,
    retry: false,
  })
  return (q.data?.fields ?? []).map((f) => f.path.join('.'))
}

/** An ordered choice of names out of the ones offered: the columns of a key. */
function NamePicker({
  chosen,
  offered,
  onChange,
  disabled,
  field,
}: {
  chosen: readonly string[]
  offered: readonly string[]
  onChange: (names: string[]) => void
  disabled: boolean
  field: string
}) {
  const [typed, setTyped] = useState('')
  const rest = offered.filter((o) => !chosen.includes(o))
  const add = (name: string) => {
    if (name !== '' && !chosen.includes(name)) onChange([...chosen, name])
    setTyped('')
  }
  return (
    <span className="flex flex-wrap items-center gap-1.5" data-picker={field}>
      {chosen.map((c, i) => (
        <span
          key={c}
          className="inline-flex items-center gap-1 rounded-(--radius) border border-border bg-bg-subtle px-1.5 py-0.5 text-[13px]"
          data-picked={c}
        >
          {chosen.length > 1 && <span className="text-fg-muted">{i + 1}.</span>}
          {c}
          <button
            type="button"
            className="text-fg-muted hover:text-error"
            disabled={disabled}
            // i18n-new: removes a column from the list of a key in a form; %s is the column
            aria-label={t('Remove %s').replace('%s', c)}
            onClick={() => onChange(chosen.filter((x) => x !== c))}
          >
            ×
          </button>
        </span>
      ))}
      {offered.length > 0 ? (
        rest.length > 0 && (
          <NativeSelect value="" disabled={disabled} onChange={(e) => add(e.target.value)} data-field={field}>
            {/* i18n-new: first entry of the list of columns that can be added to a key */}
            <option value="">{t('Add a column…')}</option>
            {rest.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </NativeSelect>
        )
      ) : (
        // the columns are not known (the table could not be described): names are typed
        <Input
          className="w-40"
          value={typed}
          disabled={disabled}
          onChange={(e) => setTyped(e.target.value)}
          onBlur={() => add(typed.trim())}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              add(typed.trim())
            }
          }}
          data-field={field}
        />
      )}
    </span>
  )
}

const Check = ({
  checked,
  onChange,
  disabled,
  field,
  children,
}: {
  checked: boolean
  onChange: (v: boolean) => void
  disabled: boolean
  field: string
  children: ReactNode
}) => (
  // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
  <label className="flex w-fit items-center gap-1.5 text-[13px]">
    <NativeCheckbox
      checked={checked}
      disabled={disabled}
      onChange={(e) => onChange(e.target.checked)}
      data-field={field}
    />
    {children}
  </label>
)

// ── constraints ────────────────────────────────────────────────────────────────────────────────

/** The page's words for the kinds of constraint; a kind it has none for keeps the engine's. */
function constraintTypeLabel(type: string): string | null {
  switch (type) {
    case 'primary':
      // i18n-new: kind of constraint: the columns that identify a row
      return t('Primary key')
    case 'unique':
      return t('Unique')
    case 'foreign':
      // i18n-new: kind of constraint: columns that must match a row of another table
      return t('Foreign key')
    case 'check':
      // i18n-new: kind of constraint: a condition every row must meet
      return t('Check')
    default:
      return null
  }
}

function actionLabel(action: string): string | null {
  switch (action) {
    case 'none':
      // i18n-new: what happens to referencing rows when the referenced row changes: the change is refused at the end of the statement
      return t('Refuse (NO ACTION)')
    case 'restrict':
      // i18n-new: what happens to referencing rows when the referenced row changes: the change is refused at once
      return t('Refuse at once (RESTRICT)')
    case 'cascade':
      // i18n-new: what happens to referencing rows when the referenced row changes: they change or go with it
      return t('Do the same (CASCADE)')
    case 'null':
      // i18n-new: what happens to referencing rows when the referenced row changes: their columns become NULL
      return t('Set to NULL')
    case 'default':
      // i18n-new: what happens to referencing rows when the referenced row changes: their columns take their default
      return t('Set to the default')
    default:
      return null
  }
}

function deferLabel(when: string): string | null {
  switch (when) {
    case '':
      // i18n-new: a constraint is checked at the end of each statement
      return t('After each statement')
    case 'deferrable':
      // i18n-new: a constraint is checked after each statement, and a transaction may put it off
      return t('After each statement; can be deferred')
    case 'deferred':
      // i18n-new: a constraint is checked when the transaction commits
      return t('At the end of the transaction')
    default:
      return null
  }
}

/** The tables of the database a foreign key can point at, with their columns. */
function useTargets(): { schema: string; table: string; fields: string[] }[] {
  const { database } = useFormContext()
  const q = useQuery({
    queryKey: adminKey(database?.server ?? 0, 'designer-targets', database),
    queryFn: () => engineApi.completion(database as NonNullable<typeof database>),
    enabled: database !== null,
    staleTime: 30_000,
    retry: false,
  })
  return (q.data?.containers ?? [])
    .filter((c) => c.kind === 'table')
    .map((c) => ({
      schema: c.ref.path.find((p) => p.kind === 'schema')?.name ?? '',
      table: c.ref.path.at(-1)?.name ?? '',
      fields: c.fields,
    }))
}

/** A table as the value of a choice, and as a person reads it. */
const tableKey = (schema: string, table: string): string => JSON.stringify([schema, table])
const tableLabel = (schema: string, table: string): string => (schema === '' ? table : `${schema}.${table}`)

function Choice({
  field,
  value,
  choices,
  disabled,
  onChange,
}: {
  field: string
  value: string
  choices: { value: string; label: string }[]
  disabled: boolean
  onChange: (value: string) => void
}) {
  return (
    <NativeSelect
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      data-field={field}
    >
      {choices.map((c) => (
        <option key={c.value} value={c.value}>
          {c.label}
        </option>
      ))}
    </NativeSelect>
  )
}

function ConstraintBuilder({ spec, value, onChange, disabled, sql }: BuilderProps) {
  const { mode } = useFormContext()
  const form = useParts<ConstraintParts>({
    spec,
    value,
    onChange,
    filled: constraintFilled,
    start: () => blankOf<ConstraintParts>(spec.parts, 'primary'),
  })
  const fields = useContainerFields()
  const targets = useTargets()
  const p = form.parts
  const set = form.set
  // a definition that names the table alone means the one its search path finds: the first of the name
  const target =
    p?.type === 'foreign'
      ? targets.find((x) => x.table === p.refTable && (p.refSchema === '' || x.schema === p.refSchema))
      : undefined
  const pointsAt =
    p?.type === 'foreign' && p.refTable !== '' ? tableKey(target?.schema ?? p.refSchema, p.refTable) : ''
  const deferrable = choicesOf(spec.parts, 'deferrable', deferLabel)
  return (
    <Frame
      mode={form.mode}
      whole={form.whole}
      error={form.error}
      onAsText={(v) => void form.asText(v)}
      sql={sql}
      testId="constraint-builder"
    >
      {p !== null && (
        <div className="space-y-2">
          <Row label={t('Type')}>
            <Choice
              field="constraintType"
              value={p.type}
              choices={choicesOf(spec.parts, 'type', constraintTypeLabel)}
              disabled={disabled || mode === 'alter'}
              onChange={(type) => set(blankOf<ConstraintParts>(spec.parts, type))}
            />
          </Row>
          {(p.type === 'primary' || p.type === 'unique' || p.type === 'foreign') && (
            <Row label={t('Columns')}>
              <NamePicker
                field="columns"
                chosen={p.columns}
                offered={fields}
                disabled={disabled}
                onChange={(columns) => set({ ...p, columns })}
              />
            </Row>
          )}
          {(p.type === 'primary' || p.type === 'unique') && p.clustered !== undefined && (
            // i18n-new: label of the choice whether the rows of a table are stored in the order of a key (SQL Server: CLUSTERED)
            <Row label={t('Storage')}>
              <Choice
                field="clustered"
                value={p.clustered}
                choices={choicesOf(spec.parts, 'clustered')}
                disabled={disabled}
                onChange={(clustered) => set({ ...p, clustered })}
              />
            </Row>
          )}
          {(p.type === 'primary' || p.type === 'unique') && p.include !== undefined && (
            // i18n-new: columns stored in the index of a key without being part of the key (INCLUDE)
            <Row label={t('Also stored (INCLUDE)')}>
              <NamePicker
                field="include"
                chosen={p.include}
                offered={fields.filter((f) => !p.columns.includes(f))}
                disabled={disabled}
                onChange={(include) => set({ ...p, include })}
              />
            </Row>
          )}
          {(p.type === 'primary' || p.type === 'unique') && p.overlaps !== undefined && (
            <Check
              field="overlaps"
              checked={p.overlaps}
              disabled={disabled}
              onChange={(overlaps) => set({ ...p, overlaps })}
            >
              {/* i18n-new: option of a key whose last column is a range of time: no two rows of the same key may overlap (WITHOUT OVERLAPS) */}
              {t('The last column must not overlap (WITHOUT OVERLAPS)')}
            </Check>
          )}
          {(p.type === 'primary' || p.type === 'unique') && p.deferrable !== undefined && (
            // i18n-new: when a constraint is checked: at each statement, or at the end of the transaction
            <Row label={t('Checked')}>
              <Choice
                field="deferrable"
                value={p.deferrable}
                choices={deferrable}
                disabled={disabled}
                onChange={(d) => set({ ...p, deferrable: d })}
              />
            </Row>
          )}
          {p.type === 'unique' && p.nullsNotDistinct !== undefined && (
            <Check
              field="nullsNotDistinct"
              checked={p.nullsNotDistinct === true}
              disabled={disabled}
              onChange={(nullsNotDistinct) => set({ ...p, nullsNotDistinct })}
            >
              {/* i18n-new: option of a unique constraint: two NULLs count as the same value (PostgreSQL 15 and later) */}
              {t('NULLs are equal (NULLS NOT DISTINCT)')}
            </Check>
          )}
          {p.type === 'check' && (
            <>
              {/* i18n-new: the condition of a CHECK constraint */}
              <Row label={t('Condition')}>
                <Textarea
                  rows={2}
                  className="w-full max-w-xl font-mono text-xs"
                  value={p.expression}
                  disabled={disabled}
                  onChange={(e) => set({ ...p, expression: e.target.value })}
                  data-field="expression"
                />
              </Row>
              {p.noInherit !== undefined && (
                <Check
                  field="noInherit"
                  checked={p.noInherit}
                  disabled={disabled}
                  onChange={(noInherit) => set({ ...p, noInherit })}
                >
                  {/* i18n-new: option of a CHECK constraint: tables that inherit from this one do not get it */}
                  {t('Not for inheriting tables (NO INHERIT)')}
                </Check>
              )}
            </>
          )}
          {p.type === 'foreign' && (
            <>
              {/* i18n-new: the table a foreign key points at */}
              <Row label={t('References table')}>
                <NativeSelect
                  value={pointsAt}
                  disabled={disabled}
                  onChange={(e) => {
                    const [refSchema, refTable] =
                      e.target.value === '' ? ['', ''] : (JSON.parse(e.target.value) as [string, string])
                    set({ ...p, refSchema, refTable, refColumns: [] })
                  }}
                  data-field="table"
                >
                  {/* i18n-new: first entry of the list of tables a foreign key can point at */}
                  <option value="">{t('Choose a table…')}</option>
                  {/* a table the list does not have (not loaded, or not one this account sees) stays chosen */}
                  {pointsAt !== '' && target === undefined && (
                    <option value={pointsAt}>{tableLabel(p.refSchema, p.refTable)}</option>
                  )}
                  {targets.map((x) => (
                    <option key={tableKey(x.schema, x.table)} value={tableKey(x.schema, x.table)}>
                      {tableLabel(x.schema, x.table)}
                    </option>
                  ))}
                </NativeSelect>
              </Row>
              {/* i18n-new: the columns of the referenced table a foreign key points at */}
              <Row label={t('Its columns')}>
                <NamePicker
                  field="refColumns"
                  chosen={p.refColumns}
                  offered={target?.fields ?? []}
                  disabled={disabled}
                  onChange={(refColumns) => set({ ...p, refColumns })}
                />
                {p.columns.length !== p.refColumns.length && p.refColumns.length > 0 && (
                  <div className="mt-0.5 text-xs text-error">
                    {/* i18n-new: a foreign key needs one referenced column for each of its own */}
                    {t('As many as the columns above, in the same order.')}
                  </div>
                )}
              </Row>
              {/* i18n-new: label of what a foreign key does when the row it points at is deleted */}
              <Row label={t('When the row is deleted')}>
                <Choice
                  field="onDelete"
                  value={p.onDelete}
                  choices={choicesOf(spec.parts, 'onDelete', actionLabel)}
                  disabled={disabled}
                  onChange={(onDelete) => set({ ...p, onDelete })}
                />
              </Row>
              {/* i18n-new: label of what a foreign key does when the key of the row it points at changes */}
              <Row label={t('When its key changes')}>
                <Choice
                  field="onUpdate"
                  value={p.onUpdate}
                  choices={choicesOf(spec.parts, 'onUpdate', actionLabel)}
                  disabled={disabled}
                  onChange={(onUpdate) => set({ ...p, onUpdate })}
                />
              </Row>
              {p.deferrable !== undefined && (
                // i18n-new: when a foreign key is checked: at each statement, or at the end of the transaction
                <Row label={t('Checked')}>
                  <Choice
                    field="deferrable"
                    value={p.deferrable}
                    choices={deferrable}
                    disabled={disabled}
                    onChange={(d) => set({ ...p, deferrable: d })}
                  />
                </Row>
              )}
              {p.matchFull !== undefined && (
                <Check
                  field="matchFull"
                  checked={p.matchFull}
                  disabled={disabled}
                  onChange={(matchFull) => set({ ...p, matchFull })}
                >
                  {/* i18n-new: option of a foreign key over several columns: either all are NULL or none (MATCH FULL) */}
                  {t('All columns NULL or none (MATCH FULL)')}
                </Check>
              )}
            </>
          )}
          {p.type === 'foreign' && p.period !== undefined && (
            <Check
              field="period"
              checked={p.period}
              disabled={disabled}
              onChange={(period) => set({ ...p, period })}
            >
              {/* i18n-new: option of a foreign key whose last column is a range of time: the referenced rows must cover it (PERIOD) */}
              {t('The last column is a period the referenced rows must cover (PERIOD)')}
            </Check>
          )}
          {(p.type === 'foreign' || p.type === 'check') && p.notEnforced !== undefined && (
            <Check
              field="notEnforced"
              checked={p.notEnforced}
              disabled={disabled}
              onChange={(notEnforced) => set({ ...p, notEnforced })}
            >
              {/* i18n-new: option of a constraint: the server records it and does not check it (NOT ENFORCED) */}
              {t('Recorded, not checked (NOT ENFORCED)')}
            </Check>
          )}
          {(p.type === 'foreign' || p.type === 'check') && p.notValid !== undefined && (
            <Check
              field="notValid"
              checked={p.notValid}
              disabled={disabled}
              onChange={(notValid) => set({ ...p, notValid })}
            >
              {/* i18n-new: option of a constraint: existing rows are not checked now (NOT VALID); unticking it later validates them */}
              {t('Do not check existing rows yet (NOT VALID)')}
            </Check>
          )}
        </div>
      )}
    </Frame>
  )
}

// ── the key of an index ────────────────────────────────────────────────────────────────────────

function nullsLabel(place: string): string | null {
  switch (place) {
    case '':
      return t('Default')
    case 'first':
      // i18n-new: NULLs sort before other values in an index column
      return t('First')
    case 'last':
      // i18n-new: NULLs sort after other values in an index column
      return t('Last')
    default:
      return null
  }
}

function IndexColumnsBuilder({ spec, value, onChange, disabled, sql }: BuilderProps) {
  const fields = useContainerFields()
  const form = useParts<IndexKeyParts>({
    spec,
    value,
    onChange,
    filled: indexKeyFilled,
    start: () => blankOf<IndexKeyParts>(spec.parts, ''),
    // a row that is the name of a column is sent as the column, so the engine writes the name its way
    sent: (parts) => indexKeySent(parts, fields),
  })
  const listId = useId()
  // an engine that has no word for where NULLs sort gives no choices for it: the column is not shown
  const nullsChoices = choicesOf(spec.parts, 'nulls', nullsLabel)
  const placesNulls = nullsChoices.length > 0
  const rows = form.parts === null ? null : form.parts.columns
  const set = (next: IndexColumn[]) => form.set({ columns: next })
  const patch = (i: number, change: Partial<IndexColumn>) =>
    set((rows ?? []).map((r, j) => (j === i ? { ...r, ...change } : r)))
  const blankRow = (): IndexColumn =>
    blankOf<IndexKeyParts>(spec.parts, '').columns[0] ?? { expression: '', descending: false, nulls: '' }
  return (
    <Frame
      mode={form.mode}
      whole={form.whole}
      error={form.error}
      onAsText={(v) => void form.asText(v)}
      sql={sql}
      testId="index-builder"
    >
      {rows !== null && (
        <div className="space-y-2">
          <Table className="w-auto [&_td]:align-top" data-testid="index-columns">
            <thead>
              <tr>
                {/* i18n-new: heading of the parts of an index key: a column or an expression */}
                <th className="text-left">{t('Column or expression')}</th>
                <th className="text-left">{t('Order')}</th>
                {/* i18n-new: heading: where the NULLs of an index column sort */}
                {placesNulls && <th className="text-left">{t('NULLs')}</th>}
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the parts of a key are positional
                <tr key={i} data-index-column={i}>
                  <td>
                    <Input
                      className="w-72 font-mono text-xs"
                      value={r.expression}
                      list={listId}
                      disabled={disabled}
                      onChange={(e) => patch(i, { expression: e.target.value })}
                      data-field="expression"
                      autoComplete="off"
                      spellCheck={false}
                    />
                  </td>
                  <td>
                    <NativeSelect
                      value={r.descending ? 'desc' : 'asc'}
                      disabled={disabled}
                      onChange={(e) => patch(i, { descending: e.target.value === 'desc' })}
                      data-field="order"
                    >
                      <option value="asc">{t('Ascending')}</option>
                      <option value="desc">{t('Descending')}</option>
                    </NativeSelect>
                  </td>
                  {placesNulls && (
                    <td>
                      <Choice
                        field="nulls"
                        value={r.nulls ?? ''}
                        choices={nullsChoices}
                        disabled={disabled}
                        onChange={(nulls) => patch(i, { nulls })}
                      />
                    </td>
                  )}
                  <td>
                    {rows.length > 1 && (
                      <Button
                        size="sm"
                        variant="link"
                        className="text-error"
                        disabled={disabled}
                        onClick={() => set(rows.filter((_, j) => j !== i))}
                        data-action="remove"
                      >
                        {t('Remove')}
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
          <datalist id={listId}>
            {fields.map((f) => (
              <option key={f} value={f} />
            ))}
          </datalist>
          <Button
            size="sm"
            disabled={disabled}
            onClick={() => set([...rows, blankRow()])}
            data-testid="index-column-add"
          >
            <PmaIcon name="b_insrow" /> {/* i18n-new: adds a record (a column) to a list in a form */}
            {t('Add')}
          </Button>
        </div>
      )}
    </Frame>
  )
}

// ── routines ───────────────────────────────────────────────────────────────────────────────────

function varietyLabel(variety: string): string | null {
  return variety === 'function' ? t('Function') : variety === 'procedure' ? t('Procedure') : null
}

function volatilityLabel(v: string): string | null {
  switch (v) {
    case '':
      // i18n-new: a function whose result may differ on every call, or that changes data
      return t('Volatile')
    case 'stable':
      // i18n-new: a function whose result is the same within one statement
      return t('Stable')
    case 'immutable':
      // i18n-new: a function whose result depends on its arguments only
      return t('Immutable')
    default:
      return null
  }
}

function parallelLabel(v: string): string | null {
  switch (v) {
    case '':
      // i18n-new: a function that must not run in a parallel query
      return t('Unsafe')
    case 'restricted':
      // i18n-new: a function that may run in the leader of a parallel query only
      return t('Restricted')
    case 'safe':
      // i18n-new: a function that may run in parallel workers
      return t('Safe')
    default:
      return null
  }
}

function RoutineBuilder({ spec, value, onChange, disabled, sql }: BuilderProps) {
  const { mode, newName, namespace } = useFormContext()
  const varieties = choicesOf(spec.parts, 'variety', varietyLabel)
  // a kind of routine that starts without a result has none (a procedure)
  const returnsNothing = (variety: string) => blankOf<RoutineParts>(spec.parts, variety).returns === ''
  const form = useParts<RoutineParts>({
    spec,
    value,
    onChange,
    filled: (parts) => routineFilled(parts, returnsNothing(parts.variety)),
    start: () => blankOf<RoutineParts>(spec.parts, varieties[0]?.value ?? ''),
    // a new routine is named as the form's Name field names it: the engine writes the name
    named:
      mode === 'create' && newName !== null
        ? { name: newName, ...(namespace !== null ? { namespace } : {}) }
        : undefined,
    startsFilled: mode === 'create',
  })
  const langId = useId()
  const p = form.parts
  const set = form.set
  const patchArg = (i: number, change: Partial<RoutineArgument>) =>
    p !== null && set({ ...p, args: p.args.map((a, j) => (j === i ? { ...a, ...change } : a)) })
  return (
    <Frame
      mode={form.mode}
      whole={form.whole}
      error={form.error}
      onAsText={(v) => void form.asText(v)}
      sql={sql}
      testId="routine-builder"
    >
      {p !== null && (
        <div className="space-y-2">
          {mode === 'create' && (
            <Row label={t('Type')}>
              <Choice
                field="variety"
                value={p.variety}
                choices={varieties}
                disabled={disabled}
                onChange={(variety) => {
                  // what a routine of the other kind starts with, where this one has nothing of its own
                  const other = blankOf<RoutineParts>(spec.parts, variety)
                  set({
                    ...p,
                    variety,
                    returns: other.returns === '' ? '' : p.returns === '' ? other.returns : p.returns,
                    tag: other.tag,
                  })
                }}
              />
            </Row>
          )}
          <div>
            <div className="mb-1 text-[13px]">{t('Parameters')}</div>
            <Table className="w-auto [&_td]:align-top" data-testid="routine-args">
              <thead>
                <tr>
                  <th className="text-left">{t('Direction')}</th>
                  <th className="text-left">{t('Name')}</th>
                  <th className="text-left">{t('Type')}</th>
                  <th className="text-left">{t('Default')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {p.args.length === 0 && (
                  <tr>
                    <td colSpan={5} className="text-fg-muted">
                      {/* i18n-new: an empty list of records in a form (no column yet) */}
                      {t('None yet.')}
                    </td>
                  </tr>
                )}
                {p.args.map((a, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: arguments are positional
                  <tr key={i} data-arg={i}>
                    <td>
                      <Choice
                        field="mode"
                        value={a.mode}
                        choices={choicesOf(spec.parts, 'mode')}
                        disabled={disabled}
                        onChange={(m) => patchArg(i, { mode: m })}
                      />
                    </td>
                    <td>
                      <Input
                        className="w-40"
                        value={a.name}
                        disabled={disabled}
                        onChange={(e) => patchArg(i, { name: e.target.value })}
                        data-field="argName"
                      />
                    </td>
                    <td>
                      <Input
                        className="w-48"
                        value={a.type}
                        list={TYPE_LIST_ID}
                        disabled={disabled}
                        onChange={(e) => patchArg(i, { type: e.target.value })}
                        data-field="argType"
                        autoComplete="off"
                        spellCheck={false}
                      />
                    </td>
                    <td>
                      <Input
                        className="w-40 font-mono text-xs"
                        value={a.default}
                        disabled={disabled}
                        onChange={(e) => patchArg(i, { default: e.target.value })}
                        data-field="argDefault"
                      />
                    </td>
                    <td>
                      <Button
                        size="sm"
                        variant="link"
                        className="text-error"
                        disabled={disabled}
                        onClick={() => set({ ...p, args: p.args.filter((_, j) => j !== i) })}
                        data-action="remove"
                      >
                        {t('Remove')}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
            <Button
              size="sm"
              className="mt-1"
              disabled={disabled}
              onClick={() => set({ ...p, args: [...p.args, { mode: '', name: '', type: '', default: '' }] })}
              data-testid="routine-arg-add"
            >
              <PmaIcon name="b_insrow" /> {t('Add parameter')}
            </Button>
          </div>
          {!returnsNothing(p.variety) && (
            <Row label={t('Returns')}>
              <Input
                className="max-w-md"
                value={p.returns}
                list={TYPE_LIST_ID}
                disabled={disabled}
                onChange={(e) => set({ ...p, returns: e.target.value })}
                data-field="returns"
                autoComplete="off"
                spellCheck={false}
              />
              <div className="mt-0.5 text-xs text-fg-muted">
                {/* i18n-new: help under the result type of a function */}
                {t('A type, SETOF type, TABLE(name type, …), trigger or void.')}
              </div>
            </Row>
          )}
          <Row label={t('Language')}>
            <Input
              className="w-40"
              value={p.language}
              list={langId}
              disabled={disabled}
              onChange={(e) => set({ ...p, language: e.target.value })}
              data-field="language"
              autoComplete="off"
              spellCheck={false}
            />
            <datalist id={langId}>
              {choicesOf(spec.parts, 'language').map((l) => (
                <option key={l.value} value={l.value} />
              ))}
            </datalist>
          </Row>
          {!returnsNothing(p.variety) && (
            <>
              {/* i18n-new: whether a function's result can change for the same arguments (VOLATILE, STABLE, IMMUTABLE) */}
              <Row label={t('Volatility')}>
                <Choice
                  field="volatility"
                  value={p.volatility}
                  choices={choicesOf(spec.parts, 'volatility', volatilityLabel)}
                  disabled={disabled}
                  onChange={(volatility) => set({ ...p, volatility })}
                />
              </Row>
              {/* i18n-new: whether a function may run in parallel workers */}
              <Row label={t('Parallel')}>
                <Choice
                  field="parallel"
                  value={p.parallel}
                  choices={choicesOf(spec.parts, 'parallel', parallelLabel)}
                  disabled={disabled}
                  onChange={(parallel) => set({ ...p, parallel })}
                />
              </Row>
              <Check
                field="strict"
                checked={p.strict}
                disabled={disabled}
                onChange={(strict) => set({ ...p, strict })}
              >
                {/* i18n-new: option of a function: it is not called, and returns NULL, when an argument is NULL */}
                {t('Returns NULL on a NULL argument (STRICT)')}
              </Check>
            </>
          )}
          <Check
            field="securityDefiner"
            checked={p.securityDefiner}
            disabled={disabled}
            onChange={(securityDefiner) => set({ ...p, securityDefiner })}
          >
            {/* i18n-new: option of a routine: it runs with the privileges of its owner, not of the caller */}
            {t('Runs as its owner (SECURITY DEFINER)')}
          </Check>
          {(p.other !== '' || p.cost !== '' || p.leakproof) && (
            // i18n-new: attributes of a routine the form has no field for, shown as SQL
            <Row label={t('Other attributes')}>
              <Textarea
                rows={Math.max(1, p.other.split('\n').length)}
                className="w-full max-w-xl font-mono text-xs"
                value={[p.leakproof ? 'LEAKPROOF' : '', p.cost, p.other].filter((x) => x !== '').join('\n')}
                disabled
                readOnly
                data-field="other"
              />
              <div className="mt-0.5 text-xs text-fg-muted">
                {/* i18n-new: help under the attributes of a routine the form cannot change */}
                {t('Kept as they are. Switch to SQL to change them.')}
              </div>
            </Row>
          )}
          {/* i18n-new: the code of a function or procedure */}
          <Row label={t('Body')}>
            <Textarea
              rows={10}
              className="w-full font-mono text-xs"
              value={p.body}
              disabled={disabled}
              onChange={(e) => set({ ...p, body: e.target.value })}
              data-field="body"
              spellCheck={false}
            />
          </Row>
        </div>
      )}
    </Frame>
  )
}
