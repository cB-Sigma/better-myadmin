import type {
  Cell,
  Change,
  ContainerDescription,
  InsertFormField,
  ObjectRef,
  RelationDescription,
  TypeInfo,
} from '@bettermyadmin/engine-api'
import {
  Button,
  Input,
  Loading,
  MessageBox,
  NativeCheckbox,
  NativeSelect,
  PreviewSqlDialog,
  Table,
  Textarea,
  showMessage,
} from '@bettermyadmin/ui'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useLocation, useRouter } from '@tanstack/react-router'
import { useEffect, useMemo, useRef, useState } from 'react'
import { engineApi } from '../../lib/engine/api.ts'
import { capsOf } from '../../lib/engine/caps.ts'
import { BYTES_KIND, OWN_KIND, kindsOf, startKind } from '../../lib/engine/grid.ts'
import { ngettext, t } from '../../lib/i18n'
import { qk } from '../../lib/queryKeys.ts'
import { useServerScope } from '../shell/scope.ts'
import { ForeignPicker, ForeignPickerButton } from './ForeignPicker.tsx'
import { BytesTool, TemporalTool } from './ValueTools.tsx'
import { EngineErrorBox, fill } from './common.tsx'
import { referenceText, relationsOfField } from './foreign.ts'
import {
  type FormBase,
  baseOfRecord,
  changedValues,
  copySelection,
  editTarget,
  formValues,
  insertOf,
} from './recordForm.ts'
import { type InsertEntry, InvalidEntryError, initialEntry, previewText } from './records.ts'
import { SpatialField } from './spatial/SpatialField.tsx'
import { useUploadLimit } from './uploadLimit.ts'
import { hexOf, temporalOf } from './valueText.ts'

const nsOf = (ref: ObjectRef): ObjectRef => ({ server: ref.server, path: ref.path.slice(0, -1) })

/** One record of the page: what its form holds and what it was filled from. */
interface FormState {
  key: string
  entries: Record<string, InsertEntry>
  /** null: an empty form. */
  base: FormBase | null
  /** The on-request identity fields the user chose to give a value. */
  explicit: ReadonlySet<string>
}

let formSeq = 0
const blankForm = (fields: readonly InsertFormField[]): FormState => ({
  key: `f${++formSeq}`,
  entries: Object.fromEntries(fields.map((f) => [f.path.join('.'), initialEntry(f)])),
  base: null,
  explicit: new Set(),
})

/**
 * The record form (docs/architecture/18-multi-engine.md#records): one line per field from the
 * server's insert form — the type, how the field starts (its default, NULL, or a value to type),
 * the functions the type catalogue offers for it, and an editor by the type's kind. What it sends
 * goes through a change set, so what is refused is shown as the server said it.
 *
 * Three pages are this form. Insert starts empty, and takes as many records as lines are added.
 * Copy (`insert?copy=<identity>`, or a list of them) starts with the values of stored records, to be
 * stored as new ones: a field the engine numbers gets a new number. Edit (`edit?id=<identity>`)
 * starts with one stored record and writes back the fields that were changed, or, on request, a
 * new record with what the form holds.
 *
 * A field that is part of a reference has "Browse foreign values": the records it can name, to
 * pick one from; picking fills every field of the reference.
 *
 * A field the engine numbers unless the insert asks otherwise (`identity: 'on-request'`) starts as
 * "numbered by the server"; with the capability `edit.explicitIdentity` a tick lets a value be
 * typed for it, and the insert is then sent as one with an explicit identity.
 */
export function InsertPage({
  description: d,
  base,
  mode = 'insert',
}: {
  description: ContainerDescription
  base: string
  mode?: 'insert' | 'edit'
}) {
  const router = useRouter()
  const qc = useQueryClient()
  const ns = nsOf(d.ref)
  const search = useLocation({ select: (l) => l.searchStr })
  const explicitIdentity = capsOf(useServerScope(d.ref.server).data).has('edit.explicitIdentity')
  const maxBytes = useUploadLimit(d.ref)
  const form = useQuery({
    queryKey: qk.engineInsertForm(d.ref),
    queryFn: () => engineApi.insertForm(d.ref),
    staleTime: 0,
  })
  const fields = form.data?.fields ?? []
  const natives = useMemo(() => [...new Set(fields.map((f) => f.nativeType))], [fields])
  const types = useQueries({
    queries: natives.map((nativeType) => ({
      queryKey: qk.engineTypeInfo(ns, nativeType),
      queryFn: () => engineApi.typeInfo(ns, nativeType),
      staleTime: 300_000,
    })),
  })
  const info = (f: InsertFormField): TypeInfo | undefined => types[natives.indexOf(f.nativeType)]?.data

  // the stored records the form is filled from: the one an edit names, the ones a copy names
  const editId = mode === 'edit' ? editTarget(search) : null
  const sourceIds = useMemo(
    () => (mode === 'edit' ? (editId === null ? [] : [editId]) : copySelection.read(search)),
    [mode, editId, search],
  )
  const sources = useQueries({
    queries: sourceIds.map((id) => ({
      queryKey: qk.engineWholeRecord(d.ref, id),
      queryFn: () => engineApi.record(d.ref, id),
      staleTime: 0,
      retry: false,
    })),
  })
  const sourcesReady = sources.every((q) => !q.isPending)
  const sourceError = sources.find((q) => q.isError)?.error
  const missing = sourcesReady && sources.some((q) => q.data !== undefined && q.data.record === null)

  const [forms, setForms] = useState<FormState[]>([])
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const [preview, setPreview] = useState<string | null>(null)
  const [after, setAfter] = useState<'browse' | 'again'>('browse')
  // an edit either changes its record or stores what the form holds as another one
  const [saveAs, setSaveAs] = useState<'save' | 'new'>('save')
  const [picker, setPicker] = useState<{ form: string; relation: RelationDescription } | null>(null)
  const columns = useMemo(() => d.fields.map((f) => f.path.join('.')), [d.fields])
  const filledFor = useRef('')
  const sourceKey = `${mode}\u0000${sourceIds.join('\u0000')}`
  // biome-ignore lint/correctness/useExhaustiveDependencies: filled once per form and set of records
  useEffect(() => {
    if (form.data === undefined || !sourcesReady) return
    const key = `${sourceKey}\u0000${form.dataUpdatedAt}`
    if (filledFor.current === key) return
    filledFor.current = key
    const filled: FormState[] = []
    for (const q of sources) {
      const record = q.data?.record
      if (record === undefined || record === null || !Array.isArray(record.values)) continue
      const from = baseOfRecord(
        form.data.fields,
        columns,
        record.values as Cell[],
        mode === 'edit' ? 'edit' : 'copy',
      )
      filled.push({ key: `f${++formSeq}`, entries: { ...from.entries }, base: from, explicit: new Set() })
    }
    setForms(filled.length > 0 ? filled : mode === 'edit' ? [] : [blankForm(form.data.fields)])
  }, [form.data, form.dataUpdatedAt, sourcesReady, sourceKey])

  if (form.isError) return <EngineErrorBox error={form.error} />
  if (sourceError !== undefined) return <EngineErrorBox error={sourceError} />
  if (form.data === undefined || !sourcesReady) return <Loading />
  if (mode === 'edit' && (editId === null || missing || (forms.length === 0 && filledFor.current !== '')))
    return (
      <MessageBox type="error">
        <span data-testid="engine-edit-missing">
          {/* i18n-new: the edit page was opened for a row that is not there (any more) */}
          {t('This row has changed or was deleted.')}{' '}
          <Link to={`${base}/browse` as never}>{t('Browse')}</Link>
        </span>
      </MessageBox>
    )

  const patch = (key: string, f: InsertFormField, change: Partial<InsertEntry>) =>
    setForms((prev) =>
      prev.map((x) => {
        if (x.key !== key) return x
        const k = f.path.join('.')
        return { ...x, entries: { ...x.entries, [k]: { ...(x.entries[k] ?? initialEntry(f)), ...change } } }
      }),
    )
  // the kind a value is stored as when none was chosen: bytes in a binary field that takes them
  const kindOf = (f: InsertFormField): string =>
    startKind({ rep: info(f)?.rep ?? 'text', valueKinds: f.valueKinds ?? null })
  const functionsOf = (f: InsertFormField) => info(f)?.functions ?? []
  const editing = mode === 'edit' && saveAs === 'save'
  const changes = (): Change[] => {
    if (editing) {
      const x = forms[0]
      if (x === undefined || x.base === null || editId === null) return []
      const set = changedValues(fields, x.entries, x.base, functionsOf, kindOf)
      if (set.length === 0) return []
      const version = sources[0]?.data?.record?.version
      return [{ op: 'update', id: editId, set, ...(version !== undefined ? { version } : {}) }]
    }
    return forms.map((x) => insertOf(fields, formValues(fields, x.entries, x.base, functionsOf, kindOf)))
  }
  /** What the form cannot send as it is filled in, as an error the page shows. */
  const refusal = (e: unknown): unknown =>
    e instanceof InvalidEntryError
      ? new Error(
          // i18n-new: the insert form was sent with a binary value that is not written as hexadecimal digits; %s is the column
          t('%s: type the bytes as hexadecimal digits, for example 48656c6c6f.', e.field),
        )
      : e
  const submit = async () => {
    setBusy(true)
    setError(null)
    try {
      const list = changes()
      if (list.length === 0) {
        // i18n-new: the edit form was sent without a changed field
        showMessage(t('Nothing was changed.'), null, 'warning')
        if (after === 'browse') router.history.push(`${base}/browse`)
        return
      }
      const r = await engineApi.applyChanges(d.ref, { changes: list })
      const refused = r.results.find((x) => x.error !== undefined)?.error
      if (!r.ok || refused !== undefined) {
        setError(refused ?? new Error(t('Error')))
        return
      }
      const n = r.results.reduce((sum, x) => sum + x.affected, 0)
      showMessage(
        editing
          ? fill(ngettext('%1$d row affected.', '%1$d rows affected.', n), n)
          : fill(ngettext('%1$d row inserted.', '%1$d rows inserted.', n), n),
        null,
        'success',
      )
      await qc.invalidateQueries({ queryKey: qk.engineContainer(d.ref) })
      if (after === 'browse' || mode === 'edit') router.history.push(`${base}/browse`)
      else if (sourceIds.length > 0) router.history.push(`${base}/insert`)
      else setForms([blankForm(fields)])
    } catch (e) {
      setError(refusal(e))
    } finally {
      setBusy(false)
    }
  }
  const showPreview = async () => {
    setError(null)
    try {
      const list = changes()
      if (list.length === 0) {
        // i18n-new: an insert or edit form was previewed with no value changed
        showMessage(t('Nothing was changed.'), null, 'warning')
        return
      }
      setPreview(previewText((await engineApi.previewChanges(d.ref, { changes: list })).statements))
    } catch (e) {
      setError(refusal(e))
    }
  }
  const picked = (values: ReadonlyMap<string, Cell>) => {
    if (picker === null) return
    const target = picker.form
    setPicker(null)
    setForms((prev) =>
      prev.map((x) => {
        if (x.key !== target) return x
        const entries = { ...x.entries }
        for (const f of fields) {
          const k = f.path.join('.')
          if (!values.has(k) || !f.editable) continue
          const text = referenceText(values.get(k))
          entries[k] = text === null ? { mode: 'null', text: '', fn: '' } : { mode: 'value', text, fn: '' }
        }
        return { ...x, entries }
      }),
    )
  }
  const pickerForm = picker === null ? undefined : forms.find((x) => x.key === picker.form)

  return (
    <form
      className="space-y-3"
      data-testid={mode === 'edit' ? 'engine-edit' : 'engine-insert'}
      data-forms={forms.length}
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      {error !== null && <EngineErrorBox error={error} onRetry={() => void submit()} retrying={busy} />}
      {forms.map((x, n) => (
        <div key={x.key} data-form={n} className="space-y-1">
          {forms.length > 1 && (
            <div className="flex items-center gap-2 text-[13px] text-fg-muted">
              {/* i18n-new: heading of one of several record forms of the insert page; %d is its number */}
              <span className="font-semibold">{t('Row %d', n + 1)}</span>
              <Button
                size="sm"
                variant="link"
                onClick={() => setForms((prev) => prev.filter((y) => y.key !== x.key))}
                data-testid="engine-insert-remove"
              >
                {/* i18n-new: removes one of several record forms of the insert page */}
                {t('Remove this row')}
              </Button>
            </div>
          )}
          <Table zebra>
            <thead>
              <tr>
                <th>{t('Column')}</th>
                <th>{t('Type')}</th>
                <th>{t('Function')}</th>
                <th>{t('Null')}</th>
                <th>{t('Value')}</th>
              </tr>
            </thead>
            <tbody>
              {fields.map((f) => {
                const key = f.path.join('.')
                const relation = relationsOfField(d.relations, key)[0]
                return (
                  <FieldRow
                    key={key}
                    f={f}
                    entry={x.entries[key] ?? initialEntry(f)}
                    type={info(f)}
                    ownKind={kindOf(f)}
                    explicit={x.explicit.has(key)}
                    explicitIdentity={explicitIdentity && !editing}
                    idPrefix={forms.length > 1 ? `${n}_` : ''}
                    stored={x.base?.cells.has(key) === true}
                    noDefault={mode === 'edit'}
                    maxBytes={maxBytes}
                    set={(change) => patch(x.key, f, change)}
                    onExplicit={(on) =>
                      setForms((prev) =>
                        prev.map((y) => {
                          if (y.key !== x.key) return y
                          const explicit = new Set(y.explicit)
                          if (on) explicit.add(key)
                          else explicit.delete(key)
                          return { ...y, explicit }
                        }),
                      )
                    }
                    onBrowseForeign={
                      relation === undefined ? undefined : () => setPicker({ form: x.key, relation })
                    }
                  />
                )
              })}
            </tbody>
          </Table>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        {mode === 'edit' ? (
          <NativeSelect
            value={saveAs}
            onChange={(e) => setSaveAs(e.target.value === 'new' ? 'new' : 'save')}
            aria-label={t('Save')}
            data-testid="engine-edit-mode"
          >
            <option value="save">{t('Save')}</option>
            <option value="new">{t('Insert as new row')}</option>
          </NativeSelect>
        ) : (
          <>
            <Button
              size="sm"
              onClick={() => setForms((prev) => [...prev, blankForm(fields)])}
              data-testid="engine-insert-more"
            >
              {/* i18n-new: adds one more empty record form to the insert page */}
              {t('Add another row')}
            </Button>
            {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
            <label className="flex items-center gap-1">
              {/* i18n-new: label of the choice of where to go after a row was inserted */}
              {t('and then')}
              <NativeSelect
                value={after}
                onChange={(e) => setAfter(e.target.value === 'again' ? 'again' : 'browse')}
              >
                <option value="browse">{t('Go back to previous page')}</option>
                <option value="again">{t('Insert another new row')}</option>
              </NativeSelect>
            </label>
          </>
        )}
        <Button
          variant="link"
          size="sm"
          onClick={() => void showPreview()}
          data-testid="engine-insert-preview"
        >
          {t('Preview SQL')}
        </Button>
        <Button variant="primary" type="submit" disabled={busy} data-testid="engine-insert-go">
          {t('Go')}
        </Button>
      </div>
      <PreviewSqlDialog sql={preview} onClose={() => setPreview(null)} />
      {picker !== null && (
        <ForeignPicker
          relation={picker.relation}
          current={
            new Map(
              picker.relation.fields.flatMap((p) => {
                const e = pickerForm?.entries[p.join('.')]
                return e !== undefined && e.mode === 'value' ? [[p.join('.'), e.text] as const] : []
              }),
            )
          }
          onPick={picked}
          onClose={() => setPicker(null)}
        />
      )}
    </form>
  )
}

/** One field of a record form: its type, a function, NULL, and the editor of its value. */
function FieldRow({
  f,
  entry,
  type,
  ownKind,
  explicit,
  explicitIdentity,
  idPrefix,
  stored,
  noDefault,
  maxBytes,
  set,
  onExplicit,
  onBrowseForeign,
}: {
  f: InsertFormField
  entry: InsertEntry
  type: TypeInfo | undefined
  /** The kind the value is stored as when none was chosen. */
  ownKind: string
  /** The user asked to type a value for this field the engine numbers. */
  explicit: boolean
  explicitIdentity: boolean
  idPrefix: string
  /** The form was filled from a record and this field's stored value is kept unless typed over. */
  stored: boolean
  /** An edit: "use the default" is not something a change of a record can say. */
  noDefault: boolean
  /** The largest file the server takes (MaxUploadSize), null while unknown. */
  maxBytes: number | null
  set: (patch: Partial<InsertEntry>) => void
  onExplicit: (on: boolean) => void
  /** The field is part of a reference: opens the records it can name. */
  onBrowseForeign?: (() => void) | undefined
}) {
  const key = f.path.join('.')
  const e = entry
  const fn = type?.functions.find((x) => x.name === e.fn)
  const noValue = fn !== undefined && !fn.takesValue
  const id = `engine_field_${idPrefix}${key}`
  // numbered by the server unless the insert asks: typed only after the user asked
  const onRequest = f.identity === 'on-request'
  const numbered = onRequest && !explicit
  const editable = f.editable && !numbered
  // the kinds the field takes beside its type's own: how the typed value is stored
  const kinds = kindsOf({ valueKinds: f.valueKinds ?? null })
  const kind = e.kind ?? ownKind
  return (
    <tr key={key} data-field={key}>
      <th scope="row">
        <label htmlFor={id}>{f.path.join('.')}</label>
      </th>
      <td className="font-mono text-xs text-fg-muted">{f.nativeType}</td>
      <td>
        {editable && type !== undefined && type.functions.length > 0 && (
          <NativeSelect
            aria-label={t('Function')}
            value={e.fn}
            onChange={(ev) => set({ fn: ev.target.value, mode: 'value' })}
          >
            <option value="" />
            {type.functions.map((x) => (
              <option key={x.name} value={x.name}>
                {x.name}
              </option>
            ))}
          </NativeSelect>
        )}
      </td>
      <td>
        {editable && f.nullable !== false && (
          <NativeCheckbox
            aria-label={`${key} NULL`}
            checked={e.mode === 'null'}
            onChange={(ev) =>
              set({
                mode: ev.target.checked
                  ? 'null'
                  : e.text === ''
                    ? f.initial === 'null'
                      ? 'value'
                      : f.initial
                    : 'value',
              })
            }
          />
        )}
      </td>
      <td className="min-w-72">
        {!editable ? (
          <span
            className="text-fg-muted italic"
            title={type?.readOnly}
            data-testid={numbered ? 'engine-insert-numbered' : undefined}
          >
            {f.generated
              ? // i18n-new: in the insert form, a column whose value the server computes from other columns
                t('computed by the server')
              : f.identity !== null
                ? // i18n-new: in the insert form, an identity column the server numbers itself
                  t('numbered by the server')
                : // i18n-new: in the insert form, a column whose values are made by database functions (a raster), not typed
                  t('made by database functions, not typed')}
          </span>
        ) : noValue ? (
          <code className="text-xs">{e.fn}</code>
        ) : (
          <FieldEditor
            id={id}
            name={key}
            // a value of another kind than the type's own is typed as text
            type={kind === OWN_KIND ? type : undefined}
            value={e.mode === 'value' ? e.text : ''}
            placeholder={
              e.mode === 'null'
                ? 'NULL'
                : e.mode === 'default'
                  ? stored
                    ? // i18n-new: in the edit form, a field whose stored value cannot be typed (a list, long bytes): it stays as it is unless something is typed
                      t('stored value, unchanged')
                    : f.default !== null
                      ? f.default
                      : f.identity !== null
                        ? // i18n-new: in the insert form, an identity column the server numbers itself
                          t('numbered by the server')
                        : ''
                  : ''
            }
            onChange={(text) => set({ text, mode: 'value' })}
          />
        )}
        {editable && !noValue && kind === OWN_KIND && temporalOf(type?.rep) !== null && (
          <TemporalTool
            kind={temporalOf(type?.rep) as NonNullable<ReturnType<typeof temporalOf>>}
            nativeType={f.nativeType}
            value={e.mode === 'value' ? e.text : ''}
            onChange={(text) => set({ text, mode: 'value' })}
          />
        )}
        {editable && !noValue && (kind === BYTES_KIND || (kind === OWN_KIND && type?.rep === 'bytes')) && (
          <BytesTool
            name={`${key}.bin`}
            hex={e.mode === 'value' ? e.text : null}
            maxBytes={maxBytes}
            // read from a file the value is bytes, written as hexadecimal digits whatever the field's own text form
            onBytes={(bytes) => set({ text: hexOf(bytes), mode: 'value', kind: BYTES_KIND })}
          />
        )}
        {editable && !noValue && onBrowseForeign !== undefined && (
          <ForeignPickerButton field={key} onOpen={onBrowseForeign} />
        )}
        {editable && !noValue && kinds.length > 1 && (
          // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
          <label className="ms-2 inline-flex items-center gap-1 align-top text-fg-muted text-xs">
            {/* i18n-new: label of the choice, beside a field of the insert form, of the kind a value is stored as (integer, real, text, blob) */}
            {t('Store as')}
            <NativeSelect
              value={kind}
              disabled={e.fn !== ''}
              onChange={(ev) => set({ kind: ev.target.value })}
              // i18n-new: tooltip of the choice of the kind a value is stored as; "automatic" is its first entry
              title={t('Automatic: the value is stored as the type of the column makes of it.')}
              data-testid="engine-insert-kind"
            >
              {kinds.map((k) => (
                <option key={k} value={k}>
                  {k === OWN_KIND
                    ? // i18n-new: first entry of the choice of the kind a value is stored as: the column's type decides
                      t('automatic')
                    : k === BYTES_KIND
                      ? `${f.valueKinds?.bytes ?? ''} (hex)`
                      : k}
                </option>
              ))}
            </NativeSelect>
          </label>
        )}
        {f.editable && onRequest && explicitIdentity && (
          // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
          <label className="ms-3 inline-flex items-center gap-1 text-xs">
            <NativeCheckbox
              checked={explicit}
              data-testid="engine-insert-explicit"
              onChange={(ev) => {
                const on = ev.target.checked
                onExplicit(on)
                // unticked: the field goes back to what the server gives it
                if (!on) set({ mode: f.initial, text: '', fn: '' })
              }}
            />
            {/* i18n-new: in the insert form, beside a column the server numbers: lets the user type its value instead */}
            {t('Set an explicit value')}
          </label>
        )}
        {editable &&
          !onRequest &&
          !noDefault &&
          e.mode === 'value' &&
          f.initial !== 'value' &&
          e.fn === '' && (
            <button
              type="button"
              className="ms-2 cursor-pointer text-accent text-xs hover:underline"
              onClick={() => set({ mode: f.initial, text: '' })}
            >
              {/* i18n-new: in the insert form, puts a field back to "use the column's default" */}
              {f.initial === 'null' ? 'NULL' : t('Use default')}
            </button>
          )}
      </td>
    </tr>
  )
}

/** The editor of a field by the type catalogue's choice; a text line while the type is unknown. */
function FieldEditor({
  id,
  name,
  type,
  value,
  placeholder,
  onChange,
}: {
  id: string
  name: string
  type: TypeInfo | undefined
  value: string
  placeholder: string
  onChange: (text: string) => void
}) {
  const editor = type?.editor ?? 'text'
  if (editor === 'geometry' && type?.spatial !== undefined)
    return (
      <SpatialField
        id={id}
        name={name}
        facts={type.spatial}
        value={value}
        placeholder={placeholder}
        onChange={onChange}
      />
    )
  if (editor === 'checkbox')
    return (
      <NativeSelect id={id} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{placeholder}</option>
        <option value="t">true</option>
        <option value="f">false</option>
      </NativeSelect>
    )
  if (editor === 'select' && type?.enumValues !== undefined)
    return (
      <NativeSelect id={id} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{placeholder}</option>
        {type.enumValues.map((v) => (
          <option key={v} value={v}>
            {v}
          </option>
        ))}
      </NativeSelect>
    )
  if (editor === 'textarea' || editor === 'json')
    return (
      <Textarea
        id={id}
        rows={editor === 'json' ? 4 : 2}
        className={`inline-block w-96 max-w-full align-top ${editor === 'json' ? 'font-mono text-xs' : ''}`}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
    )
  return (
    <Input
      id={id}
      className={`inline-block w-64 max-w-full ${type?.alignRight === true ? 'text-end' : ''}`}
      value={value}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
    />
  )
}
