/**
 * Which columns of a browse grid are shown and in what order, as one person arranged them. It is a
 * matter of this browser (phpMyAdmin keeps the same in its configuration storage or the session):
 * kept per container, bounded, and every access guarded, because storage can be absent or full.
 */
export interface ColumnView {
  /** Column names in the order they are shown; a column not named keeps its place after them. */
  order: string[]
  hidden: string[]
}

export const emptyColumnView = (): ColumnView => ({ order: [], hidden: [] })

export const columnViewKey = (server: number, path: readonly { kind: string; name: string }[]): string =>
  `bma.engine.columns.${server}.${path.map((s) => s.name).join('\u0000')}`

const isNames = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')

export function parseColumnView(raw: string | null): ColumnView {
  if (raw === null) return emptyColumnView()
  try {
    const v = JSON.parse(raw) as Partial<ColumnView> | null
    if (v === null || typeof v !== 'object') return emptyColumnView()
    return { order: isNames(v.order) ? v.order : [], hidden: isNames(v.hidden) ? v.hidden : [] }
  } catch {
    return emptyColumnView()
  }
}

export function loadColumnView(key: string): ColumnView {
  try {
    return parseColumnView(localStorage.getItem(key))
  } catch {
    return emptyColumnView()
  }
}

export function saveColumnView(key: string, view: ColumnView): void {
  try {
    if (view.order.length === 0 && view.hidden.length === 0) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(view))
  } catch {
    // no storage: the arrangement lasts as long as the page
  }
}

/** The names in the order the view gives them: the arranged ones that still exist, then the rest. */
export function orderedNames(names: readonly string[], view: ColumnView): string[] {
  const known = new Set(names)
  const first = view.order.filter((n) => known.has(n))
  const placed = new Set(first)
  return [...new Set(first), ...names.filter((n) => !placed.has(n))]
}

/** The names that are shown, in order. A view that hides every column hides none. */
export function shownNames(names: readonly string[], view: ColumnView): string[] {
  const ordered = orderedNames(names, view)
  const shown = ordered.filter((n) => !view.hidden.includes(n))
  return shown.length === 0 ? ordered : shown
}

/** The view after a column was shown or hidden; the last shown column stays. */
export function toggleColumn(names: readonly string[], view: ColumnView, name: string): ColumnView {
  const hidden = new Set(view.hidden.filter((n) => names.includes(n)))
  if (hidden.has(name)) hidden.delete(name)
  else if (names.filter((n) => !hidden.has(n)).length > 1) hidden.add(name)
  return { order: view.order, hidden: [...hidden] }
}

/**
 * The view after `name` was moved to where `before` is (null: to the end). The order then names
 * every column, so later columns of the container join at the end.
 */
export function moveColumn(
  names: readonly string[],
  view: ColumnView,
  name: string,
  before: string | null,
): ColumnView {
  const ordered = orderedNames(names, view)
  if (!ordered.includes(name) || name === before) return view
  const rest = ordered.filter((n) => n !== name)
  const at = before === null ? -1 : rest.indexOf(before)
  if (at === -1) rest.push(name)
  else rest.splice(at, 0, name)
  return { order: rest, hidden: view.hidden }
}

/** One step left (-1) or right (1) among all columns. */
export function stepColumn(
  names: readonly string[],
  view: ColumnView,
  name: string,
  step: -1 | 1,
): ColumnView {
  const ordered = orderedNames(names, view)
  const i = ordered.indexOf(name)
  const j = i + step
  if (i === -1 || j < 0 || j >= ordered.length) return view
  const next = [...ordered]
  next[i] = ordered[j] as string
  next[j] = name
  return { order: next, hidden: view.hidden }
}
