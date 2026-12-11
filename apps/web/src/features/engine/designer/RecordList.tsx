import type { Cell, PropertySpec } from '@bettermyadmin/engine-api'
import { Button, PmaIcon, Table } from '@bettermyadmin/ui'
import { Fragment, useEffect, useRef, useState } from 'react'
import { t } from '../../../lib/i18n'
import { Mark, PropertyControl } from '../objects/forms.tsx'
import { useFormContext } from './context.tsx'
import { type Row, blankRow, itemFields, recordsCell, rowsOf, splitFields } from './plan.ts'

/**
 * A list of records as a grid: the columns of a table, the checks of a domain. The first fields of
 * a record are the cells of its row; the others open below the row. What a record's fields are is
 * the engine's description (`PropertySpec.item`), not this component's knowledge.
 */
export function RecordList({
  name,
  item,
  mode,
  value,
  onChange,
  disabled = false,
}: {
  name: string
  item: readonly PropertySpec[]
  mode: 'create' | 'alter'
  value: Cell | undefined
  onChange: (value: Cell) => void
  disabled?: boolean
}) {
  const rows = rowsOf(value)
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set())
  // the record the form was opened for (a column picked on the Structure page): shown, with all its
  // fields, and ready to type in
  const { focus } = useFormContext()
  const box = useRef<HTMLDivElement>(null)
  const focused = useRef(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the records are there
  useEffect(() => {
    if (focused.current || focus === null || focus.list !== name || rows.length === 0) return
    const at = focus.name === undefined ? rows.length - 1 : rows.findIndex((r) => r.was === focus.name)
    if (at < 0) return
    focused.current = true
    if (focus.name !== undefined) setOpen(new Set([at]))
    requestAnimationFrame(() => {
      const row = box.current?.querySelector<HTMLElement>(`[data-row="${at}"]`)
      row?.scrollIntoView({ block: 'center' })
      row?.querySelector<HTMLElement>('input, select, textarea')?.focus()
    })
  }, [focus, rows.length])
  const set = (next: Row[]) => onChange(recordsCell(next))
  const patch = (i: number, field: string, v: Cell) =>
    set(rows.map((r, j) => (j === i ? { ...r, [field]: v } : r)))
  const remove = (i: number) => {
    set(rows.filter((_, j) => j !== i))
    setOpen(new Set([...open].filter((j) => j !== i).map((j) => (j > i ? j - 1 : j))))
  }
  const toggle = (i: number) => {
    const next = new Set(open)
    if (next.has(i)) next.delete(i)
    else next.add(i)
    setOpen(next)
  }
  const existed = (r: Row) => typeof r.was === 'string' && r.was !== ''
  return (
    <div className="space-y-2" data-list={name} ref={box}>
      <div className="max-w-full overflow-x-auto">
        <Table className="w-full [&_td]:align-top" data-testid={`list-${name}`}>
          <thead>
            <tr>
              {splitFields(itemFields(item, 'create')).main.map((s) => (
                <th key={s.name} className="whitespace-nowrap text-left">
                  {s.label}
                  {s.required === true && <span className="text-error"> *</span>}
                </th>
              ))}
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={99} className="text-fg-muted" data-testid={`list-${name}-empty`}>
                  {/* i18n-new: an empty list of records in a form (no column yet) */}
                  {t('None yet.')}
                </td>
              </tr>
            )}
            {rows.map((r, i) => {
              // a record read from the server has its alter-only fields; a new one does not
              const fields = itemFields(item, mode === 'alter' && existed(r) ? 'alter' : 'create')
              const { main, more } = splitFields(fields)
              // the heading has the fields of a new record: the cells keep its order
              const head = splitFields(itemFields(item, 'create')).main
              const renamed = existed(r) && r.was !== r.name
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: records are positional while they are edited
                <Fragment key={i}>
                  <tr data-row={i} data-row-name={typeof r.name === 'string' ? r.name : ''}>
                    {head.map((h) => {
                      const s = main.find((m) => m.name === h.name)
                      return (
                        <td key={h.name}>
                          {s !== undefined && (
                            <PropertyControl
                              spec={s}
                              value={r[s.name]}
                              disabled={disabled}
                              compact
                              onChange={(v) => patch(i, s.name, v)}
                            />
                          )}
                          {h.name === 'name' && mode === 'alter' && !existed(r) && (
                            <div className="mt-0.5">
                              {/* i18n-new: mark of a record (a column) the form adds to an existing object */}
                              <Mark tone="good">{t('New')}</Mark>
                            </div>
                          )}
                          {h.name === 'name' && renamed && (
                            <div className="mt-0.5 text-xs text-fg-muted" data-testid="list-renamed">
                              {/* i18n-new: under a changed name in a form: the name the column has now; %s is that name */}
                              {t('Renames %s').replace('%s', String(r.was))}
                            </div>
                          )}
                        </td>
                      )
                    })}
                    <td className="whitespace-nowrap">
                      {more.length > 0 && (
                        <Button
                          size="sm"
                          variant="link"
                          onClick={() => toggle(i)}
                          aria-expanded={open.has(i)}
                          data-action="more"
                        >
                          {/* i18n-new: opens the less common fields of a record (a column) in a form */}
                          {open.has(i) ? t('Less') : t('More…')}
                        </Button>
                      )}{' '}
                      <Button
                        size="sm"
                        variant="link"
                        className="text-error"
                        disabled={disabled}
                        onClick={() => remove(i)}
                        data-action="remove"
                      >
                        {existed(r) ? t('Drop') : t('Remove')}
                      </Button>
                    </td>
                  </tr>
                  {open.has(i) && more.length > 0 && (
                    <tr data-row-more={i}>
                      <td colSpan={99} className="bg-bg-subtle">
                        <div className="grid grid-cols-[repeat(auto-fill,minmax(15rem,1fr))] gap-x-4 gap-y-2 p-1">
                          {more.map((s) => (
                            // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
                            <label key={s.name} className="block text-[13px]">
                              <span className="mb-0.5 block text-fg-muted">{s.label}</span>
                              <PropertyControl
                                spec={s}
                                value={r[s.name]}
                                disabled={disabled}
                                compact
                                onChange={(v) => patch(i, s.name, v)}
                              />
                              {s.help !== undefined && (
                                <span className="mt-0.5 block text-xs text-fg-muted">{s.help}</span>
                              )}
                            </label>
                          ))}
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              )
            })}
          </tbody>
        </Table>
      </div>
      <Button
        size="sm"
        disabled={disabled}
        onClick={() => set([...rows, blankRow(item)])}
        data-testid={`list-${name}-add`}
      >
        <PmaIcon name="b_insrow" /> {/* i18n-new: adds a record (a column) to a list in a form */}
        {t('Add')}
      </Button>
    </div>
  )
}
