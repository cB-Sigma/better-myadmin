import {
  type ChildrenRequest,
  type ContainerDescription,
  type ObjectRef,
  type TreeNode,
  refKey,
} from '@bettermyadmin/engine-api'
import { call } from '../api.ts'
import { refPath } from './ref.ts'

/**
 * The engine-neutral endpoints the generic tree and pages read
 * (docs/architecture/18-multi-engine.md#catalog). The payloads are the engine ports' own shapes
 * (`TreeNode`, `ContainerDescription`), which are plain JSON by design.
 *
 * AWAITING THE SERVER CONTRACTS: these paths and wrappers are the web app's proposal; when
 * packages/contracts gains the neutral routes, this file takes its types and paths from there.
 */

/** GET /api/servers/:s/tree — the children of a tree node (the root's when `parent` has no path). */
export interface TreeChildrenResponse {
  nodes: TreeNode[]
  /** How many children there are in all, when the engine can say. */
  total: number | null
}

export type TreeChildrenQuery = Partial<Pick<ChildrenRequest, 'kinds' | 'search'>> & { pos?: number }

export function treeChildrenPath(parent: ObjectRef, q: TreeChildrenQuery = {}): string {
  const p = new URLSearchParams()
  if (parent.path.length > 0) p.set('parent', refKey(parent))
  if (q.kinds !== undefined && q.kinds.length > 0) p.set('kinds', q.kinds.join(','))
  if (q.search !== undefined && q.search !== '') p.set('search', q.search)
  if (q.pos !== undefined && q.pos > 0) p.set('pos', String(q.pos))
  const qs = p.toString()
  return `/servers/${parent.server}/tree${qs === '' ? '' : `?${qs}`}`
}

export const engineApi = {
  treeChildren: (parent: ObjectRef, q: TreeChildrenQuery = {}) =>
    call<TreeChildrenResponse>('GET', treeChildrenPath(parent, q)),
  /** GET …/tables/:t/description — columns, keys, indexes and relations of a record container. */
  describe: (ref: ObjectRef) => call<ContainerDescription>('GET', `${refPath(ref)}/description`),
}

/** Query keys of the neutral endpoints: under the server's key, so a logout or reload clears them. */
export const engineKeys = {
  tree: (server: number) => ['srv', server, 'nav', 'engine'] as const,
  treeChildren: (parent: ObjectRef, q: TreeChildrenQuery = {}) =>
    ['srv', parent.server, 'nav', 'engine', refKey(parent), q] as const,
  description: (ref: ObjectRef) => ['srv', ref.server, 'engine', 'description', refKey(ref)] as const,
}
