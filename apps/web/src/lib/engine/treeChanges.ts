import { type ObjectRef, refKey } from '@bettermyadmin/engine-api'

/**
 * What a page changed below, for the navigation tree: a form or a drop dialog notes the parent
 * whose children are no longer what the tree shows, and the tree reads those levels again when it
 * is told to reload. A reload nothing was noted for is of unknown extent: every level the tree has
 * open is read again. Either way the tree stays as it is opened.
 */
const noted = new Map<number, Map<string, ObjectRef>>()

/** The children of `parent` changed (one was made, renamed or dropped). */
export function noteTreeChange(parent: ObjectRef): void {
  let of = noted.get(parent.server)
  if (of === undefined) {
    of = new Map()
    noted.set(parent.server, of)
  }
  of.set(refKey(parent), parent)
}

/** The parents noted for a server since the last call; null when nothing was: anything may have changed. */
export function takeTreeChanges(server: number): ObjectRef[] | null {
  const of = noted.get(server)
  noted.delete(server)
  return of === undefined || of.size === 0 ? null : [...of.values()]
}
