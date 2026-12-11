/**
 * Keyboard navigation of the engine-neutral tree, as the tree pattern of the ARIA practices has
 * it (docs/architecture/18-multi-engine.md#the-postgresql-pages-second-slice): the tree is one
 * stop of the Tab order and the arrow keys move within it.
 */

export interface TreeItemState {
  /** `aria-level`, from 1. */
  level: number
  /** undefined: the item has no children. */
  expanded: boolean | undefined
}

export type TreeMove =
  /** Move the focus to the item at this index. */
  | { type: 'focus'; index: number }
  /** Open or close the focused item. */
  | { type: 'toggle' }
  /** Follow the focused item's link (or toggle it when it has none). */
  | { type: 'open' }
  | null

/**
 * What a key does on the item at `index` of the visible items, in document order.
 *
 *   ↓ ↑        the next / previous visible item
 *   →          opens a closed item; on an open one, its first child
 *   ←          closes an open item; else goes to the parent
 *   Home End   the first / last visible item
 *   Enter      follows the link; Space opens or closes
 */
export function treeMove(items: readonly TreeItemState[], index: number, key: string): TreeMove {
  const at = items[index]
  if (at === undefined) return null
  const focus = (i: number): TreeMove =>
    i >= 0 && i < items.length && i !== index ? { type: 'focus', index: i } : null
  switch (key) {
    case 'ArrowDown':
      return focus(index + 1)
    case 'ArrowUp':
      return focus(index - 1)
    case 'Home':
      return focus(0)
    case 'End':
      return focus(items.length - 1)
    case 'ArrowRight':
      if (at.expanded === false) return { type: 'toggle' }
      // an open item's first child is the next item, when it is one level deeper
      if (at.expanded === true && (items[index + 1]?.level ?? 0) > at.level) return focus(index + 1)
      return null
    case 'ArrowLeft': {
      if (at.expanded === true) return { type: 'toggle' }
      for (let i = index - 1; i >= 0; i--) if ((items[i] as TreeItemState).level < at.level) return focus(i)
      return null
    }
    case 'Enter':
      return { type: 'open' }
    case ' ':
      return at.expanded === undefined ? { type: 'open' } : { type: 'toggle' }
    default:
      return null
  }
}

const ITEM = '[role="treeitem"]'

/**
 * The key handler of a tree element whose items are `[role=treeitem]` with `aria-level` and
 * `aria-expanded`; an item's first `button` opens and closes it, its `a` is its link. Keys typed
 * with a modifier, or into something else inside the tree, are left alone.
 */
export function onTreeKeyDown(e: {
  key: string
  target: EventTarget | null
  currentTarget: HTMLElement
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  preventDefault: () => void
}): void {
  if (e.altKey || e.ctrlKey || e.metaKey) return
  const target = e.target as HTMLElement | null
  const item = target?.closest<HTMLElement>(ITEM)
  // only keys on an item itself (or on the link or button inside it), not in a text box
  if (item === null || item === undefined || target?.closest('input, textarea, select') != null) return
  const nodes = [...e.currentTarget.querySelectorAll<HTMLElement>(ITEM)]
  const index = nodes.indexOf(item)
  const items = nodes.map((n) => ({
    level: Number(n.getAttribute('aria-level') ?? 1),
    expanded: n.hasAttribute('aria-expanded') ? n.getAttribute('aria-expanded') === 'true' : undefined,
  }))
  const move = treeMove(items, index, e.key)
  if (move === null) return
  e.preventDefault()
  if (move.type === 'focus') {
    const next = nodes[move.index]
    if (next === undefined) return
    for (const n of nodes) n.tabIndex = n === next ? 0 : -1
    next.focus()
    next.scrollIntoView?.({ block: 'nearest' })
    return
  }
  const button = item.querySelector<HTMLElement>('button')
  const link = item.querySelector<HTMLElement>('a')
  if (move.type === 'toggle') button?.click()
  else (link ?? button)?.click()
}

/**
 * Makes one item of the tree the Tab stop: the one that has it already, else the selected one,
 * else the first. Called after every render, because the items come and go.
 */
export function ensureTabStop(tree: HTMLElement | null): void {
  if (tree === null) return
  const nodes = [...tree.querySelectorAll<HTMLElement>(ITEM)]
  if (nodes.length === 0) return
  const stop =
    nodes.find((n) => n === document.activeElement) ??
    nodes.find((n) => n.tabIndex === 0 && n.dataset.tabStop === 'kept') ??
    nodes.find((n) => n.getAttribute('aria-selected') === 'true' && n.getAttribute('aria-level') !== null) ??
    nodes[0]
  for (const n of nodes) {
    n.tabIndex = n === stop ? 0 : -1
    if (n === stop) n.dataset.tabStop = 'kept'
    else delete n.dataset.tabStop
  }
}
