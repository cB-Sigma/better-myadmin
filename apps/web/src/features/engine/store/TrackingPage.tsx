import type { EngineTrackingVersion } from '@bettermyadmin/contracts'
import type { ObjectRef } from '@bettermyadmin/engine-api'
import {
  Button,
  Input,
  Loading,
  MessageBox,
  NativeCheckbox,
  NativeSelect,
  PageHeader,
  Table,
  showMessage,
  useConfirm,
} from '@bettermyadmin/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { queryLanguagesOf } from '../../../lib/engine/language.ts'
import { refHref } from '../../../lib/engine/ref.ts'
import { storeApi } from '../../../lib/engine/store.ts'
import { t } from '../../../lib/i18n'
import { qk } from '../../../lib/queryKeys.ts'
import { useServerScope } from '../../shell/scope.ts'
import { EngineCode, EngineErrorBox, errorParts } from '../common.tsx'
import { copyText } from '../resultExport.ts'
import { NoStore } from './NoStore.tsx'

const when = (iso: string): string => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString()
}

const tracks = (v: Pick<EngineTrackingVersion, 'structure' | 'data'>): string =>
  v.structure && v.data ? t('Structure and data') : v.structure ? t('Structure only') : t('Data only')

/** What tracking sees and what it does not, said where versions are created. */
function Limits({ console }: { console: boolean }) {
  return (
    <p className="max-w-[60rem] text-fg-muted text-xs" data-testid="tracking-limits">
      {console
        ? // i18n-new: under the tracking page of a table on a server without a configuration storage: what is recorded
          t(
            'Recorded are the statements run through BetterMyAdmin while a version is active: changes of rows in the grid and the insert form, changes made with the object forms, and statements of the query page that name the table. What other programs run is not seen, and a statement of a transaction that is rolled back later stays in the log.',
          )
        : // i18n-new: under the tracking page of a table, on an engine whose statements cannot be attributed to a table: what is recorded
          t(
            'Recorded are the changes of rows made in the grid and the insert form of BetterMyAdmin while a version is active. On this server, statements typed on the query page and changes made with the object forms are not recorded, and what other programs run is not seen.',
          )}
    </p>
  )
}

/**
 * Tracking of a table (pma: Table → Tracking) on a server of the engine-neutral pages: versions,
 * each with the table as it was when the version was created and the log of the statements that
 * changed it since. Kept in BetterMyAdmin's own store.
 */
export default function TrackingPage({ actual }: { actual: ObjectRef }) {
  const qc = useQueryClient()
  const confirm = useConfirm()
  const [structure, setStructure] = useState(true)
  const [data, setData] = useState(true)
  const [busy, setBusy] = useState(false)
  const [shown, setShown] = useState<number | null>(null)
  const q = useQuery({ queryKey: qk.storeTracking(actual), queryFn: () => storeApi.tracking(actual) })
  const act = async (fn: () => Promise<{ message: string }>) => {
    setBusy(true)
    try {
      showMessage((await fn()).message, null, 'success')
    } catch (e) {
      showMessage(errorParts(e).message, null, 'error')
    } finally {
      setBusy(false)
      await qc.invalidateQueries({ queryKey: qk.storeTracking(actual) })
      await qc.invalidateQueries({ queryKey: qk.storeTrackedTables(actual) })
    }
  }
  if (q.isPending) return <Loading />
  if (q.isError) return <EngineErrorBox error={q.error} />
  if (!q.data.available) return <NoStore />
  const { versions, tracked } = q.data
  const head = versions[0]
  const name = actual.path
    .slice(1)
    .map((p) => p.name)
    .join('.')
  const remove = async (v: EngineTrackingVersion) => {
    const ok = await confirm({
      // i18n-new: confirmation before a tracking version and its log are deleted; %s is the version number
      question: t('Delete version %s and what it recorded?', String(v.version)),
      destructive: true,
    })
    if (!ok) return
    if (shown === v.version) setShown(null)
    await act(() => storeApi.trackingDelete(actual, v.version))
  }
  return (
    <div className="space-y-4" data-testid="engine-tracking" data-tracked={tracked ? 'true' : 'false'}>
      <p className="text-[13px]" data-testid="tracking-state">
        {head === undefined
          ? // i18n-new: on the tracking page of a table that has no version yet
            t('This table is not tracked.')
          : tracked
            ? // i18n-new: on the tracking page of a table: the newest version records; %1$s is the version, %2$s what it records
              t('Tracking is active: version %1$s records %2$s.', String(head.version), tracks(head))
            : // i18n-new: on the tracking page of a table: the newest version was stopped; %s is the version
              t('Tracking is not active: version %s was stopped.', String(head.version))}
        {head !== undefined && (
          <Button
            size="sm"
            className="ms-3"
            disabled={busy}
            onClick={() => void act(() => storeApi.trackingToggle(actual, head.version, !tracked))}
            data-testid="tracking-toggle"
          >
            {tracked ? t('Deactivate now') : t('Activate now')}
          </Button>
        )}
      </p>
      <form
        className="flex flex-wrap items-center gap-4 rounded-(--radius) border border-border p-3 text-[13px]"
        onSubmit={(e) => {
          e.preventDefault()
          void act(() => storeApi.trackingCreate(actual, { structure, data }))
        }}
        data-testid="tracking-create"
      >
        <span>
          {/* i18n-new: label of the form that creates the next tracking version of a table; %1$s is the version number, %2$s the table */}
          {t('Create version %1$s of %2$s', String((head?.version ?? 0) + 1), name)}
        </span>
        <label className="flex items-center gap-1" htmlFor="tracking_structure">
          <NativeCheckbox
            id="tracking_structure"
            checked={structure}
            onChange={(e) => setStructure(e.target.checked)}
          />
          {/* i18n-new: option of a new tracking version: record statements that change the table's structure */}
          {t('Track changes of the structure')}
        </label>
        <label className="flex items-center gap-1" htmlFor="tracking_data">
          <NativeCheckbox id="tracking_data" checked={data} onChange={(e) => setData(e.target.checked)} />
          {/* i18n-new: option of a new tracking version: record statements that change the table's rows */}
          {t('Track changes of the data')}
        </label>
        <Button
          type="submit"
          variant="primary"
          disabled={busy || (!structure && !data)}
          data-testid="tracking-create-go"
        >
          {t('Create version')}
        </Button>
      </form>
      <Limits console={q.data.console} />
      {versions.length > 0 && (
        <section>
          <PageHeader>{t('Versions')}</PageHeader>
          <Table zebra data-testid="tracking-versions">
            <thead>
              <tr>
                <th>{t('Version')}</th>
                <th>{t('Created')}</th>
                <th>{t('Updated')}</th>
                {/* i18n-new: column of the list of tracking versions: who created the version */}
                <th>{t('Created by')}</th>
                {/* i18n-new: column of the list of tracking versions: structure, data or both */}
                <th>{t('Records')}</th>
                <th>{t('Status')}</th>
                <th>{t('Action')}</th>
              </tr>
            </thead>
            <tbody>
              {versions.map((v) => (
                <tr key={v.version} data-version={v.version} data-active={v.active ? 'true' : 'false'}>
                  <td className="tabular-nums">{v.version}</td>
                  <td>{when(v.createdAt)}</td>
                  <td>{when(v.updatedAt)}</td>
                  <td>{v.createdBy}</td>
                  <td>{tracks(v)}</td>
                  <td>{v.active ? t('active') : t('not active')}</td>
                  <td className="whitespace-nowrap">
                    <span className="inline-flex gap-2">
                      <Button
                        size="sm"
                        onClick={() => setShown(v.version)}
                        data-testid="tracking-report-open"
                      >
                        {t('Tracking report')}
                      </Button>
                      <Button
                        size="sm"
                        disabled={busy}
                        onClick={() => void remove(v)}
                        data-testid="tracking-delete"
                      >
                        {t('Delete version')}
                      </Button>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        </section>
      )}
      {shown !== null && <Report key={shown} container={actual} version={shown} />}
    </div>
  )
}

function Report({ container, version }: { container: ObjectRef; version: number }) {
  const qc = useQueryClient()
  const [kind, setKind] = useState<'both' | 'structure' | 'data'>('both')
  const [users, setUsers] = useState('*')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  // a date typed in the browser's own time is sent as the instant it names
  const instant = (local: string): string => {
    if (local === '') return ''
    const d = new Date(local)
    return Number.isNaN(d.getTime()) ? '' : d.toISOString()
  }
  const req = { version, kind, users, from: instant(from), to: instant(to) }
  const q = useQuery({
    queryKey: qk.storeTrackingReport(container, req),
    queryFn: () => storeApi.trackingReport(container, req),
  })
  const drop = async (id: number) => {
    try {
      await storeApi.trackingEntryDelete(container, version, id)
    } catch (e) {
      showMessage(errorParts(e).message, null, 'error')
    }
    await qc.invalidateQueries({ queryKey: qk.storeTracking(container) })
  }
  const editor = queryLanguagesOf(useServerScope(container.server).data)[0]?.editor ?? 'sql'
  const copy = () =>
    copyText(
      (q.data?.entries ?? [])
        .map((e) => `-- ${e.at} ${e.username}\n${e.statement.replace(/;?\s*$/, ';')}`)
        .join('\n'),
    )
  return (
    <section className="space-y-3" data-testid="tracking-report" data-version={version}>
      <PageHeader>
        {t('Tracking report')} · {t('Version')} {version}
      </PageHeader>
      <div className="flex flex-wrap items-end gap-3 text-[13px]">
        <label className="flex flex-col gap-0.5" htmlFor="tracking_kind">
          {/* i18n-new: filter of the tracking report: which kind of statements to show */}
          <span className="text-fg-muted text-xs">{t('Show')}</span>
          <NativeSelect
            id="tracking_kind"
            value={kind}
            onChange={(e) => setKind(e.target.value as typeof kind)}
            data-testid="tracking-filter-kind"
          >
            <option value="both">{t('Structure and data')}</option>
            <option value="structure">{t('Structure only')}</option>
            <option value="data">{t('Data only')}</option>
          </NativeSelect>
        </label>
        <label className="flex flex-col gap-0.5" htmlFor="tracking_from">
          {/* i18n-new: filter of the tracking report: statements run at or after this time */}
          <span className="text-fg-muted text-xs">{t('From')}</span>
          <Input
            id="tracking_from"
            type="datetime-local"
            className="w-52"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
        </label>
        <label className="flex flex-col gap-0.5" htmlFor="tracking_to">
          {/* i18n-new: filter of the tracking report: statements run at or before this time */}
          <span className="text-fg-muted text-xs">{t('To')}</span>
          <Input
            id="tracking_to"
            type="datetime-local"
            className="w-52"
            value={to}
            onChange={(e) => setTo(e.target.value)}
          />
        </label>
        <label className="flex flex-col gap-0.5" htmlFor="tracking_users">
          {/* i18n-new: filter of the tracking report: user names separated by commas, * for everyone */}
          <span className="text-fg-muted text-xs">{t('Users (* for all)')}</span>
          <Input
            id="tracking_users"
            className="w-44"
            value={users}
            onChange={(e) => setUsers(e.target.value)}
            data-testid="tracking-filter-users"
          />
        </label>
        <Button size="sm" onClick={() => void copy()} disabled={(q.data?.entries.length ?? 0) === 0}>
          {/* i18n-new: copies the statements of the tracking report as a script */}
          {t('Copy as a script')}
        </Button>
      </div>
      {q.isPending && <Loading />}
      {q.isError && <EngineErrorBox error={q.error} />}
      {q.isSuccess &&
        (q.data.entries.length === 0 ? (
          <MessageBox type="info">
            <span data-testid="tracking-empty">
              {/* i18n-new: the tracking report of a version has no statement (for the chosen filter) */}
              {t('Nothing was recorded.')}
            </span>
          </MessageBox>
        ) : (
          <Table zebra data-testid="tracking-entries">
            <thead>
              <tr>
                <th>{t('Date')}</th>
                <th>{t('Username')}</th>
                <th>{t('Type')}</th>
                {/* i18n-new: column of the tracking report: the statement that was run */}
                <th>{t('Statement')}</th>
                <th>{t('Action')}</th>
              </tr>
            </thead>
            <tbody>
              {q.data.entries.map((e) => (
                <tr key={e.id} data-kind={e.kind} data-operation={e.operation}>
                  <td className="whitespace-nowrap">{when(e.at)}</td>
                  <td>{e.username}</td>
                  <td className="whitespace-nowrap">
                    {e.kind === 'structure' ? t('Structure') : t('Data')}
                    <span className="ms-1 text-fg-muted text-xs">{e.operation}</span>
                  </td>
                  <td>
                    <EngineCode text={e.statement} editor={editor} />
                    {e.params !== null && (
                      <span className="font-mono text-fg-muted text-xs" data-testid="tracking-params">
                        {e.params
                          .map((p, i) => `$${i + 1} = ${p === null ? 'NULL' : JSON.stringify(p)}`)
                          .join(', ')}
                      </span>
                    )}
                  </td>
                  <td>
                    <Button size="sm" onClick={() => void drop(e.id)} data-testid="tracking-entry-delete">
                      {t('Delete')}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        ))}
      {q.isSuccess && q.data.snapshot !== null && (
        <section data-testid="tracking-snapshot">
          <PageHeader>{t('Structure snapshot')}</PageHeader>
          <Table zebra>
            <thead>
              <tr>
                <th>{t('Column')}</th>
                <th>{t('Type')}</th>
                <th>{t('Null')}</th>
                <th>{t('Default')}</th>
              </tr>
            </thead>
            <tbody>
              {q.data.snapshot.columns.map((c) => (
                <tr key={c.name} data-column={c.name}>
                  <td>{c.name}</td>
                  <td className="font-mono text-xs">{c.type}</td>
                  <td>{c.nullable === null ? '' : c.nullable ? t('Yes') : t('No')}</td>
                  <td className="font-mono text-xs">{c.default ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </Table>
          {q.data.snapshot.indexes.length > 0 && (
            <Table zebra className="mt-3">
              <thead>
                <tr>
                  <th>{t('Keyname')}</th>
                  <th>{t('Unique')}</th>
                  <th>{t('Column')}</th>
                </tr>
              </thead>
              <tbody>
                {q.data.snapshot.indexes.map((i) => (
                  <tr key={i.name}>
                    <td>{i.name}</td>
                    <td>{i.unique ? t('Yes') : t('No')}</td>
                    <td>{i.columns.join(', ')}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          {q.data.definition !== '' && (
            <div
              className="mt-3 rounded-(--radius) border border-border bg-bg-soft p-3"
              data-testid="tracking-definition"
            >
              <EngineCode text={q.data.definition} editor={editor} />
            </div>
          )}
        </section>
      )}
    </section>
  )
}

/** The tables of a database that have a tracking version (pma: Database → Tracking). */
export function TrackedTablesPage({ db }: { db: ObjectRef }) {
  const q = useQuery({ queryKey: qk.storeTrackedTables(db), queryFn: () => storeApi.trackedTables(db) })
  if (q.isPending) return <Loading />
  if (q.isError) return <EngineErrorBox error={q.error} />
  if (!q.data.available) return <NoStore />
  const base: ObjectRef = { server: db.server, path: db.path.slice(0, 1) }
  const href = (names: readonly string[]): string => {
    const path = [...base.path]
    names.forEach((name, i) => path.push({ kind: i === names.length - 1 ? 'table' : 'schema', name }))
    return `${refHref({ server: db.server, path })}/tracking`
  }
  return (
    <div className="space-y-3" data-testid="engine-tracked-tables">
      <PageHeader>{t('Tracked tables')}</PageHeader>
      {q.data.tables.length === 0 ? (
        <MessageBox type="info">
          <span data-testid="tracked-none">
            {/* i18n-new: the tracking page of a database where no table has a tracking version */}
            {t('No table of this database is tracked. A version is created on the Tracking tab of a table.')}
          </span>
        </MessageBox>
      ) : (
        <Table zebra data-testid="tracked-list">
          <thead>
            <tr>
              <th>{t('Table')}</th>
              <th>{t('Last version')}</th>
              <th>{t('Created')}</th>
              <th>{t('Updated')}</th>
              <th>{t('Status')}</th>
            </tr>
          </thead>
          <tbody>
            {q.data.tables.map((x) => (
              <tr key={x.names.join('\u0000')} data-table={x.names.join('.')}>
                <th scope="row" className="text-left font-normal">
                  <Link to={href(x.names) as never}>{x.names.join('.')}</Link>
                </th>
                <td className="tabular-nums">{x.version}</td>
                <td>{when(x.createdAt)}</td>
                <td>{when(x.updatedAt)}</td>
                <td>{x.active ? t('active') : t('not active')}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </div>
  )
}
