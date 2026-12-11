import { type ObjectRef, refLeaf } from '@bettermyadmin/engine-api'
import { Button, Loading, showMessage } from '@bettermyadmin/ui'
import { useNavigate } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { adminApi, statementsText } from '../../../lib/engine/admin.ts'
import { refHref } from '../../../lib/engine/ref.ts'
import { t } from '../../../lib/i18n'
import { EngineErrorBox } from '../common.tsx'
import { ObjectEditorPage, useObjectKinds, useRefreshServer } from '../objects/ObjectActions.tsx'
import { ChangeDialog, useChangeDialog } from '../objects/forms.tsx'
import { buildChange, formKindOf, parentOf, startValues } from '../objects/model.ts'
import type { FormFocus } from './context.tsx'
import type { DesignRequest } from './design-address.ts'
import { parsePlan, recordsCell, rowsOf } from './plan.ts'

/** The list of records a container's form has (the columns of a table), by its property name. */
const recordList = (kind: { properties: readonly { name: string; item?: unknown }[] }): string | null =>
  kind.properties.find((p) => p.item !== undefined)?.name ?? null

/**
 * The designer of a record container as a page: its form with the columns as a grid, deep-linkable
 * from the Structure page, and asking before something typed is left behind.
 */
export default function TableDesigner({
  container,
  request,
}: { container: ObjectRef; request: DesignRequest }) {
  const kinds = useObjectKinds(container)
  const navigate = useNavigate()
  const leaf = refLeaf(container)
  // where the table is once its change ran: a rename moves it
  const landed = useRef(container)
  if (kinds.isPending) return <Loading />
  if (kinds.isError) return <EngineErrorBox error={kinds.error} />
  const kind = leaf === null ? undefined : formKindOf(kinds.data, leaf.kind)
  const back = (ref: ObjectRef = container) => {
    const moved: ObjectRef = {
      server: ref.server,
      path: [...ref.path.slice(0, -1), { kind: leaf?.kind ?? 'table', name: refLeaf(ref)?.name ?? '' }],
    }
    void navigate({ to: `${refHref(moved)}/structure` as never })
  }
  if (kind === undefined || !kind.actions.includes('alter'))
    return (
      <EngineErrorBox
        error={
          new Error(
            /* i18n-new: the server's engine does not offer what the page needs */ t(
              'This page is not available for this kind of database server.',
            ),
          )
        }
      />
    )
  const list = recordList(kind)
  const focus: FormFocus | null =
    list === null
      ? null
      : request.add
        ? { list }
        : request.column !== null
          ? { list, name: request.column }
          : null
  return (
    <ObjectEditorPage
      kind={kind}
      parent={parentOf(container)}
      object={container}
      focus={focus}
      {...(request.add && list !== null ? { addTo: list } : {})}
      onDone={(ref) => {
        landed.current = ref
      }}
      onClose={() => back(landed.current)}
    />
  )
}

/**
 * Dropping one record of a container's list (a column) from where it is listed: the change is the
 * container's form with that record taken out, shown as its plan and confirmed like any other.
 */
export function RecordDrop({
  container,
  name,
  onClose,
}: {
  container: ObjectRef
  name: string
  onClose: () => void
}) {
  const kinds = useObjectKinds(container)
  const refresh = useRefreshServer(container.server)
  const dialog = useChangeDialog()
  const leaf = refLeaf(container)
  const kind = leaf === null ? undefined : formKindOf(kinds.data ?? [], leaf.kind)
  const list = kind === undefined ? null : recordList(kind)
  const [error, setError] = useState<unknown>(null)
  const asked = useRef(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: asked once, when the form of the kind is known
  useEffect(() => {
    if (asked.current || kind === undefined || list === null) return
    asked.current = true
    void (async () => {
      try {
        const properties = await adminApi.objectProperties(container)
        const values = startValues(kind, properties)
        values[list] = recordsCell(rowsOf(values[list]).filter((r) => r.was !== name))
        const change = buildChange(kind, parentOf(container), { ref: container, properties }, values)
        await dialog.ask({
          // i18n-new: title of the confirmation of dropping a column; %s is its name
          title: t('Drop column %s').replace('%s', name),
          preview: async () => {
            const got = await adminApi.objectChange(container, false, change)
            return { sql: statementsText(got), plan: parsePlan(got.statements) }
          },
          apply: async () => {
            await adminApi.objectChange(container, true, change)
            // i18n-new: a column was dropped; %s is its name
            showMessage(t('Column %s was dropped.').replace('%s', name), null, 'success')
            refresh()
          },
        })
      } catch (e) {
        setError(e)
      }
    })()
  }, [kind, list])
  const failed = error ?? dialog.previewError
  return (
    <>
      <ChangeDialog server={container.server} change={dialog.change} onClose={onClose} />
      {failed !== null && failed !== undefined && (
        <div className="space-y-1" data-testid="record-drop-error">
          <EngineErrorBox error={failed} />
          <Button size="sm" onClick={onClose}>
            {t('Close')}
          </Button>
        </div>
      )}
    </>
  )
}
