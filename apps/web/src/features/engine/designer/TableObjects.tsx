import { type ObjectRef, refLeaf } from '@bettermyadmin/engine-api'
import type { ObjectKindSpec, ObjectSummary } from '@bettermyadmin/engine-api/server'
import { Button, Loading, PmaIcon, Table } from '@bettermyadmin/ui'
import { type UseQueryResult, useQueries } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useMemo, useState } from 'react'
import { adminApi, adminKey } from '../../../lib/engine/admin.ts'
import { capsOf } from '../../../lib/engine/caps.ts'
import { refHref } from '../../../lib/engine/ref.ts'
import { t } from '../../../lib/i18n'
import { useServerScope } from '../../shell/scope.ts'
import { EngineErrorBox } from '../common.tsx'
import { DropDialog, ObjectEditor, useObjectKinds } from '../objects/ObjectActions.tsx'
import { CellText, Section, isOn } from '../objects/forms.tsx'
import { listColumns, pluralOf } from '../objects/model.ts'
import SelfActions from './SelfActions.tsx'

type Pending =
  | { type: 'create'; kind: ObjectKindSpec }
  | { type: 'edit' | 'drop'; kind: ObjectKindSpec; object: ObjectRef }

/**
 * The designer of a record container, on its Structure page: change or drop the container itself,
 * and make, change and drop what the engine keeps below it (indexes, constraints, triggers,
 * policies, rules). Which kinds those are, and their forms, are the engine's descriptions; an engine
 * that describes none shows nothing here. A kind the container has nothing of takes no section: what
 * can be added is one row of buttons.
 */
export default function TableObjects({
  container,
  designHref,
}: {
  container: ObjectRef
  /** Where the container's own form is a page: Change is a link there (see TableDesigner). */
  designHref?: string
}) {
  const server = container.server
  const scope = useServerScope(server)
  const caps = capsOf(scope.data)
  const kinds = useObjectKinds(container)
  const navigate = useNavigate()
  const [pending, setPending] = useState<Pending | null>(null)
  const leaf = refLeaf(container)
  const self = kinds.data?.find((k) => k.kind === leaf?.kind)
  const below = useMemo(
    () => (kinds.data ?? []).filter((k) => leaf !== null && k.parentKinds.includes(leaf.kind)),
    [kinds.data, leaf],
  )
  const lists = useQueries({
    queries: below.map((k) => ({
      queryKey: adminKey(server, 'objects', container, k.kind),
      queryFn: () => adminApi.objectList(container, k.kind),
    })),
  })
  if (kinds.isPending || kinds.isError || leaf === null) return null
  if (self === undefined && below.length === 0) return null
  const mayAlter = caps.has('structure.alter')
  const mayCreate = caps.has('structure.create')
  return (
    <div className="max-w-5xl space-y-4" data-testid="engine-designer">
      <SelfActions
        object={container}
        {...(designHref !== undefined ? { editHref: designHref } : {})}
        onMoved={(ref) => {
          const moved: ObjectRef = {
            server,
            path: [...ref.path.slice(0, -1), { kind: 'table', name: refLeaf(ref)?.name ?? '' }],
          }
          void navigate({ to: `${refHref(moved)}/structure` as never })
        }}
      />
      {below.map((k, i) => {
        const list = lists[i]
        // a kind with nothing yet is offered in the row below, not as an empty section
        if (list === undefined || (list.isSuccess && list.data.length === 0)) return null
        return (
          <ChildList
            key={k.kind}
            kind={k}
            list={list}
            mayAlter={mayAlter}
            mayCreate={mayCreate}
            onAct={setPending}
          />
        )
      })}
      {mayCreate && (
        <AddRow
          kinds={below.filter((k, i) => lists[i]?.isSuccess === true && lists[i]?.data?.length === 0)}
          onAdd={(kind) => setPending({ type: 'create', kind })}
        />
      )}
      {pending?.type === 'create' && (
        <ObjectEditor kind={pending.kind} parent={container} onClose={() => setPending(null)} />
      )}
      {pending?.type === 'edit' && (
        <ObjectEditor
          kind={pending.kind}
          parent={container}
          object={pending.object}
          onClose={() => setPending(null)}
        />
      )}
      {pending?.type === 'drop' && (
        <DropDialog kind={pending.kind} object={pending.object} onClose={() => setPending(null)} />
      )}
    </div>
  )
}

/** The kinds the container has nothing of yet, each a button that opens its form. */
function AddRow({ kinds, onAdd }: { kinds: ObjectKindSpec[]; onAdd: (kind: ObjectKindSpec) => void }) {
  const creatable = kinds.filter((k) => k.actions.includes('create'))
  if (creatable.length === 0) return null
  return (
    <div className="flex flex-wrap items-center gap-2 text-[13px]" data-testid="designer-add">
      {/* i18n-new: before the buttons that add an index, trigger, rule or policy to a table that has none */}
      <span className="text-fg-muted">{t('Add:')}</span>
      {creatable.map((k) => (
        <Button key={k.kind} size="sm" onClick={() => onAdd(k)} data-create={k.kind}>
          <PmaIcon name="b_insrow" /> {k.label}
        </Button>
      ))}
    </div>
  )
}

function ChildList({
  kind,
  list,
  mayAlter,
  mayCreate,
  onAct,
}: {
  kind: ObjectKindSpec
  list: UseQueryResult<ObjectSummary[]>
  mayAlter: boolean
  mayCreate: boolean
  onAct: (p: Pending) => void
}) {
  const objects = list.data ?? []
  const columns = useMemo(() => listColumns(kind, objects), [kind, objects])
  // a choice is listed by its label, as the form names it
  const choices = useMemo(
    () =>
      new Map(
        kind.properties
          .filter((p) => p.type === 'select')
          .map((p) => [p.name, new Map((p.options ?? []).map((o) => [o.value, o.label]))]),
      ),
    [kind],
  )
  const switches = useMemo(
    () => new Set(kind.properties.filter((p) => p.type === 'boolean').map((p) => p.name)),
    [kind],
  )
  return (
    <Section
      title={pluralOf(kind)}
      testId={`designer-${kind.kind}`}
      actions={
        mayCreate &&
        kind.actions.includes('create') && (
          <Button size="sm" onClick={() => onAct({ type: 'create', kind })} data-create={kind.kind}>
            <PmaIcon name="b_insrow" />{' '}
            {
              /* i18n-new: button that opens the form of a new object; %s is its kind */ t(
                'Create: %s',
              ).replace('%s', kind.label)
            }
          </Button>
        )
      }
    >
      {list.isPending ? (
        <Loading />
      ) : list.isError ? (
        <EngineErrorBox error={list.error} />
      ) : objects.length === 0 ? (
        <p className="text-[13px] text-fg-muted">
          {/* i18n-new: an empty list of objects */ t('Nothing to show.')}
        </p>
      ) : (
        <div className="max-w-full overflow-x-auto">
          <Table zebra>
            <thead>
              <tr>
                <th>{t('Name')}</th>
                {columns.map((c) => (
                  <th key={c.key} className="whitespace-nowrap">
                    {c.label}
                  </th>
                ))}
                <th />
              </tr>
            </thead>
            <tbody>
              {objects.map((o) => (
                <tr key={o.label} data-object={o.label}>
                  <th scope="row" className="align-top font-normal whitespace-nowrap">
                    {o.label}
                  </th>
                  {columns.map((c) => (
                    <td key={c.key} data-column={c.key} className="max-w-[30rem] align-top break-words">
                      {o.summary[c.key] === null || o.summary[c.key] === undefined ? (
                        ''
                      ) : switches.has(c.key) ? (
                        isOn(o.summary[c.key]) ? (
                          t('Yes')
                        ) : (
                          t('No')
                        )
                      ) : typeof o.summary[c.key] === 'string' &&
                        choices.get(c.key)?.has(o.summary[c.key] as string) === true ? (
                        choices.get(c.key)?.get(o.summary[c.key] as string)
                      ) : (
                        <CellText cell={o.summary[c.key]} />
                      )}
                    </td>
                  ))}
                  <td className="align-top whitespace-nowrap">
                    {mayAlter && kind.actions.includes('alter') && (
                      <Button
                        size="sm"
                        variant="link"
                        data-action="edit"
                        onClick={() => onAct({ type: 'edit', kind, object: o.ref })}
                      >
                        {t('Edit')}
                      </Button>
                    )}{' '}
                    {mayAlter && kind.actions.includes('drop') && (
                      <Button
                        size="sm"
                        variant="link"
                        className="text-error"
                        data-action="drop"
                        onClick={() => onAct({ type: 'drop', kind, object: o.ref })}
                      >
                        {t('Drop')}
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}
    </Section>
  )
}
