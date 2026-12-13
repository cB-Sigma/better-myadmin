import type {
  ContainerDescription,
  ObjectRef,
  RelationDescription,
  TypeInfo,
} from '@bettermyadmin/engine-api'
import { Button, Loading, NativeSelect, Table, Textarea } from '@bettermyadmin/ui'
import { useQueries } from '@tanstack/react-query'
import { useRouter } from '@tanstack/react-router'
import { useMemo, useState } from 'react'
import { engineApi } from '../../lib/engine/api.ts'
import { t } from '../../lib/i18n'
import { qk } from '../../lib/queryKeys.ts'
import { ForeignPicker, ForeignPickerButton } from './ForeignPicker.tsx'
import { TemporalTool } from './ValueTools.tsx'
import { EngineErrorBox } from './common.tsx'
import { referenceText, relationsOfField } from './foreign.ts'
import { emptyBrowseState, formatBrowseState } from './records.ts'
import { type ExampleEntry, emptyEntry, entryOperator, exampleRows } from './searchForm.ts'
import { temporalOf } from './valueText.ts'

const nsOf = (ref: ObjectRef): ObjectRef => ({ server: ref.server, path: ref.path.slice(0, -1) })

/**
 * The Search tab of a record container: query by example
 * (docs/architecture/18-multi-engine.md#the-postgresql-pages-second-slice). One line per column
 * with the operators the type catalogue declares for the column's type; the filled lines become
 * the filter of the Browse page, carried in its address — the same filter its own builder edits,
 * so the result can be refined, bookmarked and paged there. No statement is written here.
 */
export function TableSearchPage({
  description: d,
  base,
}: { description: ContainerDescription; base: string }) {
  const router = useRouter()
  const ns = nsOf(d.ref)
  const fields = useMemo(
    () => d.fields.map((f) => ({ name: f.path.join('.'), type: f.nativeType })),
    [d.fields],
  )
  const wanted = useMemo(() => [...new Set(fields.map((f) => f.type))], [fields])
  const types = useQueries({
    queries: wanted.map((nativeType) => ({
      queryKey: qk.engineTypeInfo(ns, nativeType),
      queryFn: () => engineApi.typeInfo(ns, nativeType),
      staleTime: 300_000,
    })),
  })
  const info = new Map<string, TypeInfo>()
  wanted.forEach((nativeType, i) => {
    const data = types[i]?.data
    if (data !== undefined) info.set(nativeType, data)
  })
  const typeOf = useMemo(() => new Map(fields.map((f) => [f.name, f.type])), [fields])
  const operatorsOf = (field: string) => info.get(typeOf.get(field) ?? '')?.operators
  const [entries, setEntries] = useState<ReadonlyMap<string, ExampleEntry>>(new Map())
  const [match, setMatch] = useState<'all' | 'any'>('all')
  const [picker, setPicker] = useState<RelationDescription | null>(null)
  const set = (field: string, patch: Partial<ExampleEntry>) =>
    setEntries((prev) => new Map(prev).set(field, { ...(prev.get(field) ?? emptyEntry()), ...patch }))
  const setValue = (field: string, k: number, text: string) => {
    const values = [...(entries.get(field) ?? emptyEntry()).values]
    values[k] = text
    set(field, { values })
  }
  const failed = types.find((q) => q.isError)
  if (types.some((q) => q.isPending)) return <Loading />
  const rows = exampleRows(
    fields.map((f) => f.name),
    entries,
    operatorsOf,
  )
  const submit = () =>
    router.history.push(`${base}/browse${formatBrowseState({ ...emptyBrowseState(), rows, match })}`)
  return (
    <form
      className="space-y-3"
      data-testid="engine-table-search"
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      {failed !== undefined && <EngineErrorBox error={failed.error} />}
      <p className="text-[13px] text-fg-muted">
        {/* i18n-new: above the table Search form: how to use it */}
        {t('Fill in the columns to search by; the others are not part of the search.')}
      </p>
      <div className="overflow-x-auto">
        <Table zebra className="min-w-full">
          <thead>
            <tr>
              <th>{t('Column')}</th>
              <th>{t('Operator')}</th>
              <th className="w-full">{t('Value')}</th>
            </tr>
          </thead>
          <tbody>
            {fields.map((f) => {
              const ops = operatorsOf(f.name)
              const entry = entries.get(f.name) ?? emptyEntry()
              const op = entryOperator(entry, ops)
              const choices = info.get(f.type)?.enumValues
              const id = `engine_search_${f.name}`
              return (
                <tr key={f.name} data-field={f.name}>
                  <th scope="row" className="text-left align-top">
                    <label htmlFor={id} className="block break-words">
                      {f.name}
                    </label>
                    <bdo dir="ltr" className="block break-words font-normal text-fg-muted text-xs">
                      {f.type}
                    </bdo>
                  </th>
                  <td>
                    {ops === undefined || ops.length === 0 ? (
                      <em className="text-fg-muted text-xs">
                        {/* i18n-new: a column whose type has no search operators */}
                        {t('not searchable')}
                      </em>
                    ) : (
                      <NativeSelect
                        aria-label={`${t('Operator')}: ${f.name}`}
                        className="max-w-[9rem]"
                        value={op?.op ?? ''}
                        onChange={(e) => set(f.name, { op: e.target.value })}
                        data-testid="engine-search-op"
                      >
                        {ops.map((o) => (
                          <option key={o.op} value={o.op}>
                            {o.label}
                          </option>
                        ))}
                      </NativeSelect>
                    )}
                  </td>
                  <td>
                    {op === undefined || op.operands === 0 ? null : op.operands === 'list' ? (
                      <Textarea
                        id={id}
                        rows={2}
                        style={{ width: '100%', minWidth: '6rem' }}
                        // i18n-new: placeholder of the values of an IN (…) condition of the filter
                        placeholder={t('One value per line, or separated by commas')}
                        value={entry.values[0] ?? ''}
                        onChange={(e) => setValue(f.name, 0, e.target.value)}
                        data-testid="engine-search-value"
                      />
                    ) : (
                      <span className="flex flex-wrap items-center gap-1.5">
                        {Array.from({ length: op.operands }, (_, k) =>
                          choices !== undefined ? (
                            <NativeSelect
                              // biome-ignore lint/suspicious/noArrayIndexKey: first and second operand
                              key={k}
                              id={k === 0 ? id : undefined}
                              aria-label={k === 0 ? undefined : `${t('Value')} 2: ${f.name}`}
                              value={entry.values[k] ?? ''}
                              onChange={(e) => setValue(f.name, k, e.target.value)}
                              data-testid="engine-search-value"
                            >
                              <option value="" />
                              {choices.map((v) => (
                                <option key={v} value={v}>
                                  {v}
                                </option>
                              ))}
                            </NativeSelect>
                          ) : (
                            <input
                              // biome-ignore lint/suspicious/noArrayIndexKey: first and second operand
                              key={k}
                              id={k === 0 ? id : undefined}
                              aria-label={k === 0 ? undefined : `${t('Value')} 2: ${f.name}`}
                              type="text"
                              className="h-7 w-full min-w-[6rem] max-w-[20rem] rounded border border-border bg-bg px-2"
                              value={entry.values[k] ?? ''}
                              onChange={(e) => setValue(f.name, k, e.target.value)}
                              data-testid="engine-search-value"
                              autoComplete="off"
                            />
                          ),
                        )}
                        {relationsOfField(d.relations, f.name)[0] !== undefined && (
                          <ForeignPickerButton
                            field={f.name}
                            onOpen={() => setPicker(relationsOfField(d.relations, f.name)[0] ?? null)}
                          />
                        )}
                        {choices === undefined &&
                          temporalOf(info.get(f.type)?.rep) !== null &&
                          Array.from({ length: op.operands }, (_, k) => (
                            <TemporalTool
                              // biome-ignore lint/suspicious/noArrayIndexKey: first and second operand
                              key={`picker-${k}`}
                              kind={
                                temporalOf(info.get(f.type)?.rep) as NonNullable<
                                  ReturnType<typeof temporalOf>
                                >
                              }
                              nativeType={f.type}
                              value={entry.values[k] ?? ''}
                              onChange={(text) => setValue(f.name, k, text)}
                            />
                          ))}
                      </span>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </Table>
      </div>
      {picker !== null && (
        <ForeignPicker
          relation={picker}
          current={
            new Map(
              picker.fields.flatMap((p) => {
                const v = entries.get(p.join('.'))?.values[0]
                return v !== undefined && v !== '' ? [[p.join('.'), v] as const] : []
              }),
            )
          }
          onPick={(values) => {
            // the picked record's key becomes what each field of the reference is compared with
            setEntries((prev) => {
              const next = new Map(prev)
              for (const [field, cell] of values) {
                const text = referenceText(cell)
                if (text === null) continue
                const entry = next.get(field) ?? emptyEntry()
                next.set(field, { ...entry, values: [text, ...entry.values.slice(1)] })
              }
              return next
            })
            setPicker(null)
          }}
          onClose={() => setPicker(null)}
        />
      )}
      <div className="flex flex-wrap items-center gap-3 text-[13px]">
        {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label */}
        <label className="flex items-center gap-1">
          {/* i18n-new: label of the choice whether every condition or any one of them has to hold */}
          {t('Rows must match')}
          <NativeSelect
            value={match}
            onChange={(e) => setMatch(e.target.value === 'any' ? 'any' : 'all')}
            data-testid="engine-search-match"
          >
            {/* i18n-new: every condition of the search has to hold */}
            <option value="all">{t('all conditions')}</option>
            {/* i18n-new: one condition of the search is enough */}
            <option value="any">{t('any condition')}</option>
          </NativeSelect>
        </label>
        <Button type="submit" variant="primary" data-testid="engine-search-go">
          {t('Go')}
        </Button>
        <Button type="button" onClick={() => setEntries(new Map())} data-testid="engine-search-reset">
          {t('Reset')}
        </Button>
        <span className="text-fg-muted text-xs" data-testid="engine-search-conditions">
          {/* i18n-new: how many conditions the table Search form has so far */}
          {t('Conditions: %d', rows.length)}
        </span>
      </div>
    </form>
  )
}
