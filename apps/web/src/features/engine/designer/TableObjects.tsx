import { type ObjectRef, refLeaf } from '@bettermyadmin/engine-api'
import type { ObjectKindSpec } from '@bettermyadmin/engine-api/server'
import { Button, Loading, PmaIcon, Table } from '@bettermyadmin/ui'
import { useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useMemo, useState } from 'react'
import { adminApi, adminKey } from '../../../lib/engine/admin.ts'
import { capsOf } from '../../../lib/engine/caps.ts'
import { refHref } from '../../../lib/engine/ref.ts'
import { t } from '../../../lib/i18n'
import { useServerScope } from '../../shell/scope.ts'
import { EngineErrorBox } from '../common.tsx'
import { DropDialog, ObjectEditor, useObjectKinds } from '../objects/ObjectActions.tsx'
import { CellText, Section } from '../objects/forms.tsx'
import { listColumns, parentOf } from '../objects/model.ts'

type Pending =
  | { type: 'create'; kind: ObjectKindSpec }
  | { type: 'edit' | 'drop'; kind: ObjectKindSpec; object: ObjectRef }
  | { type: 'self-edit' | 'self-drop' }

/**
 * The designer of a record container, on its Structure page: change or drop the container itself,
 * and make, change and drop what the engine keeps below it (indexes, constraints, triggers,
 * policies, rules). Which kinds those are, and their forms, are the engine's descriptions; an engine
 * that describes none shows nothing here.
 */
export default function TableObjects({ container }: { container: ObjectRef }) {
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
  if (kinds.isPending || kinds.isError || leaf === null) return null
  if (self === undefined && below.length === 0) return null
  const mayAlter = caps.has('structure.alter')
  const mayCreate = caps.has('structure.create')
  return (
    <div className="space-y-4" data-testid="engine-designer">
      {self !== undefined && mayAlter && (
        <div className="flex flex-wrap items-center gap-2">
          {self.actions.includes('alter') && (
            <Button
              size="sm"
              variant="primary"
              onClick={() => setPending({ type: 'self-edit' })}
              data-testid="designer-edit"
            >
              <PmaIcon name="b_edit" />{' '}
              {/* i18n-new: opens the form that changes a table, view or other object; %s is its kind */}
              {t('Change: %s').replace('%s', self.label)}
            </Button>
          )}
          {self.actions.includes('drop') && (
            <Button
              size="sm"
              variant="destructive"
              onClick={() => setPending({ type: 'self-drop' })}
              data-testid="designer-drop"
            >
              <PmaIcon name="b_drop" /> {t('Drop')}
            </Button>
          )}
        </div>
      )}
      {below.map((k) => (
        <ChildList
          key={k.kind}
          container={container}
          kind={k}
          mayAlter={mayAlter}
          mayCreate={mayCreate}
          onAct={setPending}
        />
      ))}
      {pending?.type === 'self-edit' && self !== undefined && (
        <ObjectEditor
          kind={self}
          parent={parentOf(container)}
          object={container}
          onClose={() => setPending(null)}
          onDone={(ref) => {
            // a new name or schema is a new address
            if (JSON.stringify(ref.path) !== JSON.stringify(container.path)) {
              const moved: ObjectRef = {
                server,
                path: [...ref.path.slice(0, -1), { kind: 'table', name: refLeaf(ref)?.name ?? '' }],
              }
              void navigate({ to: `${refHref(moved)}/structure` as never })
            }
          }}
        />
      )}
      {pending?.type === 'self-drop' && self !== undefined && (
        <DropDialog
          kind={self}
          object={container}
          onClose={() => setPending(null)}
          onDone={() => void navigate({ to: `${refHref(parentOf(container))}/` as never })}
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

function ChildList({
  container,
  kind,
  mayAlter,
  mayCreate,
  onAct,
}: {
  container: ObjectRef
  kind: ObjectKindSpec
  mayAlter: boolean
  mayCreate: boolean
  onAct: (p: Pending) => void
}) {
  const list = useQuery({
    queryKey: adminKey(container.server, 'objects', container, kind.kind),
    queryFn: () => adminApi.objectList(container, kind.kind),
  })
  const objects = list.data ?? []
  const columns = useMemo(() => listColumns(kind, objects), [kind, objects])
  return (
    <Section
      title={kind.label}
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
        <p className="text-[13px] text-fg-muted">{t('Nothing to show.')}</p>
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
