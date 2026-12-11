import type { Cell, ColumnMeta, ObjectRef } from '@bettermyadmin/engine-api'
import {
  Button,
  Loading,
  Modal,
  NativeSelect,
  PageHeader,
  PmaIcon,
  Table,
  showMessage,
} from '@bettermyadmin/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { adminApi, adminKey, statementsText } from '../../../lib/engine/admin.ts'
import { engineApi } from '../../../lib/engine/api.ts'
import { capsOf, engineInfoOf } from '../../../lib/engine/caps.ts'
import { type ReplicationActionKind, type ReplicationActionSpec, gapsApi } from '../../../lib/engine/gaps.ts'
import { t } from '../../../lib/i18n'
import { useServerScope } from '../../shell/scope.ts'
import { EngineErrorBox } from '../common.tsx'
import {
  CellTable,
  ChangeDialog,
  PropertyForm,
  PropertyValue,
  Section,
  type Values,
  cleanValues,
  defaultValues,
  useChangeDialog,
} from '../objects/forms.tsx'
import { readableName } from '../readable.ts'
import { SECTION_KIND, actionTitle, formIncomplete, nameIn, rowActions } from './replication-actions.ts'

interface OpenForm {
  kind: ReplicationActionKind
  action: ReplicationActionSpec
  /** The object the action is about; absent for one that creates. */
  name?: string
  values: Values
}

/**
 * Replication as the server reports it: its state, then the engine's own tables. Where the engine
 * has actions for what a table lists (publications, subscriptions, slots), each is a form, a
 * preview of its statements, and the run.
 */
export default function ReplicationPage({ server }: { server: number }) {
  const root = useMemo(() => ({ server, path: [] }), [server])
  const scopeData = useServerScope(server).data
  const hasDatabases = engineInfoOf(scopeData).namespaceLevels.includes('database')
  // publications and subscriptions belong to one database: the page shows those of the database
  // chosen here, and of the one the server connects to when none is
  const [database, setDatabase] = useState('')
  const scope: ObjectRef = useMemo(
    () => (database === '' ? root : { server, path: [{ kind: 'database', name: database }] }),
    [database, root, server],
  )
  const qc = useQueryClient()
  const q = useQuery({
    queryKey: adminKey(server, 'replication', database),
    queryFn: () => adminApi.replication(scope),
  })
  const databases = useQuery({
    queryKey: adminKey(server, 'replication-databases'),
    queryFn: async () =>
      (await engineApi.treeChildren(root, { kinds: ['database'], limit: 500 })).nodes
        .filter((n) => n.kind === 'database')
        .map((n) => n.ref.path.at(-1)?.name ?? ''),
    enabled: hasDatabases,
    staleTime: 60_000,
  })
  const canAct = capsOf(scopeData).has('replication')
  const kinds = useQuery({
    queryKey: adminKey(server, 'replication-actions'),
    queryFn: () => gapsApi.replicationActionKinds(root),
    enabled: canAct,
    staleTime: 300_000,
    // an engine whose replication port has no actions answers that it has none: the page stays a report
    retry: false,
  })
  const dialog = useChangeDialog()
  const [form, setForm] = useState<OpenForm | null>(null)

  const confirm = (
    kind: ReplicationActionKind,
    action: ReplicationActionSpec,
    name: string | undefined,
    values: Values,
  ) => {
    const body = {
      kind: kind.kind,
      action: action.id,
      ...(name !== undefined ? { name } : {}),
      values: cleanValues(action.properties, values),
    }
    const title = actionTitle(action.label, name)
    return dialog.ask({
      title,
      ...(action.destructive === true ? { destructive: true } : {}),
      preview: async () => statementsText(await gapsApi.replicationAction(scope, false, body)),
      apply: async () => {
        await gapsApi.replicationAction(scope, true, body)
        // i18n-new: an action of the replication page ran; %s is what it was ("Drop publication: orders")
        showMessage(t('Done: %s').replace('%s', title), null, 'success')
        setForm(null)
        await qc.invalidateQueries({ queryKey: adminKey(server, 'replication') })
      },
    })
  }
  const start = (kind: ReplicationActionKind, action: ReplicationActionSpec, name?: string) => {
    dialog.clearError()
    if (action.properties.length === 0) void confirm(kind, action, name, {})
    else
      setForm({
        kind,
        action,
        ...(name !== undefined ? { name } : {}),
        values: defaultValues(action.properties),
      })
  }
  const kindOf = (section: string): ReplicationActionKind | undefined =>
    kinds.data?.find((k) => k.kind === SECTION_KIND[section])

  return (
    <div className="space-y-4" data-testid="engine-replication">
      <PageHeader>
        <PmaIcon name="s_replication" /> {t('Replication')}
      </PageHeader>
      {hasDatabases && (databases.data?.length ?? 0) > 0 && (
        // biome-ignore lint/a11y/noLabelWithoutControl: the control is inside the label
        <label className="flex flex-wrap items-center gap-2 text-[13px]">
          {/* i18n-new: replication page: publications and subscriptions belong to one database; this picks it */}
          {t('Publications and subscriptions of database:')}
          <NativeSelect
            value={database}
            onChange={(e) => setDatabase(e.target.value)}
            data-testid="replication-database"
          >
            {/* i18n-new: replication page: the database the server connection uses by default */}
            <option value="">{t('(the connection default)')}</option>
            {(databases.data ?? []).map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </NativeSelect>
        </label>
      )}
      {dialog.previewError !== null && form === null && <EngineErrorBox error={dialog.previewError} />}
      {q.isPending ? (
        <Loading />
      ) : q.isError ? (
        <EngineErrorBox error={q.error} />
      ) : (
        <>
          <Table zebra data-testid="replication-state">
            <tbody>
              {Object.entries(q.data.state).map(([name, value]) => (
                <tr key={name} data-key={name}>
                  <th scope="row" className="text-[13px] font-normal">
                    {readableName(name)}
                  </th>
                  <td className="font-mono text-[13px]">
                    <PropertyValue name={name} cell={value} />
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
          {q.data.sections.map((s) => {
            const kind = kindOf(s.id)
            const create = kind?.actions.find((a) => a.id === 'create')
            const perRow = kind === undefined ? [] : rowActions(kind.actions)
            const columns = s.table.columns as readonly ColumnMeta[]
            return (
              <Section
                key={s.id}
                title={s.label}
                testId={`replication-${s.id}`}
                {...(kind !== undefined && create !== undefined
                  ? {
                      actions: (
                        <Button
                          onClick={() => start(kind, create)}
                          data-testid={`replication-create-${kind.kind}`}
                        >
                          <PmaIcon name="b_newtbl" /> {create.label}
                        </Button>
                      ),
                    }
                  : {})}
              >
                <CellTable
                  columns={s.table.columns}
                  rows={s.table.rows}
                  // i18n-new: a replication table (standbys, slots, publications) has no rows
                  empty={t('None.')}
                  {...(kind !== undefined && perRow.length > 0
                    ? {
                        rowAction: (row: readonly Cell[]) => {
                          const name = nameIn(columns, row)
                          if (name === null) return null
                          return (
                            <span className="flex flex-wrap gap-2" data-row-name={name}>
                              {perRow.map((a) => (
                                <button
                                  key={a.id}
                                  type="button"
                                  className={`text-[13px] hover:underline ${a.destructive === true ? 'text-error' : 'text-accent'}`}
                                  onClick={() => start(kind, a, name)}
                                  data-testid={`replication-${kind.kind}-${a.id}`}
                                >
                                  {a.label}
                                </button>
                              ))}
                            </span>
                          )
                        },
                      }
                    : {})}
                />
              </Section>
            )
          })}
        </>
      )}
      <Modal
        open={form !== null}
        onClose={() => setForm(null)}
        title={form === null ? '' : actionTitle(form.action.label, form.name)}
        closeLabel={t('Close')}
        size="lg"
        footer={
          <>
            <Button onClick={() => setForm(null)}>{t('Cancel')}</Button>
            <Button
              variant="primary"
              disabled={form === null || formIncomplete(form.action.properties, form.values)}
              onClick={() => form !== null && void confirm(form.kind, form.action, form.name, form.values)}
              data-testid="replication-preview"
            >
              {t('Preview SQL')}
            </Button>
          </>
        }
      >
        {form !== null && (
          <div className="space-y-2" data-testid="replication-form">
            <PropertyForm
              specs={form.action.properties}
              values={form.values}
              onChange={(values) => setForm({ ...form, values })}
            />
            {dialog.previewError !== null && <EngineErrorBox error={dialog.previewError} />}
          </div>
        )}
      </Modal>
      <ChangeDialog server={server} change={dialog.change} onClose={dialog.close} />
    </div>
  )
}
