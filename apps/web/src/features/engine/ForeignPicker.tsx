import type { Cell, RelationDescription } from '@bettermyadmin/engine-api'
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Loading,
  Table,
} from '@bettermyadmin/ui'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { Link2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { engineApi } from '../../lib/engine/api.ts'
import { capsOf } from '../../lib/engine/caps.ts'
import { cellView } from '../../lib/engine/grid.ts'
import { pgettext, t } from '../../lib/i18n'
import { qk } from '../../lib/queryKeys.ts'
import { useServerScope } from '../shell/scope.ts'
import { EngineErrorBox } from './common.tsx'
import { pickedValues, pickerFields, pickerFilter, referenceText } from './foreign.ts'

const PAGE = 25

/**
 * "Browse foreign values": the records a reference can name, to pick one from
 * (docs/architecture/18-multi-engine.md#references-in-the-data-pages). It shows the target of the
 * reference — the referenced fields first, then what tells its records apart — a page at a time,
 * narrowed by a text looked for in every shown field (capability `filter.text`). Picking a record
 * gives the form the value of every field of the reference at once, so a reference of several
 * fields cannot be filled with halves of two records.
 */
export function ForeignPicker({
  relation,
  current,
  onPick,
  onClose,
}: {
  relation: RelationDescription
  /** By field of the reference: the value the form holds now, to mark the record it names. */
  current?: ReadonlyMap<string, string>
  onPick: (values: ReadonlyMap<string, Cell>) => void
  onClose: () => void
}) {
  const target = relation.target
  const caps = capsOf(useServerScope(target.server).data)
  const canSearch = caps.has('filter.text')
  const [text, setText] = useState('')
  const [wanted, setWanted] = useState('')
  const [pos, setPos] = useState(0)
  useEffect(() => {
    const id = setTimeout(() => {
      setWanted(text)
      setPos(0)
    }, 250)
    return () => clearTimeout(id)
  }, [text])
  const description = useQuery({
    queryKey: qk.engineDescription(target),
    queryFn: () => engineApi.describe(target),
    staleTime: 30_000,
    retry: false,
  })
  const fields = useMemo(
    () => (description.data === undefined ? [] : pickerFields(description.data, relation)),
    [description.data, relation],
  )
  const keys = relation.targetFields.map((f) => f.join('.'))
  const request = {
    filter: pickerFilter(wanted, fields),
    sort: keys.map((k) => ({ field: [k], dir: 'asc' as const })),
    page: { offset: pos, limit: PAGE },
    projection: fields.map((f) => [f]),
    truncate: 80,
    count: 'none' as const,
  }
  const page = useQuery({
    queryKey: qk.engineRecords(target, { picker: true, ...request }),
    queryFn: ({ signal }) => engineApi.browse(target, request, signal),
    enabled: fields.length > 0,
    placeholderData: keepPreviousData,
    staleTime: 0,
    retry: false,
  })
  const columns = page.data?.columns?.map((c) => c.name) ?? []
  const records = page.data?.records ?? []
  const where = target.path.map((s) => s.name).join('.')
  const isCurrent = (values: readonly Cell[]) =>
    current !== undefined &&
    relation.fields.every((f, i) => {
      const at = columns.indexOf(keys[i] as string)
      return at !== -1 && current.get(f.join('.')) === referenceText(values[at] ?? null)
    })
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent size="lg" aria-describedby={undefined} closeLabel={t('Close')}>
        <DialogHeader>
          <DialogTitle>
            {t('Browse foreign values')}: <bdo dir="ltr">{where}</bdo>
          </DialogTitle>
        </DialogHeader>
        <DialogBody>
          <div className="space-y-2 text-[13px]" data-testid="engine-fk-picker">
            {canSearch && (
              <label className="flex flex-wrap items-center gap-2">
                {t('Search:')}
                <input
                  type="search"
                  className="h-7 w-72 max-w-full rounded border border-border bg-bg px-2"
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  // biome-ignore lint/a11y/noAutofocus: the dialog is its search box
                  autoFocus
                  data-testid="engine-fk-search"
                />
              </label>
            )}
            {description.isError && <EngineErrorBox error={description.error} />}
            {page.isError && <EngineErrorBox error={page.error} />}
            {(description.isPending || (page.isPending && fields.length > 0)) && <Loading />}
            {page.data !== undefined && (
              <div className={`overflow-x-auto ${page.isPlaceholderData ? 'opacity-60' : ''}`}>
                <Table zebra className="min-w-full" data-testid="engine-fk-rows">
                  <thead>
                    <tr>
                      <th className="w-6" />
                      {columns.map((c) => (
                        <th key={c} data-column={c} className={keys.includes(c) ? '' : 'font-normal'}>
                          {c}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {records.length === 0 && (
                      <tr>
                        <td colSpan={columns.length + 1} className="text-fg-muted">
                          {/* i18n-new: the foreign-key picker found no referenced rows */}
                          {t('No rows.')}
                        </td>
                      </tr>
                    )}
                    {records.map((r, i) => {
                      const values = Array.isArray(r.values) ? (r.values as Cell[]) : []
                      const picked = pickedValues(relation, columns, values)
                      const label = keys.map(
                        (k) => referenceText(values[columns.indexOf(k)] ?? null) ?? 'NULL',
                      )
                      return (
                        <tr
                          // biome-ignore lint/suspicious/noArrayIndexKey: a page of rows in the order the server sent them
                          key={i}
                          data-fk-row={label.join('\u0000')}
                          data-current={isCurrent(values) ? 'true' : undefined}
                          className={isCurrent(values) ? 'bg-bg-inset!' : ''}
                        >
                          <td>
                            <Button
                              size="sm"
                              variant="link"
                              disabled={picked === null}
                              onClick={() => picked !== null && onPick(picked)}
                              // i18n-new: button of a row of the "Browse foreign values" dialog; %s is the key of the row
                              aria-label={t('Use this value: %s', label.join(', '))}
                              data-testid="engine-fk-use"
                            >
                              {/* i18n-new: button of a row of the "Browse foreign values" dialog */}
                              {t('Use')}
                            </Button>
                          </td>
                          {columns.map((c, k) => {
                            const view = cellView(values[k] ?? null, null, { limitChars: 60 })
                            return (
                              <td
                                key={c}
                                data-column={c}
                                className={view.kind === 'null' ? 'text-fg-subtle italic' : ''}
                              >
                                {view.text}
                                {view.truncated ? '…' : ''}
                              </td>
                            )
                          })}
                        </tr>
                      )
                    })}
                  </tbody>
                </Table>
              </div>
            )}
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                disabled={pos === 0}
                onClick={() => setPos(Math.max(0, pos - PAGE))}
                data-testid="engine-fk-prev"
              >
                ‹ {pgettext('Previous page', 'Previous')}
              </Button>
              <Button
                size="sm"
                disabled={records.length < PAGE}
                onClick={() => setPos(pos + PAGE)}
                data-testid="engine-fk-next"
              >
                {pgettext('Next page', 'Next')} ›
              </Button>
              {records.length > 0 && (
                <span className="text-fg-muted">
                  {t('Showing rows %1s - %2s', pos, pos + records.length - 1)}
                </span>
              )}
            </div>
          </div>
        </DialogBody>
      </DialogContent>
    </Dialog>
  )
}

/** The button beside a field that opens the picker of the field's reference. */
export function ForeignPickerButton({
  field,
  onOpen,
}: {
  field: string
  onOpen: () => void
}) {
  return (
    <button
      type="button"
      className="ms-1 inline-flex cursor-pointer items-center align-middle text-accent hover:text-accent-hover"
      title={t('Browse foreign values')}
      aria-label={`${t('Browse foreign values')}: ${field}`}
      onClick={onOpen}
      data-testid="engine-fk-browse"
      data-fk-field={field}
    >
      <Link2 className="size-4" aria-hidden />
    </button>
  )
}
