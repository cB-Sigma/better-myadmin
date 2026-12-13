import type { ContainerDescription, InsertFormField, ObjectRef, TypeInfo } from '@bettermyadmin/engine-api'
import {
  Button,
  Input,
  Loading,
  NativeCheckbox,
  NativeSelect,
  PreviewSqlDialog,
  Table,
  Textarea,
  showMessage,
} from '@bettermyadmin/ui'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { useRouter } from '@tanstack/react-router'
import { useEffect, useMemo, useState } from 'react'
import { engineApi } from '../../lib/engine/api.ts'
import { capsOf } from '../../lib/engine/caps.ts'
import { BYTES_KIND, OWN_KIND, kindsOf, startKind } from '../../lib/engine/grid.ts'
import { ngettext, t } from '../../lib/i18n'
import { qk } from '../../lib/queryKeys.ts'
import { useServerScope } from '../shell/scope.ts'
import { BytesTool, TemporalTool } from './ValueTools.tsx'
import { EngineErrorBox, fill } from './common.tsx'
import { type InsertEntry, InvalidEntryError, initialEntry, insertChange, previewText } from './records.ts'
import { SpatialField } from './spatial/SpatialField.tsx'
import { useUploadLimit } from './uploadLimit.ts'
import { hexOf, temporalOf } from './valueText.ts'

const nsOf = (ref: ObjectRef): ObjectRef => ({ server: ref.server, path: ref.path.slice(0, -1) })

/**
 * The Insert page (docs/architecture/18-multi-engine.md#records): one line per field from the
 * server's insert form — the type, how the field starts (its default, NULL, or a value to type),
 * the functions the type catalogue offers for it, and an editor by the type's kind. The record goes
 * through a change set, so what is refused is shown as the server said it.
 *
 * A field the engine numbers unless the insert asks otherwise (`identity: 'on-request'`) starts as
 * "numbered by the server"; with the capability `edit.explicitIdentity` a tick lets a value be
 * typed for it, and the insert is then sent as one with an explicit identity.
 */
export function InsertPage({ description: d, base }: { description: ContainerDescription; base: string }) {
  const router = useRouter()
  const qc = useQueryClient()
  const ns = nsOf(d.ref)
  const explicitIdentity = capsOf(useServerScope(d.ref.server).data).has('edit.explicitIdentity')
  // the on-request identity fields the user chose to give a value
  const [explicit, setExplicit] = useState<ReadonlySet<string>>(new Set())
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
  const maxBytes = useUploadLimit(d.ref)
  const [entries, setEntries] = useState<Record<string, InsertEntry>>({})
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const [preview, setPreview] = useState<string | null>(null)
  const [after, setAfter] = useState<'browse' | 'again'>('browse')
  useEffect(() => {
    if (form.data !== undefined)
      setEntries(Object.fromEntries(form.data.fields.map((f) => [f.path.join('.'), initialEntry(f)])))
  }, [form.data])
  if (form.isError) return <EngineErrorBox error={form.error} />
  if (form.data === undefined) return <Loading />

  const set = (f: InsertFormField, patch: Partial<InsertEntry>) =>
    setEntries((prev) => {
      const key = f.path.join('.')
      return { ...prev, [key]: { ...(prev[key] ?? initialEntry(f)), ...patch } }
    })
  // the kind a value is stored as when none was chosen: bytes in a binary field that takes them
  const kindOf = (f: InsertFormField): string =>
    startKind({ rep: info(f)?.rep ?? 'text', valueKinds: f.valueKinds ?? null })
  const changes = () => [insertChange(fields, entries, (f) => info(f)?.functions ?? [], kindOf)]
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
      const r = await engineApi.applyChanges(d.ref, { changes: changes() })
      const refused = r.results.find((x) => x.error !== undefined)?.error
      if (!r.ok || refused !== undefined) {
        setError(refused ?? new Error(t('Error')))
        return
      }
      showMessage(fill(ngettext('%1$d row inserted.', '%1$d rows inserted.', 1), 1), null, 'success')
      await qc.invalidateQueries({ queryKey: qk.engineContainer(d.ref) })
      if (after === 'browse') router.history.push(`${base}/browse`)
      else {
        setEntries(Object.fromEntries(fields.map((f) => [f.path.join('.'), initialEntry(f)])))
        setExplicit(new Set())
      }
    } catch (e) {
      setError(refusal(e))
    } finally {
      setBusy(false)
    }
  }
  const showPreview = async () => {
    setError(null)
    try {
      setPreview(previewText((await engineApi.previewChanges(d.ref, { changes: changes() })).statements))
    } catch (e) {
      setError(refusal(e))
    }
  }

  return (
    <form
      className="space-y-3"
      data-testid="engine-insert"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      {error !== null && <EngineErrorBox error={error} onRetry={() => void submit()} retrying={busy} />}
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
            const e = entries[key] ?? initialEntry(f)
            const type = info(f)
            const fn = type?.functions.find((x) => x.name === e.fn)
            const noValue = fn !== undefined && !fn.takesValue
            const id = `engine_field_${key}`
            // numbered by the server unless the insert asks: typed only after the user asked
            const onRequest = f.identity === 'on-request'
            const numbered = onRequest && !explicit.has(key)
            const editable = f.editable && !numbered
            // the kinds the field takes beside its type's own: how the typed value is stored
            const kinds = kindsOf({ valueKinds: f.valueKinds ?? null })
            const kind = e.kind ?? kindOf(f)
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
                      onChange={(ev) => set(f, { fn: ev.target.value, mode: 'value' })}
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
                        set(f, {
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
                            ? f.default !== null
                              ? f.default
                              : f.identity !== null
                                ? // i18n-new: in the insert form, an identity column the server numbers itself
                                  t('numbered by the server')
                                : ''
                            : ''
                      }
                      onChange={(text) => set(f, { text, mode: 'value' })}
                    />
                  )}
                  {editable && !noValue && kind === OWN_KIND && temporalOf(type?.rep) !== null && (
                    <TemporalTool
                      kind={temporalOf(type?.rep) as NonNullable<ReturnType<typeof temporalOf>>}
                      nativeType={f.nativeType}
                      value={e.mode === 'value' ? e.text : ''}
                      onChange={(text) => set(f, { text, mode: 'value' })}
                    />
                  )}
                  {editable &&
                    !noValue &&
                    (kind === BYTES_KIND || (kind === OWN_KIND && type?.rep === 'bytes')) && (
                      <BytesTool
                        name={`${key}.bin`}
                        hex={e.mode === 'value' ? e.text : null}
                        maxBytes={maxBytes}
                        // read from a file the value is bytes, written as hexadecimal digits whatever the field's own text form
                        onBytes={(bytes) => set(f, { text: hexOf(bytes), mode: 'value', kind: BYTES_KIND })}
                      />
                    )}
                  {editable && !noValue && kinds.length > 1 && (
                    // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
                    <label className="ms-2 inline-flex items-center gap-1 align-top text-fg-muted text-xs">
                      {/* i18n-new: label of the choice, beside a field of the insert form, of the kind a value is stored as (integer, real, text, blob) */}
                      {t('Store as')}
                      <NativeSelect
                        value={kind}
                        disabled={e.fn !== ''}
                        onChange={(ev) => set(f, { kind: ev.target.value })}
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
                        checked={explicit.has(key)}
                        data-testid="engine-insert-explicit"
                        onChange={(ev) => {
                          const on = ev.target.checked
                          setExplicit((prev) => {
                            const next = new Set(prev)
                            if (on) next.add(key)
                            else next.delete(key)
                            return next
                          })
                          // unticked: the field goes back to what the server gives it
                          if (!on) set(f, { mode: f.initial, text: '', fn: '' })
                        }}
                      />
                      {/* i18n-new: in the insert form, beside a column the server numbers: lets the user type its value instead */}
                      {t('Set an explicit value')}
                    </label>
                  )}
                  {editable && !onRequest && e.mode === 'value' && f.initial !== 'value' && e.fn === '' && (
                    <button
                      type="button"
                      className="ms-2 cursor-pointer text-accent text-xs hover:underline"
                      onClick={() => set(f, { mode: f.initial, text: '' })}
                    >
                      {/* i18n-new: in the insert form, puts a field back to "use the column's default" */}
                      {f.initial === 'null' ? 'NULL' : t('Use default')}
                    </button>
                  )}
                </td>
              </tr>
            )
          })}
        </tbody>
      </Table>
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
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
    </form>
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
