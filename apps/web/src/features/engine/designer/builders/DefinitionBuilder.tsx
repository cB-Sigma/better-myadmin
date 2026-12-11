import { Button, Input, NativeCheckbox, NativeSelect, PmaIcon, Table, Textarea } from '@bettermyadmin/ui'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useEffect, useId, useState } from 'react'
import { adminKey } from '../../../../lib/engine/admin.ts'
import { engineApi } from '../../../../lib/engine/api.ts'
import { t } from '../../../../lib/i18n'
import { TYPE_LIST_ID, useFormContext } from '../context.tsx'
import {
  type ConstraintParts,
  type Deferrable,
  FOREIGN_ACTIONS,
  type ForeignAction,
  blankConstraint,
  composeConstraint,
  constraintComplete,
  parseConstraint,
} from './constraint.ts'
import { type IndexColumn, blankIndexColumn, composeIndexColumns, parseIndexColumns } from './indexColumns.ts'
import {
  type RoutineArgument,
  type RoutineParts,
  blankRoutine,
  composeRoutine,
  parseRoutine,
  routineComplete,
} from './routine.ts'
import { sqlName } from './sqltext.ts'

/**
 * Structured editors for definitions an engine describes as one text field: a constraint, the key
 * of an index, a routine. Each reads the text into parts and writes the parts back as text; where
 * the text has something the parts cannot carry it is edited as SQL, and a person can always choose
 * to. They know PostgreSQL's way of printing definitions, so they are offered only on a server that
 * speaks it (docs/architecture/18-multi-engine.md, designer pages).
 */

interface BuilderProps {
  value: string
  onChange: (value: string) => void
  disabled: boolean
  /** The plain text field, shown when the definition is edited as SQL. */
  sql: ReactNode
}

/** The structured editor of a field of a kind, if there is one. */
export function builderFor(kind: string, field: string): ((p: BuilderProps) => ReactNode) | null {
  if (kind === 'constraint' && field === 'definition') return ConstraintBuilder
  if (kind === 'index' && field === 'columns') return IndexColumnsBuilder
  if (kind === 'function' && field === 'definition') return RoutineBuilder
  return null
}

/** The switch between the parts and the text, and the reason when only the text is possible. */
function Frame({
  asSql,
  onAsSql,
  forced,
  sql,
  children,
  testId,
}: {
  asSql: boolean
  onAsSql: (v: boolean) => void
  /** The definition has something the parts cannot carry. */
  forced: boolean
  sql: ReactNode
  children: ReactNode
  testId: string
}) {
  return (
    <div className="space-y-2" data-testid={testId} data-mode={asSql || forced ? 'sql' : 'parts'}>
      {forced ? (
        <p className="text-xs text-fg-muted" data-testid="builder-forced">
          {/* i18n-new: under a definition the structured form cannot show in parts */}
          {t('This definition has parts the form has no fields for; it is edited as SQL.')}
        </p>
      ) : (
        // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
        <label className="flex w-fit items-center gap-1.5 text-[13px]">
          <NativeCheckbox
            checked={asSql}
            onChange={(e) => onAsSql(e.target.checked)}
            data-testid="builder-as-sql"
          />
          {/* i18n-new: switch of a structured form (constraint, index, function) to typing the SQL itself */}
          {t('Edit as SQL')}
        </label>
      )}
      {asSql || forced ? sql : children}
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

function constraintTypes(): { value: ConstraintParts['type']; label: string }[] {
  return [
    // i18n-new: kind of constraint: the columns that identify a row
    { value: 'primary', label: t('Primary key') },
    { value: 'unique', label: t('Unique') },
    // i18n-new: kind of constraint: columns that must match a row of another table
    { value: 'foreign', label: t('Foreign key') },
    // i18n-new: kind of constraint: a condition every row must meet
    { value: 'check', label: t('Check') },
  ]
}

function actionLabel(a: ForeignAction): string {
  switch (a) {
    case 'NO ACTION':
      // i18n-new: what happens to referencing rows when the referenced row changes: the change is refused at the end of the statement
      return t('Refuse (NO ACTION)')
    case 'RESTRICT':
      // i18n-new: what happens to referencing rows when the referenced row changes: the change is refused at once
      return t('Refuse at once (RESTRICT)')
    case 'CASCADE':
      // i18n-new: what happens to referencing rows when the referenced row changes: they change or go with it
      return t('Do the same (CASCADE)')
    case 'SET NULL':
      // i18n-new: what happens to referencing rows when the referenced row changes: their columns become NULL
      return t('Set to NULL')
    case 'SET DEFAULT':
      // i18n-new: what happens to referencing rows when the referenced row changes: their columns take their default
      return t('Set to the default')
  }
}

/** The tables of the database a foreign key can point at, as SQL names them, with their columns. */
function useTargets(): { name: string; short: string; fields: string[] }[] {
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
    .map((c) => {
      const schema = c.ref.path.find((p) => p.kind === 'schema')?.name
      const table = c.ref.path.at(-1)?.name ?? ''
      return {
        name: schema === undefined ? sqlName(table) : `${sqlName(schema)}.${sqlName(table)}`,
        short: sqlName(table),
        fields: c.fields,
      }
    })
}

function ConstraintBuilder({ value, onChange, disabled, sql }: BuilderProps) {
  const { mode } = useFormContext()
  const read = value.trim() === '' ? blankConstraint('primary') : parseConstraint(value)
  const [parts, setParts] = useState<ConstraintParts | null>(read)
  const [asSql, setAsSql] = useState(false)
  const fields = useContainerFields()
  const targets = useTargets()
  const listId = useId()
  // a definition typed as SQL is read again when the parts are asked for
  const toParts = (want: boolean) => {
    if (want) return setAsSql(true)
    const again = value.trim() === '' ? (parts ?? blankConstraint('primary')) : parseConstraint(value)
    setParts(again)
    setAsSql(false)
  }
  const forced = (asSql ? parseConstraint(value) : parts) === null && value.trim() !== ''
  const set = (next: ConstraintParts) => {
    setParts(next)
    // an unfinished constraint is no definition yet: the form waits for the rest
    onChange(constraintComplete(next) ? composeConstraint(next) : '')
  }
  const p = parts
  const target =
    p?.type === 'foreign' ? targets.find((x) => x.name === p.table || x.short === p.table) : undefined
  return (
    <Frame asSql={asSql} onAsSql={toParts} forced={forced} sql={sql} testId="constraint-builder">
      {p !== null && (
        <div className="space-y-2">
          <Row label={t('Type')}>
            <NativeSelect
              value={p.type}
              disabled={disabled || mode === 'alter'}
              onChange={(e) => set(blankConstraint(e.target.value as ConstraintParts['type']))}
              data-field="constraintType"
            >
              {constraintTypes().map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </NativeSelect>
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
          {(p.type === 'primary' || p.type === 'unique') && (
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
          {p.type === 'unique' && (
            <Check
              field="nullsNotDistinct"
              checked={p.nullsNotDistinct}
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
              <Check
                field="noInherit"
                checked={p.noInherit}
                disabled={disabled}
                onChange={(noInherit) => set({ ...p, noInherit })}
              >
                {/* i18n-new: option of a CHECK constraint: tables that inherit from this one do not get it */}
                {t('Not for inheriting tables (NO INHERIT)')}
              </Check>
            </>
          )}
          {p.type === 'foreign' && (
            <>
              {/* i18n-new: the table a foreign key points at */}
              <Row label={t('References table')}>
                <Input
                  className="max-w-md"
                  value={p.table}
                  list={listId}
                  disabled={disabled}
                  onChange={(e) => set({ ...p, table: e.target.value, refColumns: [] })}
                  data-field="table"
                  autoComplete="off"
                  spellCheck={false}
                />
                <datalist id={listId}>
                  {targets.map((x) => (
                    <option key={x.name} value={x.name} />
                  ))}
                </datalist>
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
              <Row label="ON DELETE">
                <NativeSelect
                  value={p.onDelete}
                  disabled={disabled}
                  onChange={(e) => set({ ...p, onDelete: e.target.value as ForeignAction })}
                  data-field="onDelete"
                >
                  {FOREIGN_ACTIONS.map((a) => (
                    <option key={a} value={a}>
                      {actionLabel(a)}
                    </option>
                  ))}
                </NativeSelect>
              </Row>
              <Row label="ON UPDATE">
                <NativeSelect
                  value={p.onUpdate}
                  disabled={disabled}
                  onChange={(e) => set({ ...p, onUpdate: e.target.value as ForeignAction })}
                  data-field="onUpdate"
                >
                  {FOREIGN_ACTIONS.map((a) => (
                    <option key={a} value={a}>
                      {actionLabel(a)}
                    </option>
                  ))}
                </NativeSelect>
              </Row>
              {/* i18n-new: when a foreign key is checked: at each statement, or at the end of the transaction */}
              <Row label={t('Checked')}>
                <NativeSelect
                  value={p.deferrable}
                  disabled={disabled}
                  onChange={(e) => set({ ...p, deferrable: e.target.value as Deferrable })}
                  data-field="deferrable"
                >
                  {/* i18n-new: a constraint is checked at the end of each statement */}
                  <option value="">{t('After each statement')}</option>
                  {/* i18n-new: a constraint is checked after each statement, and a transaction may put it off */}
                  <option value="DEFERRABLE">{t('After each statement; can be deferred')}</option>
                  {/* i18n-new: a constraint is checked when the transaction commits */}
                  <option value="DEFERRABLE INITIALLY DEFERRED">{t('At the end of the transaction')}</option>
                </NativeSelect>
              </Row>
              <Check
                field="matchFull"
                checked={p.matchFull}
                disabled={disabled}
                onChange={(matchFull) => set({ ...p, matchFull })}
              >
                {/* i18n-new: option of a foreign key over several columns: either all are NULL or none (MATCH FULL) */}
                {t('All columns NULL or none (MATCH FULL)')}
              </Check>
            </>
          )}
          {(p.type === 'foreign' || p.type === 'check') && (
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

function IndexColumnsBuilder({ value, onChange, disabled, sql }: BuilderProps) {
  const read = parseIndexColumns(value)
  const [rows, setRows] = useState<IndexColumn[] | null>(
    read !== null && read.length === 0 ? [blankIndexColumn()] : read,
  )
  const [asSql, setAsSql] = useState(false)
  const fields = useContainerFields()
  const listId = useId()
  const toParts = (want: boolean) => {
    if (want) return setAsSql(true)
    const again = parseIndexColumns(value)
    setRows(again !== null && again.length === 0 ? [blankIndexColumn()] : again)
    setAsSql(false)
  }
  const forced = (asSql ? parseIndexColumns(value) : rows) === null
  const set = (next: IndexColumn[]) => {
    setRows(next)
    onChange(composeIndexColumns(next))
  }
  const patch = (i: number, change: Partial<IndexColumn>) =>
    set((rows ?? []).map((r, j) => (j === i ? { ...r, ...change } : r)))
  return (
    <Frame asSql={asSql} onAsSql={toParts} forced={forced} sql={sql} testId="index-builder">
      {rows !== null && (
        <div className="space-y-2">
          <Table className="w-auto [&_td]:align-top" data-testid="index-columns">
            <thead>
              <tr>
                {/* i18n-new: heading of the parts of an index key: a column or an expression */}
                <th className="text-left">{t('Column or expression')}</th>
                <th className="text-left">{t('Order')}</th>
                {/* i18n-new: heading: where the NULLs of an index column sort */}
                <th className="text-left">{t('NULLs')}</th>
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
                  <td>
                    <NativeSelect
                      value={r.nulls}
                      disabled={disabled}
                      onChange={(e) => patch(i, { nulls: e.target.value as IndexColumn['nulls'] })}
                      data-field="nulls"
                    >
                      <option value="">{t('Default')}</option>
                      {/* i18n-new: NULLs sort before other values in an index column */}
                      <option value="FIRST">{t('First')}</option>
                      {/* i18n-new: NULLs sort after other values in an index column */}
                      <option value="LAST">{t('Last')}</option>
                    </NativeSelect>
                  </td>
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
              <option key={f} value={sqlName(f)} />
            ))}
          </datalist>
          <Button
            size="sm"
            disabled={disabled}
            onClick={() => set([...rows, blankIndexColumn()])}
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

const LANGUAGES = ['sql', 'plpgsql']

function RoutineBuilder({ value, onChange, disabled, sql }: BuilderProps) {
  const { mode } = useFormContext()
  const newName = useNewRoutineName()
  const read = value.trim() === '' ? blankRoutine(newName ?? '') : parseRoutine(value)
  const [parts, setParts] = useState<RoutineParts | null>(read)
  const [asSql, setAsSql] = useState(false)
  const langId = useId()
  const toParts = (want: boolean) => {
    if (want) return setAsSql(true)
    const again = value.trim() === '' ? (parts ?? blankRoutine(newName ?? '')) : parseRoutine(value)
    setParts(again)
    setAsSql(false)
  }
  const forced = (asSql ? parseRoutine(value) : parts) === null && value.trim() !== ''
  const set = (next: RoutineParts) => {
    setParts(next)
    onChange(routineComplete(next) ? composeRoutine(next) : '')
  }
  // a new routine's statement names it as the form's Name field does
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new name writes the statement again
  useEffect(() => {
    if (mode !== 'create' || asSql || parts === null || newName === null || parts.name === newName) return
    set({ ...parts, name: newName })
  }, [newName, mode, asSql])
  // a new routine starts as a complete statement
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the form opens
  useEffect(() => {
    if (mode === 'create' && value.trim() === '' && parts !== null && routineComplete(parts))
      onChange(composeRoutine(parts))
  }, [])
  const p = parts
  const patchArg = (i: number, change: Partial<RoutineArgument>) =>
    p !== null && set({ ...p, args: p.args.map((a, j) => (j === i ? { ...a, ...change } : a)) })
  return (
    <Frame asSql={asSql} onAsSql={toParts} forced={forced} sql={sql} testId="routine-builder">
      {p !== null && (
        <div className="space-y-2">
          {mode === 'create' && (
            <Row label={t('Type')}>
              <NativeSelect
                value={p.variety}
                disabled={disabled}
                onChange={(e) => {
                  const variety = e.target.value as RoutineParts['variety']
                  set({
                    ...p,
                    variety,
                    returns: variety === 'PROCEDURE' ? '' : p.returns === '' ? 'integer' : p.returns,
                    tag: variety === 'PROCEDURE' ? '$procedure$' : '$function$',
                  })
                }}
                data-field="variety"
              >
                <option value="FUNCTION">{t('Function')}</option>
                <option value="PROCEDURE">{t('Procedure')}</option>
              </NativeSelect>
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
                      <NativeSelect
                        value={a.mode}
                        disabled={disabled}
                        onChange={(e) => patchArg(i, { mode: e.target.value as RoutineArgument['mode'] })}
                        data-field="mode"
                      >
                        <option value="">IN</option>
                        <option value="OUT">OUT</option>
                        <option value="INOUT">INOUT</option>
                        <option value="VARIADIC">VARIADIC</option>
                      </NativeSelect>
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
          {p.variety === 'FUNCTION' && (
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
              {LANGUAGES.map((l) => (
                <option key={l} value={l} />
              ))}
            </datalist>
          </Row>
          {p.variety === 'FUNCTION' && (
            <>
              {/* i18n-new: whether a function's result can change for the same arguments (VOLATILE, STABLE, IMMUTABLE) */}
              <Row label={t('Volatility')}>
                <NativeSelect
                  value={p.volatility}
                  disabled={disabled}
                  onChange={(e) => set({ ...p, volatility: e.target.value as RoutineParts['volatility'] })}
                  data-field="volatility"
                >
                  {/* i18n-new: a function whose result may differ on every call, or that changes data */}
                  <option value="">{t('Volatile')}</option>
                  {/* i18n-new: a function whose result is the same within one statement */}
                  <option value="STABLE">{t('Stable')}</option>
                  {/* i18n-new: a function whose result depends on its arguments only */}
                  <option value="IMMUTABLE">{t('Immutable')}</option>
                </NativeSelect>
              </Row>
              {/* i18n-new: whether a function may run in parallel workers */}
              <Row label={t('Parallel')}>
                <NativeSelect
                  value={p.parallel}
                  disabled={disabled}
                  onChange={(e) => set({ ...p, parallel: e.target.value as RoutineParts['parallel'] })}
                  data-field="parallel"
                >
                  {/* i18n-new: a function that must not run in a parallel query */}
                  <option value="">{t('Unsafe')}</option>
                  {/* i18n-new: a function that may run in the leader of a parallel query only */}
                  <option value="RESTRICTED">{t('Restricted')}</option>
                  {/* i18n-new: a function that may run in parallel workers */}
                  <option value="SAFE">{t('Safe')}</option>
                </NativeSelect>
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

/** The name a new routine's statement writes: the schema of the form and the Name field. */
function useNewRoutineName(): string | null {
  return useFormContext().newName
}
