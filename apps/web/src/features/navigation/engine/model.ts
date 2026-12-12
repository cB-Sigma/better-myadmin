import { type ObjectRef, type TreeNode, refKey, refWithin } from '@bettermyadmin/engine-api'
import { UnaddressableRefError, objectHref, refHref } from '../../../lib/engine/ref.ts'

/**
 * The engine-neutral sidebar tree: nodes are `TreeNode`s an engine's catalog returns, loaded one
 * level at a time (docs/architecture/18-multi-engine.md#object-addressing). Nothing here knows a
 * node kind: what a node offers is in its `features`, its picture in `icon`.
 *
 * The MySQL tree is not built from this: it stays the port of phpMyAdmin's (rows.ts, store.ts).
 */

export const treeNodeKey = (n: Pick<TreeNode, 'ref'>): string => refKey(n.ref)

export type EngineRow =
  | {
      type: 'node'
      key: string
      node: TreeNode
      depth: number
      expanded: boolean
      loading: boolean
      /** The page shown is this object or something inside it. */
      current: boolean
      /** Where a click on the name goes; null for a node that only groups others. */
      href: string | null
    }
  | {
      /** A heading over the children of one kind (Tables, Views, Sequences), where a level mixes kinds. */
      type: 'group'
      key: string
      kind: string
      depth: number
      expanded: boolean
      /** How many children the heading has: the server's count, or what is loaded of a level it did not group. */
      count: number
      /** The count is of the loaded part of a level the server did not group: a lower bound. */
      partial: boolean
      parent: ObjectRef
      /** The kinds the server put under the heading (its children are loaded by them); null for a heading made here. */
      kinds: readonly string[] | null
      loading: boolean
      /** What the engine has a form for under the heading (`create`). */
      actions: readonly string[]
    }
  | {
      type: 'more'
      key: string
      depth: number
      parent: ObjectRef
      pos: number
      remaining: number | null
      /** The heading whose children continue; absent for a level's own list. */
      kinds?: readonly string[]
    }
  | { type: 'error'; key: string; depth: number; message: string }
  | { type: 'empty'; key: string; depth: number }

/** One loaded level: the pages of children fetched so far. */
export interface LoadedLevel {
  nodes: readonly TreeNode[]
  total: number | null
  /** A further page is being fetched. */
  loadingMore?: boolean
  error?: string
}

export interface EngineTreeState {
  root: ObjectRef
  /** Loaded children by `refKey` of the parent (the root's under `refKey(root)`). */
  levels: ReadonlyMap<string, LoadedLevel>
  expanded: ReadonlySet<string>
  loading: ReadonlySet<string>
  /** The object of the main panel. */
  current: ObjectRef | null
}

/**
 * Where a node's name links to: the page of its object when it has an address (a database, a schema,
 * a table, and what says it opens like one with the `browse` or `open` feature); for another
 * object directly in a database or schema (a sequence, a function, a type) its object page; else
 * nothing.
 */
export function nodeHref(node: TreeNode): string | null {
  // a name for another object (a synonym) opens that object
  if (node.target != null) {
    const target = nodeAddress({
      ...node,
      ref: node.target,
      kind: node.target.path.at(-1)?.kind ?? node.kind,
    })
    if (target !== null) return `${refHref(target)}/`
  }
  const listed = listedKind(node)
  if (listed !== null) {
    // a node that stands for every object of one kind opens the list of the kind at its level
    try {
      return `${refHref({ server: node.ref.server, path: node.ref.path.slice(0, -1) })}/objects/${encodeURIComponent(listed)}`
    } catch (e) {
      if (e instanceof UnaddressableRefError) return null
      throw e
    }
  }
  const address = nodeAddress(node)
  // the scope's index route shows its default page (the trailing slash, as the MySQL tree links)
  if (address !== null) return `${refHref(address)}/`
  // a node that only groups others (it has children and no page) links nowhere
  return node.hasChildren ? null : objectHref(node.ref)
}

/** The kind a node lists (feature `list:<kind>`): one node for all the objects of a kind few places have. */
export function listedKind(node: Pick<TreeNode, 'features'>): string | null {
  const f = node.features.find((x) => x.startsWith('list:'))
  return f === undefined ? null : f.slice(5)
}

const isNamespace = (kind: string) => kind === 'database' || kind === 'schema'

/**
 * The page address of a node, or null when it has none. A record container has the address of a
 * table whatever the engine calls it (view, materialized view, foreign table, collection): the
 * page routes have one segment for all of them, `t`.
 */
export function nodeAddress(node: TreeNode): ObjectRef | null {
  const { ref } = node
  const last = ref.path.at(-1)
  if (last === undefined) return null
  let address: ObjectRef
  if (isNamespace(last.kind) || last.kind === 'table') address = ref
  else if (node.features.includes('browse') || node.features.includes('open'))
    address = { server: ref.server, path: [...ref.path.slice(0, -1), { kind: 'table', name: last.name }] }
  else return null
  try {
    refHref(address)
    return address
  } catch (e) {
    if (e instanceof UnaddressableRefError) return null
    throw e
  }
}

/** The key of the heading of one kind below a parent, in `expanded`; the children of a server's heading are a level under it. */
export const groupKey = (parent: ObjectRef, kind: string): string => `${refKey(parent)}\u0001${kind}`

/** The kinds of a level in order of first appearance; a level of one kind has no headings. */
export function kindsOf(nodes: readonly TreeNode[]): string[] {
  const kinds: string[] = []
  for (const n of nodes) if (!kinds.includes(n.kind)) kinds.push(n.kind)
  return kinds
}

/** Flattens the loaded, expanded part of the tree into rows. */
export function buildEngineRows(s: EngineTreeState): EngineRow[] {
  const rows: EngineRow[] = []
  walk(s.root, 0)
  return rows

  function walk(parent: ObjectRef, depth: number): void {
    const pk = refKey(parent)
    const level = s.levels.get(pk)
    if (level === undefined) return
    if (level.error !== undefined)
      rows.push({ type: 'error', key: `${pk}#error`, depth, message: level.error })
    if (level.nodes.length === 0 && level.error === undefined && depth > 0)
      rows.push({ type: 'empty', key: `${pk}#empty`, depth })
    const emit = (node: TreeNode, at: number) => {
      const key = treeNodeKey(node)
      const expanded = node.hasChildren && s.expanded.has(key)
      rows.push({
        type: 'node',
        key,
        node,
        depth: at,
        expanded,
        loading: s.loading.has(key),
        current: s.current !== null && refWithin(s.current, nodeAddress(node) ?? node.ref),
        href: nodeHref(node),
      })
      if (expanded) walk(node.ref, at + 1)
    }
    const more = (key: string, loaded: LoadedLevel, at: number, kinds?: readonly string[]) => {
      const left = loaded.total === null ? null : loaded.total - loaded.nodes.length
      if (left !== null && left > 0 && loaded.error === undefined)
        rows.push({
          type: 'more',
          key: `${key}#more`,
          depth: at,
          parent,
          pos: loaded.nodes.length,
          remaining: left,
          ...(kinds !== undefined ? { kinds } : {}),
        })
    }
    // the server's headings (`tree?grouped=1`): each has its whole count, and its children are a level of their own
    if (level.nodes.some((n) => n.group !== undefined)) {
      for (const node of level.nodes) {
        if (node.group === undefined) {
          emit(node, depth)
          continue
        }
        const actions = node.actions ?? []
        // a heading with nothing under it is shown only where something can be made there
        if (node.group.count === 0 && actions.length === 0) continue
        const kind = node.group.kinds[0] ?? node.kind
        const key = groupKey(parent, kind)
        const expanded = node.group.count > 0 && s.expanded.has(key)
        rows.push({
          type: 'group',
          key,
          kind,
          depth,
          expanded,
          count: node.group.count,
          partial: false,
          parent,
          kinds: node.group.kinds,
          loading: s.loading.has(key),
          actions,
        })
        const members = s.levels.get(key)
        if (!expanded || members === undefined) continue
        if (members.error !== undefined)
          rows.push({ type: 'error', key: `${key}#error`, depth: depth + 1, message: members.error })
        for (const member of members.nodes) emit(member, depth + 1)
        more(key, members, depth + 1, node.group.kinds)
      }
      return
    }
    const kinds = kindsOf(level.nodes)
    const partial = level.total === null || level.total > level.nodes.length
    if (kinds.length <= 1) for (const node of level.nodes) emit(node, depth)
    else
      for (const kind of kinds) {
        const key = groupKey(parent, kind)
        const members = level.nodes.filter((n) => n.kind === kind)
        const expanded = s.expanded.has(key)
        rows.push({
          type: 'group',
          key,
          kind,
          depth,
          expanded,
          count: members.length,
          partial,
          parent,
          kinds: null,
          loading: false,
          actions: [],
        })
        if (expanded) for (const node of members) emit(node, depth + 1)
      }
    more(pk, level, depth)
  }
}

/** The ancestors of a ref that the tree has to open to show it, outermost first. */
export function ancestorsToOpen(current: ObjectRef): ObjectRef[] {
  const out: ObjectRef[] = []
  for (let i = 1; i < current.path.length; i++)
    out.push({ server: current.server, path: current.path.slice(0, i) })
  return out
}

/**
 * The headings over the ancestors of the shown object, as keys: where a level mixes kinds (the
 * schemas of a database beside its other objects), the heading an ancestor stands under opens too.
 */
export function headingsToOpen(current: ObjectRef): string[] {
  const out: string[] = []
  for (let i = 1; i < current.path.length - 1; i++) {
    const kind = current.path[i]?.kind
    if (kind !== undefined)
      out.push(groupKey({ server: current.server, path: current.path.slice(0, i) }, kind))
  }
  return out
}

/** Adds a fetched page of children to a level (a first page replaces what was there). */
export function mergeLevel(
  prev: LoadedLevel | undefined,
  page: { nodes: readonly TreeNode[]; total: number | null },
  pos: number,
): LoadedLevel {
  if (prev === undefined || pos === 0) return { nodes: page.nodes, total: page.total }
  const seen = new Set(prev.nodes.map(treeNodeKey))
  return { nodes: [...prev.nodes, ...page.nodes.filter((n) => !seen.has(treeNodeKey(n)))], total: page.total }
}
