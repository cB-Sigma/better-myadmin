import type {
  ColumnFormOptions,
  ColumnOrig,
  DdlResponse,
  FormIndex,
  Partitioning,
} from '@bettermyadmin/contracts'
import { typeGroupLabel } from '@bettermyadmin/mysql-types'
import {
  Button,
  DocLink,
  Hint,
  MessageBox,
  Modal,
  MySqlDocLink,
  Panel,
  PanelBody,
  PmaIcon,
  PreviewSqlDialog,
  buttonVariants,
  showMessage,
} from '@bettermyadmin/ui'
import { Link, useParams } from '@tanstack/react-router'
import { Fragment, type ReactNode, useState } from 'react'
import { errorMessage } from '../../../lib/api'
import { pgettext, t } from '../../../lib/i18n'
import { useFormLock } from '../../shell/page-chrome'
import { AddIndexFormDialog, IndexTypeDialog } from './AddIndexDialog'
import { CentralColumnPicker } from './CentralColumnPicker'
import { PartitionEditor } from './PartitionEditor'
import {
  type DraftIndex,
  type IndexChoice,
  emptyIndexLists,
  formIndexes,
  indexLabels,
  parseDataIndex,
  removeColumnFromIndex,
  setIndex,
} from './advanced-index'

/**
 * The column definition form shared by Create table, Add column(s) and Change column(s).
 *
 * pma: resources/templates/columns_definitions/column_definitions_form.twig,
 *      table_fields_definitions.twig, column_attributes.twig;
 *      resources/js/modules/functions.ts::checkTableEditForm, checkReservedWordColumns,
 *      onloadEnumSetEditor; resources/js/table/structure.ts (append_fields_form submit)
 */

export interface ColumnRow {
  name: string
  type: string
  length: string
  defaultType: string
  defaultValue: string
  collation: string
  attribute: string
  null: boolean
  autoIncrement: boolean
  comments: string
  virtuality: string
  expression: string
  moveTo: string
  adjustPrivileges: boolean
  /** create/add: the Index select (none, primary, unique, index, fulltext, spatial) */
  key: string
  /** the select's `data-index` ("unique,0"): the form index the row was added to (indexes.ts) */
  dataIndex?: string
  orig?: ColumnOrig
  moveOptions?: Array<{ value: string; after: string | null; disabled: boolean }>
  /** the MIME columns (only when the form shows them) */
  mime?: MimeValues
  /** change form before MySQL 5.6.6: a column bound in a foreign key (checkChildForeignReferences) */
  status?: { isEditable: boolean; isReferenced: boolean; isForeignKey: boolean; references: string[] }
}

/** pma: columns_definitions/column_name.twig, the name input's title */
export function columnNameTitle(status: ColumnRow['status']): string {
  let title = ''
  if (status !== undefined) {
    if (status.isReferenced) title += t('Referenced by %s.', status.references.join(','))
    if (status.isForeignKey) {
      if (title !== '') title += '\n'
      title += t('Is a foreign key.')
    }
  }
  return title === '' ? t('Column') : title
}

export interface MimeValues {
  mimetype: string
  transformation: string
  transformationOptions: string
  inputTransformation: string
  inputTransformationOptions: string
}

/** create / add: no `move_columns`, the new column counts as the first (current_index 0) */
const NO_MOVE: NonNullable<ColumnRow['moveOptions']> = [
  { value: '', after: null, disabled: false },
  { value: '-first', after: null, disabled: true },
]

const EMPTY_MIME: MimeValues = {
  mimetype: '',
  transformation: '',
  transformationOptions: '',
  inputTransformation: '',
  inputTransformationOptions: '',
}

/** the transformation options hint of table_fields_definitions.twig (show_hint) */
function TransformationOptionsHint() {
  return (
    <Hint
      message={t(
        "Please enter the values for transformation options using this format: 'a', 100, b,'c'…<br>If you ever need to put a backslash (\"\\\") or a single quote (\"'\") amongst those values, precede it with a backslash (for example '\\\\xyz' or 'a\\'b').",
      ).replace('<br>', '\n')}
    />
  )
}

export const emptyRow = (): ColumnRow => ({
  name: '',
  // the type select shows its first option
  type: 'INT',
  length: '',
  defaultType: 'NONE',
  defaultValue: '',
  collation: '',
  attribute: '',
  null: false,
  autoIncrement: false,
  comments: '',
  virtuality: '',
  expression: '',
  moveTo: '',
  adjustPrivileges: false,
  key: 'none',
})

/**
 * submit_num_fields: `count` (at least one) empty rows after the typed ones, which keep every value
 * (ColumnsDefinition::displayForm with regenerate: name, type, comment and the five MIME values of
 * each posted row; the new rows have no comment or MIME settings).
 */
export function withAddedRows(rows: readonly ColumnRow[], count: number): ColumnRow[] {
  return [...rows, ...Array.from({ length: Math.max(1, count) }, emptyRow)]
}

export interface TableOptions {
  table: string
  comment: string
  collation: string
  engine: string
  connection: string
  partitioning: Partitioning
}

export type FormMode = 'create' | 'add' | 'change'

const LENGTH_REQUIRED = ['VARCHAR', 'CHAR', 'BIT', 'VARBINARY', 'BINARY']
const NUM_TYPES = ['TINYINT', 'SMALLINT', 'MEDIUMINT', 'INT', 'BIGINT', 'FLOAT', 'DOUBLE', 'DECIMAL']

/**
 * pma: functions.ts::checkTableEditForm — the problem, or null when the form is valid: an `alert`,
 * or (an attribute a type does not take) an error notification (ajaxShowMessage)
 */
export function checkTableEditForm(
  rows: ColumnRow[],
  mode: FormMode,
  table: string,
): { text: string; notify: boolean } | null {
  let atLeastOne = false
  for (const r of rows) {
    if (LENGTH_REQUIRED.includes(r.type) && Number.isNaN(Number.parseInt(r.length, 10)) && r.name !== '') {
      return { text: t('Please enter a valid length!'), notify: false }
    }
    const attr = r.attribute.toUpperCase()
    if (
      (attr === 'UNSIGNED' || attr === 'UNSIGNED ZEROFILL' || attr === 'ZEROFILL') &&
      !NUM_TYPES.includes(r.type.toUpperCase()) &&
      r.name !== ''
    ) {
      return {
        text: `${r.type.toUpperCase()} ${t('does not support the UNSIGNED attribute.')}`,
        notify: true,
      }
    }
    if (r.name.trim() !== '') atLeastOne = true
  }
  if (!atLeastOne) return { text: t('Missing value in the form!'), notify: false }
  if (mode === 'create' && table === '') return { text: t('Missing value in the form!'), notify: false }
  return null
}

/** Parses an ENUM/SET value list ('a','b\'c','d''e') like onloadEnumSetEditor. */
export function parseEnumValues(s: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < s.length) {
    while (i < s.length && (s[i] === ',' || s[i] === ' ')) i++
    if (s[i] !== "'") {
      const end = s.indexOf(',', i)
      const raw = (end < 0 ? s.slice(i) : s.slice(i, end)).trim()
      if (raw !== '') out.push(raw)
      if (end < 0) break
      i = end
      continue
    }
    i++
    let v = ''
    while (i < s.length) {
      const c = s[i] as string
      if (c === '\\' && i + 1 < s.length) {
        v += s[i + 1]
        i += 2
      } else if (c === "'" && s[i + 1] === "'") {
        v += "'"
        i += 2
      } else if (c === "'") {
        i++
        break
      } else {
        v += c
        i++
      }
    }
    out.push(v)
  }
  return out
}

/** Writes the values back: `\` → `\\`, `'` → `''`. */
export function formatEnumValues(values: string[]): string {
  return values
    .filter((v) => v !== '')
    .map((v) => `'${v.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`)
    .join(',')
}

/** The ENUM/SET values editor (functions.ts `a.open_enum_editor`). */
export function EnumEditor({
  value,
  column,
  onClose,
  onSave,
}: { value: string; column: string; onClose: () => void; onSave: (v: string) => void }) {
  const initial = parseEnumValues(value)
  const [values, setValues] = useState<string[]>(initial.length > 0 ? initial : ['', '', '', ''])
  const [add, setAdd] = useState(1)
  return (
    <Modal
      title={t('ENUM/SET editor')}
      open
      onClose={onClose}
      footer={
        <>
          <Button id="enumEditorGoButton" variant="primary" onClick={() => onSave(formatEnumValues(values))}>
            {t('Go')}
          </Button>
          <Button onClick={onClose}>{t('Close')}</Button>
        </>
      }
    >
      <Panel
        id="enum_editor"
        title={column === '' ? t('Values for a new column') : t('Values for column %s', `"${column}"`)}
        footer={
          <div className="flex items-center gap-2 text-sm">
            {/* the slider (1 to 9) and "Add %d value(s)" (input.add_value) */}
            <input
              type="range"
              className="slider"
              min={1}
              max={9}
              aria-label={t('Add %d value(s)', add)}
              value={add}
              onChange={(e) => setAdd(Number(e.target.value))}
            />
            <form
              onSubmit={(e) => {
                e.preventDefault()
                setValues([...values, ...Array.from({ length: add }, () => '')])
              }}
            >
              <input
                type="submit"
                className={`add_value ${buttonVariants({ variant: 'primary' })}`}
                value={t('Add %d value(s)', add)}
              />
            </form>
          </div>
        }
      >
        <PanelBody>
          <p className="mb-2 text-sm">
            <PmaIcon name="s_notice" /> {t('Enter each value in a separate field.')}
          </p>
          <table className="values w-full text-sm">
            <tbody>
              {values.map((v, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: editable value rows
                <tr key={i}>
                  <td className="py-0.5">
                    {/* the editor's inputs have no label in phpMyAdmin either */}
                    <input
                      type="text"
                      className="input"
                      value={v}
                      onChange={(e) => setValues(values.map((x, j) => (j === i ? e.target.value : x)))}
                    />
                  </td>
                  <td className="drop px-1">
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => setValues(values.filter((_, j) => j !== i))}
                    >
                      <PmaIcon name="b_drop" alt={t('Drop')} />
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </PanelBody>
      </Panel>
    </Modal>
  )
}

export function TypeSelect({
  options,
  value,
  onChange,
  name,
  label,
  disabled = false,
}: {
  options: Pick<ColumnFormOptions, 'types'>
  value: string
  onChange: (v: string) => void
  name: string
  /** accessible name ('' for none, as in phpMyAdmin's central columns add row); default "Type" */
  label?: string
  disabled?: boolean
}) {
  const groups: Array<{ group: string | null; items: ColumnFormOptions['types'] }> = []
  for (const o of options.types) {
    const last = groups.at(-1)
    if (last !== undefined && last.group === o.group) last.items.push(o)
    else groups.push({ group: o.group, items: [o] })
  }
  const opt = (o: ColumnFormOptions['types'][number], i: number) =>
    'separator' in o ? (
      <option key={`sep${i}`} disabled>
        -
      </option>
    ) : (
      <option
        key={`${o.group}-${o.type}`}
        value={o.type}
        title={o.description}
        data-length-restricted={o.lengthRestricted ? '1' : '0'}
      >
        {o.type}
      </option>
    )
  return (
    <select
      className="input column_type"
      name={name}
      aria-label={label ?? t('Type')}
      disabled={disabled}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    >
      {groups.map((g, gi) =>
        g.group === null ? (
          <Fragment
            // biome-ignore lint/suspicious/noArrayIndexKey: the top-level group has no label
            key={`top${gi}`}
          >
            {g.items.map(opt)}
          </Fragment>
        ) : (
          <optgroup key={g.group} label={typeGroupLabel(g.group, pgettext)}>
            {g.items.map(opt)}
          </optgroup>
        ),
      )}
    </select>
  )
}

/** Collation dropdown (empty option + one optgroup per charset). */
export function CollationSelect({
  options,
  value,
  onChange,
  name,
  label,
}: {
  options: ColumnFormOptions
  value: string
  onChange: (v: string) => void
  name: string
  label: string
}) {
  return (
    <select
      className="input collation-select"
      name={name}
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      lang="en"
      dir="ltr"
    >
      <option value="" />
      {options.charsets.map((cs) => (
        <optgroup key={cs.name} label={cs.name} title={cs.description}>
          {cs.collations.map((c) => (
            <option key={c.name} value={c.name} title={c.description}>
              {c.name}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  )
}

export function ColumnForm({
  mode,
  options,
  rows,
  setRows,
  tableOptions,
  setTableOptions,
  submit,
  reservedCheck,
  onDone,
  header,
  defaultNumFields = 1,
  normalization,
}: {
  mode: FormMode
  options: ColumnFormOptions
  rows: ColumnRow[]
  setRows: (rows: ColumnRow[]) => void
  tableOptions?: TableOptions
  setTableOptions?: (o: TableOptions) => void
  /** runs (or previews with dryRun) the form */
  submit: (dryRun: boolean, online: boolean, indexes: FormIndex[]) => Promise<DdlResponse>
  reservedCheck: (names: string[]) => Promise<{ reserved: boolean; message: string }>
  onDone: (r: DdlResponse) => void
  header?: ReactNode
  defaultNumFields?: number
  /**
   * The normalization wizard's #newCols grid (Normalization::getHtmlForCreateNewColumn): the
   * columns only (no Index column, table options, online transaction or Preview SQL), saved by
   * `#saveSplit` / `#saveNewPrimary` with `#cancelSplit`; an empty first name only takes the focus.
   */
  normalization?: { saveId: 'saveSplit' | 'saveNewPrimary'; onCancel: () => void }
}) {
  const [online, setOnline] = useState(false)
  const [preview, setPreview] = useState<string | null>(null)
  const [enumFor, setEnumFor] = useState<number | null>(null)
  const [pickFor, setPickFor] = useState<number | null>(null)
  // form.create_table_form / append_fields_form are lock-page forms (AJAX.lockPageHandler)
  const lockRef = useFormLock()
  const [busy, setBusy] = useState(false)
  const [addCount, setAddCount] = useState(defaultNumFields)
  // submit_num_fields: the form gets more column rows
  const addFields = () => setRows(withAddedRows(rows, addCount))

  const update = (i: number, patch: Partial<ColumnRow>) =>
    setRows(
      rows.map((r, j) => {
        if (j !== i) return r
        const next = { ...r, ...patch }
        // resetAttributeForNonNumericType (select.column_type change): UNSIGNED / ZEROFILL go with a
        // non-numeric type
        if (
          patch.type !== undefined &&
          !NUM_TYPES.includes(patch.type.toUpperCase()) &&
          ['UNSIGNED', 'UNSIGNED ZEROFILL', 'ZEROFILL'].includes(next.attribute.toUpperCase())
        )
          next.attribute = ''
        return next
      }),
    )

  // ---- the form's indexes (indexes.ts): the Index selects open #addIndexModal
  const [lists, setLists] = useState(emptyIndexLists)
  const [pending, setPending] = useState<
    | {
        kind: 'form'
        choice: IndexChoice
        arrayIndex: number
        colIndex: number
        targets: number[]
        initial: DraftIndex
      }
    | { kind: 'type'; choice: IndexChoice; colIndex: number }
    | null
  >(null)
  const names = rows.map((r) => r.name)
  const labels = indexLabels(lists, names)
  const newIndex = (choice: IndexChoice): DraftIndex => ({
    keyName: choice === 'primary' ? 'PRIMARY' : '',
    comment: '',
    choice: choice.toUpperCase() as DraftIndex['choice'],
    keyBlockSize: '',
    parser: '',
    type: '',
    columns: [],
  })
  /** addColumnToIndex: store the index, point the row's select at it */
  const addColumnToIndex = (
    base: ColumnRow[],
    choice: IndexChoice,
    arrayIndex: number,
    colIndex: number,
    index: DraftIndex,
  ) => {
    let l = lists
    let at = arrayIndex
    if (colIndex >= 0) {
      const before = l[choice].length
      l = removeColumnFromIndex(l, base[colIndex]?.dataIndex, colIndex)
      const prev = parseDataIndex(base[colIndex]?.dataIndex)
      if (prev?.choice === choice && l[choice].length < before && prev.arrayIndex < at) at--
    }
    at = Math.min(at, l[choice].length)
    setLists(setIndex(l, choice, at, index))
    return colIndex >= 0
      ? base.map((r, j) => (j === colIndex ? { ...r, dataIndex: `${choice},${at}` } : r))
      : base
  }
  /** change select[name*="field_key"] (showDialog false: the A_I box adds to PRIMARY without a dialog) */
  const keyChanged = (base: ColumnRow[], i: number, value: string, showDialog: boolean): ColumnRow[] => {
    const row = base[i]
    if (row === undefined) return base
    if (value === 'none') {
      setLists(removeColumnFromIndex(lists, row.dataIndex, i))
      return base.map((r, j) => (j === i ? { ...r, key: 'none', dataIndex: '' } : r))
    }
    const choice = value as IndexChoice
    const next = base.map((r, j) => (j === i ? { ...r, key: value } : r))
    const source = lists[choice]
    const existing = source[0]
    if (source.length === 0 || (choice === 'primary' && existing !== undefined)) {
      const initial = existing !== undefined && choice === 'primary' ? existing : newIndex(choice)
      const targets = [...initial.columns.map((c) => c.colIndex), i]
      if (!showDialog) {
        return addColumnToIndex(next, choice, 0, i, {
          ...initial,
          columns: targets.map((c) => ({ colIndex: c, size: '' })),
        })
      }
      setPending({ kind: 'form', choice, arrayIndex: 0, colIndex: i, targets, initial })
      return next
    }
    setPending({ kind: 'type', choice, colIndex: i })
    return next
  }
  /** #addIndexModalCancelButton: the select goes back to the index it was in (or ---) */
  const cancelIndex = (colIndex: number) => {
    setPending(null)
    if (colIndex < 0) return
    update(colIndex, { key: parseDataIndex(rows[colIndex]?.dataIndex)?.choice ?? 'none' })
  }
  const targetsOf = (cols: number[]) =>
    cols.map((c) => ({ name: rows[c]?.name ?? '', type: (rows[c]?.type ?? '').toLowerCase(), colIndex: c }))

  const run = async (dryRun: boolean) => {
    if (normalization !== undefined) {
      // saveSplit / saveNewPrimary: `#newCols #field_0_1` empty → focus, nothing posted
      if ((rows[0]?.name ?? '') === '') {
        document.querySelector<HTMLInputElement>('input[name="field_name[0]"]')?.focus()
        return
      }
    } else if (!dryRun) {
      const problem = checkTableEditForm(rows, mode, tableOptions?.table ?? '')
      if (problem !== null) {
        if (problem.notify) showMessage(problem.text, null, 'error')
        else window.alert(problem.text)
        return
      }
      const reserved = await reservedCheck(rows.map((r) => r.name).filter((n) => n !== ''))
      if (reserved.reserved && !window.confirm(reserved.message)) return
      const collationChanged = rows.some(
        (r) =>
          r.orig !== undefined &&
          r.collation !== '' &&
          r.orig.collation !== '' &&
          r.collation !== r.orig.collation,
      )
      if (
        collationChanged &&
        !window.confirm(
          `${t(
            "This operation will attempt to convert your data to the new collation. In rare cases, especially where a character doesn't exist in the new collation, this process could cause the data to appear incorrectly under the new collation; in this case we suggest you revert to the original collation and refer to the tips at ",
          )}${t('Garbled Data')}.\n\n${t('Are you sure you wish to change the collation and convert the data?')}`,
        )
      ) {
        return
      }
    }
    setBusy(true)
    try {
      const r = await submit(dryRun, online, formIndexes(lists))
      if (dryRun) setPreview(r.preview ?? '')
      else onDone(r)
    } catch (e) {
      // create_table_form / append_fields_form: ajaxShowMessage(data.error, false, 'error')
      showMessage(errorMessage(e).text, false, 'error')
    } finally {
      setBusy(false)
    }
  }

  const virtuality = options.virtuality
  const mimeTypes = options.mime ? options.mimeTypes : null
  // the transformations overview of this server (the column form sits below /s/$server)
  const params = useParams({ strict: false }) as { server?: number | string; db?: string; table?: string }
  const server = Number(params.server ?? 1)
  return (
    <form
      ref={lockRef}
      className={mode === 'create' ? 'create_table_form' : 'append_fields_form'}
      onSubmit={(e) => {
        e.preventDefault()
        void run(false)
      }}
    >
      {header}
      {mode === 'create' && tableOptions !== undefined && setTableOptions !== undefined && (
        <div id="table_name_col_no_outer" className="mb-3 flex flex-wrap items-center gap-4 text-sm">
          <label className="flex items-center gap-1">
            {t('Table name')}:
            <input
              className="input w-72"
              name="table"
              maxLength={64}
              required
              value={tableOptions.table}
              onChange={(e) => setTableOptions({ ...tableOptions, table: e.target.value })}
            />
          </label>
          <span className="flex items-center gap-1">
            {t('Add')}
            <input
              type="number"
              className="input w-16"
              min={1}
              name="added_fields"
              id="added_fields"
              aria-label={`${t('Add')} ${t('column(s)')}`}
              value={addCount}
              onChange={(e) => setAddCount(Number(e.target.value))}
              // Enter adds the columns instead of submitting the form (input[name=added_fields] keydown)
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return
                e.preventDefault()
                addFields()
              }}
            />
            {t('column(s)')}
            <Button name="submit_num_fields" onClick={addFields}>
              {t('Go')}
            </Button>
          </span>
        </div>
      )}
      <div className="overflow-x-auto">
        <table id="table_columns" className="w-auto border-collapse text-sm">
          <caption className="mb-1 text-left font-semibold">
            {t('Structure')} <MySqlDocLink link="create-table" />
          </caption>
          <thead>
            <tr className="bg-grid-header text-left">
              <th className="px-1">{t('Name')}</th>
              <th className="px-1">
                {t('Type')} <MySqlDocLink link="data-types" />
              </th>
              <th className="px-1">
                {t('Length/Values')}{' '}
                <Hint
                  message={t(
                    "If column type is \"enum\" or \"set\", please enter the values using this format: 'a','b','c'…<br>If you ever need to put a backslash (\"\\\") or a single quote (\"'\") amongst those values, precede it with a backslash (for example '\\\\xyz' or 'a\\'b').",
                  ).replace('<br>', '\n')}
                />
              </th>
              <th className="px-1">
                {t('Default')}{' '}
                <Hint
                  message={t(
                    'For default values, please enter just a single value, without backslash escaping or quotes, using this format: a',
                  )}
                />
              </th>
              <th className="px-1">{t('Collation')}</th>
              <th className="px-1">{t('Attributes')}</th>
              <th className="px-1">{t('Null')}</th>
              {mode === 'change' && (
                <th className="px-1">
                  {t('Adjust privileges')} <DocLink page="faq" anchor="faq6-39" />
                </th>
              )}
              {mode !== 'change' && normalization === undefined && <th className="px-1">{t('Index')}</th>}
              <th className="px-1">
                <abbr title="AUTO_INCREMENT">A_I</abbr>
              </th>
              <th className="px-1">{t('Comments')}</th>
              {virtuality !== null && <th className="px-1">{t('Virtuality')}</th>}
              {/* `fields_meta is defined` holds in every mode (null in create/add) */}
              <th className="px-1">{t('Move column')}</th>
              {mimeTypes !== null && (
                <>
                  <th className="px-1">{t('Media type')}</th>
                  <th className="px-1">
                    <Link
                      to="/s/$server/transformations"
                      params={{ server }}
                      hash="transformation"
                      target="_blank"
                      title={t('List of available transformations and their options')}
                    >
                      {t('Browser display transformation')}
                    </Link>
                  </th>
                  <th className="px-1">
                    {t('Browser display transformation options')} <TransformationOptionsHint />
                  </th>
                  <th className="px-1">
                    <Link
                      to="/s/$server/transformations"
                      params={{ server }}
                      hash="input_transformation"
                      target="_blank"
                      title={t('List of available transformations and their options')}
                    >
                      {t('Input transformation')}
                    </Link>
                  </th>
                  <th className="px-1">
                    {t('Input transformation options')} <TransformationOptionsHint />
                  </th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr
                // biome-ignore lint/suspicious/noArrayIndexKey: form rows are positional (field_name[i])
                key={i}
                className="align-top odd:bg-grid-odd even:bg-grid-even"
                data-testid={`column-row-${i}`}
              >
                <td className="p-1">
                  <input
                    className="input w-32"
                    name={`field_name[${i}]`}
                    aria-label={t('Column')}
                    maxLength={64}
                    title={columnNameTitle(r.status)}
                    disabled={r.status?.isEditable === false}
                    value={r.name}
                    onChange={(e) => update(i, { name: e.target.value })}
                  />
                  {options.centralColumns && r.status?.isEditable !== false && (
                    <p className="column_name" id={`central_columns_${i}_0`}>
                      <Button variant="link" className="central_columns_dialog" onClick={() => setPickFor(i)}>
                        {t('Pick from Central Columns')}
                      </Button>
                    </p>
                  )}
                </td>
                <td className="p-1">
                  <TypeSelect
                    options={options}
                    name={`field_type[${i}]`}
                    disabled={r.status?.isEditable === false}
                    value={r.type}
                    onChange={(v) => update(i, { type: v })}
                  />
                </td>
                <td className="p-1">
                  <input
                    className="input w-24"
                    name={`field_length[${i}]`}
                    aria-label={t('Length/Values')}
                    value={r.length}
                    onChange={(e) => update(i, { length: e.target.value })}
                  />
                  {(r.type === 'ENUM' || r.type === 'SET') && (
                    <p className="enum_notice">
                      <Button variant="link" onClick={() => setEnumFor(i)}>
                        {t('Edit ENUM/SET values')}
                      </Button>
                    </p>
                  )}
                </td>
                <td className="p-1">
                  <select
                    className="input default_type"
                    name={`field_default_type[${i}]`}
                    aria-label={t('Default')}
                    value={r.defaultType}
                    onChange={(e) => update(i, { defaultType: e.target.value })}
                  >
                    {options.defaultTypes.map((d) => (
                      <option key={d} value={d}>
                        {d === 'NONE'
                          ? pgettext('for default', 'None')
                          : d === 'USER_DEFINED'
                            ? t('As defined:')
                            : d}
                      </option>
                    ))}
                  </select>
                  {r.defaultType === 'USER_DEFINED' &&
                    (options.charEditing === 'textarea' ? (
                      <textarea
                        className="input mt-1"
                        cols={15}
                        aria-label={t('As defined:')}
                        value={r.defaultValue}
                        onChange={(e) => update(i, { defaultValue: e.target.value })}
                      />
                    ) : (
                      <input
                        className="input mt-1 w-28 default_value"
                        aria-label={t('As defined:')}
                        value={r.defaultValue}
                        onChange={(e) => update(i, { defaultValue: e.target.value })}
                      />
                    ))}
                </td>
                <td className="p-1">
                  <CollationSelect
                    options={options}
                    name={`field_collation[${i}]`}
                    label={t('Collation')}
                    value={r.collation}
                    onChange={(v) => update(i, { collation: v })}
                  />
                </td>
                <td className="p-1">
                  <select
                    className="input"
                    name={`field_attribute[${i}]`}
                    aria-label={t('Attributes')}
                    value={r.attribute}
                    onChange={(e) => update(i, { attribute: e.target.value })}
                  >
                    {options.attributes.map((a) => (
                      <option key={a} value={a}>
                        {a}
                      </option>
                    ))}
                  </select>
                </td>
                <td className="p-1 text-center">
                  <input
                    type="checkbox"
                    className="allow_null"
                    aria-label={t('Null')}
                    name={`field_null[${i}]`}
                    checked={r.null}
                    // validateDefaultValue: a column that is no longer nullable loses a NULL default
                    onChange={(e) =>
                      update(i, {
                        null: e.target.checked,
                        ...(!e.target.checked && r.defaultType === 'NULL' ? { defaultType: 'NONE' } : {}),
                      })
                    }
                  />
                </td>
                {mode === 'change' && (
                  <td className="p-1 text-center">
                    <input
                      type="checkbox"
                      aria-label={t('Adjust privileges')}
                      name={`field_adjust_privileges[${i}]`}
                      disabled={!options.privsAvailable}
                      title={
                        options.privsAvailable
                          ? undefined
                          : t(
                              "You don't have sufficient privileges to perform this operation; Please refer to the documentation for more details",
                            )
                      }
                      checked={r.adjustPrivileges}
                      onChange={(e) => update(i, { adjustPrivileges: e.target.checked })}
                    />
                  </td>
                )}
                {mode !== 'change' && normalization === undefined && (
                  <td className="p-1">
                    <select
                      name={`field_key[${i}]`}
                      className="input"
                      aria-label={t('Index')}
                      value={`${r.key}_${i}`}
                      // column_attributes.twig: the option values carry the row number (none_0, primary_0…)
                      onChange={(e) =>
                        setRows(keyChanged(rows, i, e.target.value.replace(/_\d+$/, ''), true))
                      }
                    >
                      {(
                        [
                          ['none', '---', undefined],
                          ['primary', 'PRIMARY', t('Primary')],
                          ['unique', 'UNIQUE', t('Unique')],
                          ['index', 'INDEX', t('Index')],
                          ['fulltext', 'FULLTEXT', t('Fulltext')],
                          ['spatial', 'SPATIAL', t('Spatial')],
                        ] as const
                      ).map(([key, label, title]) => (
                        <option key={key} value={`${key}_${i}`} title={title}>
                          {label}
                        </option>
                      ))}
                    </select>
                    {labels.has(i) && (
                      // the index's name (or its columns) under the select; reopens the index form
                      <Button
                        variant="link"
                        id={`index_name_${i}_8`}
                        className="ajax show_index_dialog block h-auto p-0"
                        onClick={(e) => {
                          e.preventDefault()
                          const prev = parseDataIndex(r.dataIndex)
                          const index = prev === null ? undefined : lists[prev.choice][prev.arrayIndex]
                          if (prev === null || index === undefined) return
                          setPending({
                            kind: 'form',
                            choice: prev.choice,
                            arrayIndex: prev.arrayIndex,
                            colIndex: -1,
                            targets: index.columns.map((c) => c.colIndex),
                            initial: index,
                          })
                        }}
                      >
                        <small>{labels.get(i)}</small>
                      </Button>
                    )}
                  </td>
                )}
                <td className="p-1 text-center">
                  <input
                    type="checkbox"
                    aria-label="AUTO_INCREMENT"
                    name={`field_extra[${i}]`}
                    checked={r.autoIncrement}
                    onChange={(e) => {
                      const next = rows.map((x, j) =>
                        j === i ? { ...x, autoIncrement: e.target.checked } : x,
                      )
                      // functions.ts input[value=AUTO_INCREMENT]: none_N becomes primary_N, change([false])
                      setRows(
                        e.target.checked && mode !== 'change' && r.key === 'none'
                          ? keyChanged(next, i, 'primary', false)
                          : next,
                      )
                    }}
                  />
                </td>
                <td className="p-1">
                  <textarea
                    className="input"
                    rows={1}
                    aria-label={t('Comments')}
                    name={`field_comments[${i}]`}
                    maxLength={options.commentMaxLength}
                    value={r.comments}
                    onChange={(e) => update(i, { comments: e.target.value })}
                  />
                </td>
                {virtuality !== null && (
                  <td className="p-1">
                    <select
                      className="input virtuality"
                      aria-label={t('Virtuality')}
                      name={`field_virtuality[${i}]`}
                      value={r.virtuality}
                      onChange={(e) => update(i, { virtuality: e.target.value })}
                    >
                      {virtuality.map((v) => (
                        <option key={v} value={v}>
                          {v}
                        </option>
                      ))}
                    </select>
                    {r.virtuality !== '' && (
                      <input
                        className="input mt-1 expression"
                        placeholder={t('Expression')}
                        aria-label={t('Expression')}
                        value={r.expression}
                        onChange={(e) => update(i, { expression: e.target.value })}
                      />
                    )}
                  </td>
                )}
                <td className="p-1">
                  <select
                    className="input"
                    aria-label={t('Move column')}
                    name={`field_move_to[${i}]`}
                    value={r.moveTo}
                    onChange={(e) => update(i, { moveTo: e.target.value })}
                  >
                    {(r.moveOptions ?? NO_MOVE).map((o) => (
                      <option key={o.value} value={o.value} disabled={o.disabled}>
                        {o.value === ''
                          ? ' '
                          : o.value === '-first'
                            ? t('first')
                            : t('after %s', `\`${o.after}\``)}
                      </option>
                    ))}
                  </select>
                </td>
                {mimeTypes !== null && (
                  <MimeCells
                    index={i}
                    mime={r.mime ?? EMPTY_MIME}
                    types={mimeTypes}
                    onChange={(mime) => update(i, { mime })}
                  />
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {mode === 'create' && tableOptions !== undefined && setTableOptions !== undefined && (
        <table className="mt-3 text-sm">
          <tbody>
            <tr>
              <th className="pr-2 text-left align-top">{t('Table comments:')}</th>
              <th className="pr-2 text-left">{t('Collation:')}</th>
              <th className="pr-2 text-left">
                {t('Storage Engine:')} <MySqlDocLink link="storage-engines" />
              </th>
              {/* hideShowConnection: only the FEDERATED engine has a Connection */}
              {tableOptions.engine === 'FEDERATED' && (
                <th id="storage-engine-connection" className="text-left">
                  {t('Connection:')} <MySqlDocLink link="federated-create-connection" />
                </th>
              )}
            </tr>
            <tr>
              <td className="pr-2">
                <textarea
                  className="input"
                  name="comment"
                  aria-label={t('Table comments:')}
                  maxLength={2048}
                  rows={1}
                  cols={30}
                  value={tableOptions.comment}
                  onChange={(e) => setTableOptions({ ...tableOptions, comment: e.target.value })}
                />
              </td>
              <td className="pr-2">
                <CollationSelect
                  options={options}
                  name="tbl_collation"
                  label={t('Collation:')}
                  value={tableOptions.collation}
                  onChange={(v) => setTableOptions({ ...tableOptions, collation: v })}
                />
              </td>
              <td className="pr-2">
                <select
                  className="input"
                  name="tbl_storage_engine"
                  aria-label={t('Storage engine')}
                  value={tableOptions.engine}
                  onChange={(e) => setTableOptions({ ...tableOptions, engine: e.target.value })}
                >
                  {options.engines.map((e) => (
                    <option key={e.name} value={e.name} title={e.comment}>
                      {e.name}
                    </option>
                  ))}
                </select>
              </td>
              {tableOptions.engine === 'FEDERATED' && (
                <td>
                  <input
                    className="input"
                    name="connection"
                    required
                    size={40}
                    placeholder="scheme://user_name[:password]@host_name[:port_num]/db_name/tbl_name"
                    value={tableOptions.connection}
                    onChange={(e) => setTableOptions({ ...tableOptions, connection: e.target.value })}
                  />
                </td>
              )}
            </tr>
          </tbody>
        </table>
      )}
      {mode === 'create' &&
        options.havePartitioning &&
        tableOptions !== undefined &&
        setTableOptions !== undefined && (
          <div className="mt-3 text-sm">
            <div className="mb-1 font-semibold">
              {t('PARTITION definition:')} <MySqlDocLink link="partitioning" />
            </div>
            <PartitionEditor
              value={tableOptions.partitioning}
              engines={options.engines}
              onChange={(p) => setTableOptions({ ...tableOptions, partitioning: p })}
            />
          </div>
        )}

      {normalization !== undefined ? (
        <div className="mt-3 flex gap-2">
          <Button type="submit" variant="primary" id={normalization.saveId} disabled={busy}>
            {t('Save')}
          </Button>
          <Button id="cancelSplit" onClick={normalization.onCancel}>
            {t('Cancel')}
          </Button>
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-3 rounded border border-border bg-bg-subtle px-3 py-2 text-sm">
          {mode !== 'create' && (
            <label className="flex items-center gap-1">
              <input
                type="checkbox"
                name="online_transaction"
                checked={online}
                onChange={(e) => setOnline(e.target.checked)}
              />
              {pgettext('Online transaction part of the SQL DDL for InnoDB', 'Online transaction')}{' '}
              <MySqlDocLink link="innodb-online-ddl" />
            </label>
          )}
          <div className="ml-auto flex gap-2">
            <Button className="preview_sql" disabled={busy} onClick={() => void run(true)}>
              {t('Preview SQL')}
            </Button>
            <Button type="submit" variant="primary" disabled={busy}>
              {t('Save')}
            </Button>
          </div>
        </div>
      )}
      {/* functions.ts showWarningForIntTypes: shown while a selected type is length-restricted */}
      {normalization === undefined &&
        options.integersLengthRestricted &&
        rows.some((r) =>
          options.types.some((o) => !('separator' in o) && o.type === r.type && o.lengthRestricted),
        ) && (
          <MessageBox id="length_not_allowed" type="notice" flush className="mt-2">
            {t(
              'The column width of integer types is ignored in your MySQL version unless defining a TINYINT(1) column',
            )}{' '}
            <MySqlDocLink url="https://dev.mysql.com/doc/relnotes/mysql/8.0/en/news-8-0-19.html" />
          </MessageBox>
        )}
      <PreviewSqlDialog highlight sql={preview} onClose={() => setPreview(null)} />
      {pending?.kind === 'form' && (
        <AddIndexFormDialog
          key={`${pending.choice}-${pending.arrayIndex}-${pending.colIndex}`}
          scope={{ server, db: params.db ?? '', table: params.table ?? '' }}
          targets={targetsOf(pending.targets)}
          initial={pending.initial}
          sliders={options.sliders}
          onGo={(index) => {
            setPending(null)
            setRows(addColumnToIndex(rows, pending.choice, pending.arrayIndex, pending.colIndex, index))
          }}
          onCancel={() => cancelIndex(pending.colIndex)}
          onClose={() => setPending(null)}
        />
      )}
      {pending?.kind === 'type' && (
        <IndexTypeDialog
          choice={pending.choice}
          source={lists[pending.choice]}
          colIndex={pending.colIndex}
          names={names}
          onSingle={() =>
            setPending({
              kind: 'form',
              choice: pending.choice,
              arrayIndex: lists[pending.choice].length,
              colIndex: pending.colIndex,
              targets: [pending.colIndex],
              initial: newIndex(pending.choice),
            })
          }
          onComposite={(arrayIndex) => {
            const index = lists[pending.choice][arrayIndex]
            if (index === undefined) return
            setPending({
              kind: 'form',
              choice: pending.choice,
              arrayIndex,
              colIndex: pending.colIndex,
              targets: [...index.columns.map((c) => c.colIndex), pending.colIndex],
              initial: index,
            })
          }}
          onCancel={() => cancelIndex(pending.colIndex)}
          onClose={() => setPending(null)}
        />
      )}
      {enumFor !== null && (
        <EnumEditor
          value={rows[enumFor]?.length ?? ''}
          column={rows[enumFor]?.name ?? ''}
          onClose={() => setEnumFor(null)}
          onSave={(v) => {
            update(enumFor, { length: v })
            setEnumFor(null)
          }}
        />
      )}
      {pickFor !== null && params.db !== undefined && (
        <CentralColumnPicker
          server={server}
          db={params.db}
          table={mode === 'create' ? '' : (params.table ?? '')}
          maxRows={options.maxRows}
          onPick={(patch) => update(pickFor, patch)}
          onClose={() => setPickFor(null)}
        />
      )}
    </form>
  )
}

/** ColumnRow → the API's ColumnDef */
/**
 * column_attributes.twig, the MIME cells: Media type, Browser display transformation and its
 * options, Input transformation and its options (field_mimetype[i] …).
 */
function MimeCells({
  index,
  mime,
  types,
  onChange,
}: {
  index: number
  mime: MimeValues
  types: NonNullable<ColumnFormOptions['mimeTypes']>
  onChange: (m: MimeValues) => void
}) {
  const set = (k: keyof MimeValues, v: string) => onChange({ ...mime, [k]: v })
  return (
    <>
      <td className="p-1 text-center">
        <select
          className="input"
          name={`field_mimetype[${index}]`}
          aria-label={t('Media type')}
          value={mime.mimetype}
          onChange={(e) => set('mimetype', e.target.value)}
        >
          <option value="">{'\u00a0'}</option>
          {types.mimetypes.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </td>
      <td className="p-1 text-center">
        <select
          className="input"
          name={`field_transformation[${index}]`}
          aria-label={t('Browser display transformation')}
          value={mime.transformation}
          onChange={(e) => set('transformation', e.target.value)}
        >
          <option value="" title={t('None')} />
          {types.transformations.map((o) => (
            <option key={o.value} value={o.value} title={o.title}>
              {o.label}
            </option>
          ))}
        </select>
      </td>
      <td className="p-1 text-center">
        <input
          type="text"
          size={16}
          className="input"
          name={`field_transformation_options[${index}]`}
          aria-label={t('Browser display transformation options')}
          value={mime.transformationOptions}
          onChange={(e) => set('transformationOptions', e.target.value)}
        />
      </td>
      <td className="p-1 text-center">
        <select
          className="input"
          name={`field_input_transformation[${index}]`}
          aria-label={t('Input transformation')}
          value={mime.inputTransformation}
          onChange={(e) => set('inputTransformation', e.target.value)}
        >
          <option value="" title={t('None')} />
          {types.inputTransformations.map((o) => (
            <option key={o.value} value={o.value} title={o.title}>
              {o.label}
            </option>
          ))}
        </select>
      </td>
      <td className="p-1 text-center">
        <input
          type="text"
          size={16}
          className="input"
          name={`field_input_transformation_options[${index}]`}
          aria-label={t('Input transformation options')}
          value={mime.inputTransformationOptions}
          onChange={(e) => set('inputTransformationOptions', e.target.value)}
        />
      </td>
    </>
  )
}

/** The posted row; the MIME fields go along whenever the form shows them (every row, like phpMyAdmin). */
export const toColumnDef = (r: ColumnRow, options?: ColumnFormOptions) => ({
  ...(options?.mime === true ? { mime: r.mime ?? EMPTY_MIME } : {}),
  name: r.name,
  type: r.type,
  length: r.length,
  defaultType: r.defaultType,
  defaultValue: r.defaultValue,
  collation: r.collation,
  attribute: r.attribute,
  null: r.null,
  autoIncrement: r.autoIncrement,
  comments: r.comments,
  virtuality: r.virtuality,
  expression: r.expression,
})
