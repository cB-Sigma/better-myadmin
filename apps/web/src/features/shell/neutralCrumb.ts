import type { ContainerDescription, ObjectRef } from '@bettermyadmin/engine-api'
import { skipToken, useQuery } from '@tanstack/react-query'
import { useLocation } from '@tanstack/react-router'
import { objectFromRest, refHref, scopeRef } from '../../lib/engine/ref.ts'
import { qk } from '../../lib/queryKeys.ts'
import { useNeutralServer } from './scope.ts'

/** The last crumb of a page of the engine-neutral pages: what the object is, not only its name. */
export interface NeutralCrumb {
  /** The engine's kind word ('view', 'matview', 'sequence', …). */
  kind: string
  name: string
  comment: string
  /** Set for an object that is no record container: it has a crumb of its own, with this address. */
  href: string | null
}

/**
 * What the breadcrumb says of the object a neutral page shows
 * (docs/architecture/18-multi-engine.md#the-postgresql-pages-second-slice): the kind of the record
 * container at `t/<name>` as its description says it (the pages load it; this only reads the
 * cache), or the object an `o/<kind>/<name>` address names. null on a server of the ported pages
 * — nothing is asked and nothing changes there — and until the description is known.
 */
export function useNeutralCrumb(
  server: number,
  db: string,
  schema: string,
  table: string,
): NeutralCrumb | null {
  const neutral = useNeutralServer(server)
  const pathname = useLocation({ select: (l) => l.pathname })
  const tableRef: ObjectRef = scopeRef(server, db, schema, table)
  // never fetched from here: the page's own request fills it, this reads along
  const description = useQuery<ContainerDescription>({
    queryKey: qk.engineDescription(tableRef),
    queryFn: skipToken,
  })
  if (!neutral || db === '') return null
  if (table !== '') {
    const d = description.data
    if (d === undefined) return null
    return { kind: d.kind, name: table, comment: d.comment ?? '', href: null }
  }
  const ns = scopeRef(server, db, schema)
  let base: string
  try {
    base = `${refHref(ns)}/`
  } catch {
    return null
  }
  if (!pathname.startsWith(base)) return null
  const object = objectFromRest(ns, pathname.slice(base.length))
  const leaf = object?.ref.path.at(-1)
  if (object === null || leaf === undefined) return null
  return { kind: leaf.kind, name: leaf.name, comment: '', href: pathname }
}
