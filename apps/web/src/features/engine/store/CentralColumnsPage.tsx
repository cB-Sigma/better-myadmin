import type { EngineCentralColumn } from '@bettermyadmin/contracts'
import type { ObjectRef } from '@bettermyadmin/engine-api'
import {
  Button,
  Input,
  Loading,
  MessageBox,
  NativeCheckbox,
  Table,
  showMessage,
  useConfirm,
} from '@bettermyadmin/ui'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { storeApi } from '../../../lib/engine/store.ts'
import { pgettext, t } from '../../../lib/i18n'
import { qk } from '../../../lib/queryKeys.ts'
import { EngineErrorBox, errorParts } from '../common.tsx'
import { NoStore } from './NoStore.tsx'

const PAGE = 25
const EMPTY: EngineCentralColumn = {
  name: '',
  type: '',
  nullable: false,
  default: null,
  collation: '',
  extra: '',
}

/**
 * The central list of columns of a database (pma: Database → Central columns) on a server of the
 * engine-neutral pages: definitions kept for reuse, in BetterMyAdmin's own store. A column is
 * written by hand here, or put on the list from a table's Structure page.
 */
export default function CentralColumnsPage({ db }: { db: ObjectRef }) {
  const qc = useQueryClient()
  const confirm = useConfirm()
  const [pos, setPos] = useState(0)
  const [filter, setFilter] = useState('')
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState<EngineCentralColumn>(EMPTY)
  const [fresh, setFresh] = useState<EngineCentralColumn>(EMPTY)
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const query = { pos, limit: PAGE, filter }
  const q = useQuery({
    queryKey: qk.storeCentralColumns(db, query),
    queryFn: () => storeApi.centralColumns(db, query),
    placeholderData: keepPreviousData,
  })
  const reload = () => qc.invalidateQueries({ queryKey: qk.storeCentralColumnsAll(db) })
  /** Runs a change; what the server refused is said, and the list is read again either way. */
  const change = async (fn: () => Promise<{ ok: boolean; message: string }>): Promise<boolean> => {
    setBusy(true)
    try {
      const r = await fn()
      showMessage(r.message, null, r.ok ? 'success' : 'error')
      return r.ok
    } catch (e) {
      showMessage(errorParts(e).message, null, 'error')
      return false
    } finally {
      setBusy(false)
      await reload()
    }
  }
  if (q.isPending) return <Loading />
  if (q.isError) return <EngineErrorBox error={q.error} />
  if (!q.data.available) return <NoStore />
  const { columns, total } = q.data
  const add = async () => {
    if (fresh.name.trim() === '' || fresh.type.trim() === '') return
    if (await change(() => storeApi.centralColumnAdd(db, fresh))) setFresh(EMPTY)
  }
  const save = async (original: string) => {
    if (await change(() => storeApi.centralColumnUpdate(db, original, draft))) setEditing(null)
  }
  const remove = async (names: readonly string[]) => {
    const ok = await confirm({
      // i18n-new: confirmation before columns are taken off the central list of columns
      question: t('Remove the chosen columns from the central list?'),
      destructive: true,
    })
    if (!ok) return
    if (await change(() => storeApi.centralColumnsDelete(db, names))) setPicked(new Set())
  }
  return (
    <div className="space-y-4" data-testid="engine-central-columns">
      <form
        className="flex flex-wrap items-end gap-2 text-[13px]"
        onSubmit={(e) => {
          e.preventDefault()
          void add()
        }}
        data-testid="central-add"
      >
        <ColumnFields value={fresh} onChange={setFresh} idPrefix="central_new" />
        <Button type="submit" variant="primary" disabled={busy} data-testid="central-add-go">
          {t('Add column')}
        </Button>
      </form>
      <div className="flex flex-wrap items-center gap-3 text-[13px]">
        <Input
          type="search"
          className="w-56"
          placeholder={t('Filter')}
          aria-label={t('Filter')}
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value)
            setPos(0)
          }}
          data-testid="central-filter"
        />
        <span className="text-fg-muted" data-testid="central-total">
          {total}
        </span>
        {picked.size > 0 && (
          <Button
            size="sm"
            disabled={busy}
            onClick={() => void remove([...picked])}
            data-testid="central-delete"
          >
            {t('Delete')}
          </Button>
        )}
      </div>
      {columns.length === 0 ? (
        <MessageBox
          type="info"
          text={
            filter !== ''
              ? // i18n-new: shown when a name filter or the object search finds nothing
                t('No matches found')
              : t('The central list of columns for the current database is empty')
          }
        />
      ) : (
        <Table zebra data-testid="central-list">
          <thead>
            <tr>
              <th />
              <th>{t('Name')}</th>
              <th>{t('Type')}</th>
              <th>{t('Null')}</th>
              <th>{t('Default')}</th>
              <th>{t('Collation')}</th>
              <th>{t('Extra')}</th>
              <th>{t('Action')}</th>
            </tr>
          </thead>
          <tbody>
            {columns.map((c) =>
              editing === c.name ? (
                <tr key={c.name} data-column={c.name} data-editing="true">
                  <td />
                  <td colSpan={6}>
                    <div className="flex flex-wrap items-end gap-2">
                      <ColumnFields value={draft} onChange={setDraft} idPrefix="central_edit" />
                    </div>
                  </td>
                  <td className="whitespace-nowrap">
                    <span className="inline-flex gap-2">
                      <Button size="sm" variant="primary" disabled={busy} onClick={() => void save(c.name)}>
                        {t('Save')}
                      </Button>
                      <Button size="sm" onClick={() => setEditing(null)}>
                        {t('Cancel')}
                      </Button>
                    </span>
                  </td>
                </tr>
              ) : (
                <tr key={c.name} data-column={c.name}>
                  <td>
                    <NativeCheckbox
                      aria-label={c.name}
                      checked={picked.has(c.name)}
                      onChange={(e) => {
                        const next = new Set(picked)
                        if (e.target.checked) next.add(c.name)
                        else next.delete(c.name)
                        setPicked(next)
                      }}
                    />
                  </td>
                  <th scope="row" className="text-left font-normal">
                    {c.name}
                  </th>
                  <td className="font-mono text-xs">{c.type}</td>
                  <td>{c.nullable ? t('Yes') : t('No')}</td>
                  <td className="font-mono text-xs">{c.default ?? ''}</td>
                  <td>{c.collation}</td>
                  <td>{c.extra}</td>
                  <td className="whitespace-nowrap">
                    <span className="inline-flex gap-2">
                      <Button
                        size="sm"
                        onClick={() => {
                          setDraft(c)
                          setEditing(c.name)
                        }}
                        data-testid="central-edit"
                      >
                        {t('Edit')}
                      </Button>
                      <Button size="sm" disabled={busy} onClick={() => void remove([c.name])}>
                        {t('Delete')}
                      </Button>
                    </span>
                  </td>
                </tr>
              ),
            )}
          </tbody>
        </Table>
      )}
      {total > PAGE && (
        <div className="flex items-center gap-3 text-[13px]">
          <Button size="sm" disabled={pos === 0} onClick={() => setPos(Math.max(0, pos - PAGE))}>
            {pgettext('Previous page', 'Previous')}
          </Button>
          <span className="text-fg-muted">
            {pos + 1}–{Math.min(total, pos + PAGE)} / {total}
          </span>
          <Button size="sm" disabled={pos + PAGE >= total} onClick={() => setPos(pos + PAGE)}>
            {pgettext('Next page', 'Next')}
          </Button>
        </div>
      )}
    </div>
  )
}

function ColumnFields({
  value,
  onChange,
  idPrefix,
}: {
  value: EngineCentralColumn
  onChange: (v: EngineCentralColumn) => void
  idPrefix: string
}) {
  const field = (key: 'name' | 'type' | 'collation' | 'extra', label: string, width: string) => (
    <label className="flex flex-col gap-0.5" htmlFor={`${idPrefix}_${key}`}>
      <span className="text-fg-muted text-xs">{label}</span>
      <Input
        id={`${idPrefix}_${key}`}
        name={key}
        className={width}
        value={value[key]}
        onChange={(e) => onChange({ ...value, [key]: e.target.value })}
      />
    </label>
  )
  return (
    <>
      {field('name', t('Name'), 'w-40')}
      {field('type', t('Type'), 'w-44')}
      <label className="flex flex-col gap-0.5" htmlFor={`${idPrefix}_default`}>
        <span className="text-fg-muted text-xs">{t('Default')}</span>
        <Input
          id={`${idPrefix}_default`}
          name="default"
          className="w-36"
          value={value.default ?? ''}
          onChange={(e) => onChange({ ...value, default: e.target.value === '' ? null : e.target.value })}
        />
      </label>
      {field('collation', t('Collation'), 'w-32')}
      {field('extra', t('Extra'), 'w-28')}
      <label className="flex h-7 items-center gap-1" htmlFor={`${idPrefix}_null`}>
        <NativeCheckbox
          id={`${idPrefix}_null`}
          name="nullable"
          checked={value.nullable}
          onChange={(e) => onChange({ ...value, nullable: e.target.checked })}
        />
        {t('Null')}
      </label>
    </>
  )
}
