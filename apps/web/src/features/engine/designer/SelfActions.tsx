import { type ObjectRef, refLeaf } from '@bettermyadmin/engine-api'
import { Button, PmaIcon } from '@bettermyadmin/ui'
import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { adminApi, adminKey } from '../../../lib/engine/admin.ts'
import { capsOf } from '../../../lib/engine/caps.ts'
import { refHref } from '../../../lib/engine/ref.ts'
import { t } from '../../../lib/i18n'
import { useServerScope } from '../../shell/scope.ts'
import { DropDialog, ObjectEditor, useObjectKinds } from '../objects/ObjectActions.tsx'
import { formRef, hasRecords, parentOf } from '../objects/model.ts'
import { matchRoutine } from './workarounds.ts'

/**
 * Change and Drop for the object a page shows, where the engine has a form for its kind and the
 * connection may alter. `onMoved` is told the reference after a change of name or schema; without
 * it the page goes to the list the object is in.
 */
export default function SelfActions({
  object,
  onMoved,
  editHref,
}: {
  object: ObjectRef
  onMoved?: (ref: ObjectRef) => void
  /** Where the object's form is a page of its own: Change goes there when the form has records. */
  editHref?: string
}) {
  const scope = useServerScope(object.server)
  const caps = capsOf(scope.data)
  const kinds = useObjectKinds(object)
  const asked = formRef(kinds.data ?? [], object)
  // a routine is asked for by the name the object kinds list it under (see workarounds.ts)
  const routines = useQuery({
    queryKey: adminKey(object.server, 'objects', parentOf(asked), 'function'),
    queryFn: () => adminApi.objectList(parentOf(asked), 'function'),
    enabled: refLeaf(asked)?.kind === 'function',
  })
  const target =
    refLeaf(asked)?.kind === 'function'
      ? (matchRoutine(routines.data ?? [], refLeaf(asked)?.name ?? '')?.ref ?? asked)
      : asked
  const navigate = useNavigate()
  const [pending, setPending] = useState<'edit' | 'drop' | null>(null)
  const leaf = refLeaf(target)
  const self = kinds.data?.find((k) => k.kind === leaf?.kind)
  if (self === undefined || !caps.has('structure.alter')) return null
  if (leaf?.kind === 'function' && routines.isPending) return null
  // the list the object is in: its schema's (or database's) page
  const home = () => {
    const ns: ObjectRef = {
      server: target.server,
      path: target.path.filter((p) => p.kind === 'database' || p.kind === 'schema'),
    }
    void navigate({ to: `${refHref(ns)}/` as never })
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-2" data-testid="designer-self">
      {self.actions.includes('alter') &&
        (editHref !== undefined && hasRecords(self) ? (
          <Button asChild size="sm" variant="primary">
            <Link to={editHref as never} data-testid="designer-edit">
              <PmaIcon name="b_edit" />{' '}
              {/* i18n-new: opens the form that changes a table, view or other object; %s is its kind */}
              {t('Change: %s').replace('%s', self.label)}
            </Link>
          </Button>
        ) : (
          <Button size="sm" variant="primary" onClick={() => setPending('edit')} data-testid="designer-edit">
            <PmaIcon name="b_edit" />{' '}
            {/* i18n-new: opens the form that changes a table, view or other object; %s is its kind */}
            {t('Change: %s').replace('%s', self.label)}
          </Button>
        ))}
      {self.actions.includes('drop') && (
        <Button
          size="sm"
          variant="destructive"
          onClick={() => setPending('drop')}
          data-testid="designer-drop"
        >
          <PmaIcon name="b_drop" /> {t('Drop')}
        </Button>
      )}
      {pending === 'edit' && (
        <ObjectEditor
          kind={self}
          parent={parentOf(target)}
          object={target}
          onClose={() => setPending(null)}
          onDone={(ref) => {
            // a new name or schema is a new address
            if (JSON.stringify(ref.path) !== JSON.stringify(target.path)) {
              if (onMoved !== undefined) onMoved(ref)
              else home()
            }
          }}
        />
      )}
      {pending === 'drop' && (
        <DropDialog kind={self} object={target} onClose={() => setPending(null)} onDone={home} />
      )}
    </span>
  )
}
