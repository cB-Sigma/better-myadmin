import { DropDialog, ObjectEditor, useObjectKinds } from '../../engine/objects/ObjectActions.tsx'
import { type TreeAction, parentOf } from './actions.ts'

/**
 * The form or the drop dialog an entry of a tree node's menu opens: the same ones the object
 * lists use. Loaded when a menu entry is first chosen.
 */
export default function TreeActionDialog({
  action,
  onClose,
  onDone,
}: { action: TreeAction; onClose: () => void; onDone: () => void }) {
  const parent = parentOf(action)
  const kinds = useObjectKinds(parent)
  const spec = kinds.data?.find((k) => k.kind === action.kind)
  if (spec === undefined) return null
  if (action.action === 'drop')
    return <DropDialog kind={spec} object={action.target} onClose={onClose} onDone={onDone} />
  return (
    <ObjectEditor
      kind={spec}
      parent={parent}
      object={action.action === 'alter' ? action.target : null}
      onClose={onClose}
      onDone={onDone}
    />
  )
}
