import type { ObjectRef } from '@bettermyadmin/engine-api'

/**
 * What the tree offers on a node: only what the server put in `TreeNode.actions` (the forms the
 * engine has for the node's kind). Nothing here knows a kind.
 */
export interface TreeAction {
  /** `create` below a heading; `alter` and `drop` of an object. */
  action: 'create' | 'alter' | 'drop'
  /** The kind of object the form is for. */
  kind: string
  /** The object; for `create`, the object the new one goes below. */
  target: ObjectRef
}

/** The menu of a heading: `create` where the kind under it can be made. */
export function headingActions(parent: ObjectRef, kind: string, actions: readonly string[]): TreeAction[] {
  return actions.includes('create') ? [{ action: 'create', kind, target: parent }] : []
}

/** The menu of an object: its form (which also renames) and its drop, as its kind has them. */
export function nodeActions(ref: ObjectRef, kind: string, actions: readonly string[] = []): TreeAction[] {
  const out: TreeAction[] = []
  if (actions.includes('alter') || actions.includes('rename'))
    out.push({ action: 'alter', kind, target: ref })
  if (actions.includes('drop')) out.push({ action: 'drop', kind, target: ref })
  return out
}

/** The object a change is made below: the levels of the tree to load again when it is done. */
export const parentOf = (a: TreeAction): ObjectRef =>
  a.action === 'create' ? a.target : { server: a.target.server, path: a.target.path.slice(0, -1) }
