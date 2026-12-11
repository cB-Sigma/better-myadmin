import { type ObjectRef, type TreeNode, refKey, serverRef } from '@bettermyadmin/engine-api'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  PmaIcon,
} from '@bettermyadmin/ui'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useLocation } from '@tanstack/react-router'
import clsx from 'clsx'
import { ChevronDown, ChevronRight, Ellipsis, LoaderCircle } from 'lucide-react'
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError } from '../../../lib/api.ts'
import { engineApi } from '../../../lib/engine/api.ts'
import { kindIcon, kindPlural } from '../../../lib/engine/kinds.ts'
import { objectFromRest, refHref } from '../../../lib/engine/ref.ts'
import { takeTreeChanges } from '../../../lib/engine/treeChanges.ts'
import { t } from '../../../lib/i18n'
import { qk } from '../../../lib/queryKeys.ts'
import { type TreeAction, headingActions, nodeActions, parentOf } from './actions.ts'
import { ensureTabStop, onTreeKeyDown } from './keys.ts'
import {
  type EngineRow,
  type LoadedLevel,
  ancestorsToOpen,
  buildEngineRows,
  groupKey,
  headingsToOpen,
  mergeLevel,
  nodeAddress,
  nodeHref,
  treeNodeKey,
} from './model.ts'

const INDENT = 14

// the forms and the drop dialog of a node's menu: loaded when an entry is first chosen
const TreeActionDialog = lazy(() => import('./TreeActionDialog.tsx'))
/** Children fetched per request. */
const PAGE = 500

/**
 * What a level is asked with: the server's headings where it groups (a schema's objects), and the
 * children of one heading by its kinds.
 */
const levelQuery = (pos: number, kinds?: readonly string[]) =>
  kinds === undefined ? { pos, limit: PAGE, grouped: true } : { pos, limit: PAGE, kinds }

const message = (e: unknown): string => (e instanceof ApiError || e instanceof Error ? e.message : String(e))

/**
 * The sidebar tree of a server whose engine is not served by the phpMyAdmin-ported tree: generic
 * nodes, one level per request, with whatever levels the engine has (a schema level included).
 * It looks like the MySQL tree (NavTree.tsx): the same row height, indent, chevrons and selection.
 */
export function EngineTree({
  server,
  current: scopeCurrent,
  reloads = 0,
}: {
  server: number
  current: ObjectRef | null
  /** Counts the reloads asked of the tree: each reads again what changed, and the tree stays open. */
  reloads?: number
}) {
  const qc = useQueryClient()
  // an object page (`o/<kind>/<name>` below a namespace) shows that object, not only its namespace
  const pathname = useLocation({ select: (l) => l.pathname })
  const current = useMemo(
    () => objectOfAddress(scopeCurrent, pathname) ?? scopeCurrent,
    [scopeCurrent, pathname],
  )
  const treeEl = useRef<HTMLDivElement>(null)
  // the tree is one Tab stop; the arrow keys move within it (keys.ts)
  useEffect(() => ensureTabStop(treeEl.current))
  const root = useMemo(() => serverRef(server), [server])
  const [levels, setLevels] = useState<ReadonlyMap<string, LoadedLevel>>(new Map())
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const [loading, setLoading] = useState<ReadonlySet<string>>(new Set())
  // answers of a server the panel no longer shows are dropped
  const live = useRef(server)
  live.current = server
  // what each loaded level was asked with, to ask it again
  const sources = useRef(new Map<string, { parent: ObjectRef; kinds?: readonly string[] }>())

  const load = useCallback(
    async (parent: ObjectRef, pos = 0, kinds?: readonly string[]): Promise<boolean> => {
      const key = kinds === undefined ? refKey(parent) : groupKey(parent, kinds[0] ?? '')
      const flag = (on: boolean) =>
        setLoading((s) => {
          const next = new Set(s)
          if (on) next.add(key)
          else next.delete(key)
          return next
        })
      flag(true)
      sources.current.set(key, kinds === undefined ? { parent } : { parent, kinds })
      try {
        const page = await qc.fetchQuery({
          queryKey: qk.engineTreeChildren(parent, levelQuery(pos, kinds)),
          queryFn: () => engineApi.treeChildren(parent, levelQuery(pos, kinds)),
          staleTime: 30_000,
        })
        if (live.current !== parent.server) return false
        setLevels((m) => new Map(m).set(key, mergeLevel(m.get(key), page, pos)))
        return true
      } catch (e) {
        if (live.current !== parent.server) return false
        setLevels((m) => {
          const prev = m.get(key)
          return new Map(m).set(key, {
            nodes: prev?.nodes ?? [],
            total: prev?.total ?? null,
            error: message(e),
          })
        })
        return false
      } finally {
        flag(false)
      }
    },
    [qc],
  )

  // a new server starts from its root
  useEffect(() => {
    setLevels(new Map())
    setExpanded(new Set())
    sources.current = new Map()
    void load(root)
  }, [root, load])

  // a reload reads again the levels below the parents a page said it changed, or every loaded level
  // when none was named; what is open stays open
  // biome-ignore lint/correctness/useExhaustiveDependencies: each reload once
  useEffect(() => {
    if (reloads === 0) return
    const changed = takeTreeChanges(server)
    const below = changed === null ? null : new Set(changed.map(refKey))
    for (const { parent, kinds } of [...sources.current.values()])
      if (below === null || below.has(refKey(parent))) void load(parent, 0, kinds)
  }, [reloads])

  // link with the main panel: the ancestors of the shown object open
  const currentKey = current === null ? '' : refKey(current)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `current` by its key
  useEffect(() => {
    if (current === null || current.server !== server) return
    let cancelled = false
    void (async () => {
      for (const a of ancestorsToOpen(current)) {
        if (cancelled) return
        const key = refKey(a)
        if (!levelsRef.current.has(key) && !(await load(a))) return
        setExpanded((s) => (s.has(key) ? s : new Set(s).add(key)))
      }
      // where a level mixes kinds, the headings over the ancestors open, and the one over the shown object
      const over = headingsToOpen(current)
      if (over.length > 0) setExpanded((s) => (over.every((k) => s.has(k)) ? s : new Set([...s, ...over])))
      // where the level has headings, the one over the shown object opens too: the object is
      // asked for by its name, which says its kind
      const parent = ancestorsToOpen(current).at(-1)
      const name = current.path.at(-1)?.name
      if (cancelled || parent === undefined || name === undefined) return
      const q = { search: name, limit: 100 }
      const found = await qc
        .fetchQuery({
          queryKey: qk.engineTreeChildren(parent, q),
          queryFn: () => engineApi.treeChildren(parent, q),
          staleTime: 30_000,
        })
        .catch(() => null)
      if (cancelled || found === null) return
      const shown = found.nodes.find((n) => refKey(nodeAddress(n) ?? n.ref) === refKey(current))
      if (shown === undefined) return
      const gk = groupKey(parent, shown.kind)
      const heading = levelsRef.current
        .get(refKey(parent))
        ?.nodes.find((n) => n.group?.kinds.includes(shown.kind) === true)
      if (heading?.group !== undefined && !levelsRef.current.has(gk))
        await load(parent, 0, heading.group.kinds)
      if (!cancelled) setExpanded((s) => (s.has(gk) ? s : new Set(s).add(gk)))
    })()
    return () => {
      cancelled = true
    }
  }, [currentKey, server, load, qc])
  const levelsRef = useRef(levels)
  levelsRef.current = levels

  const toggleGroup = (row: EngineRow & { type: 'group' }) => {
    const flip = () =>
      setExpanded((s) => {
        const next = new Set(s)
        if (!next.delete(row.key)) next.add(row.key)
        return next
      })
    // the children of a server's heading are loaded when it first opens; it opens once they are there
    if (row.kinds !== null && !expanded.has(row.key) && !levels.has(row.key))
      void load(row.parent, 0, row.kinds).then(flip)
    else flip()
  }

  const toggle = (node: TreeNode) => {
    const key = treeNodeKey(node)
    if (expanded.has(key)) {
      setExpanded((s) => {
        const next = new Set(s)
        next.delete(key)
        return next
      })
      return
    }
    setExpanded((s) => new Set(s).add(key))
    if (!levels.has(key)) void load(node.ref)
  }

  // what a node's menu opened; its form or dialog says what it changed, and the reload reads it
  const [action, setAction] = useState<TreeAction | null>(null)

  const rows = buildEngineRows({ root, levels, expanded, loading, current })
  const rootLevel = levels.get(refKey(root))
  const [filter, setFilter] = useState('')
  return (
    <>
      <div className="px-2 pb-1">
        <input
          type="search"
          id="bma_engine_tree_filter"
          className="h-6 w-full rounded border border-border bg-bg px-1.5 text-[13px]"
          // i18n-new: placeholder of the object search of the generic navigation tree
          placeholder={t('Search objects')}
          // i18n-new: placeholder of the object search above the generic tree
          aria-label={t('Search objects')}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      </div>
      {filter.trim() !== '' ? (
        <SearchResults server={server} text={filter.trim()} current={current} />
      ) : (
        <div
          id="bma_engine_tree"
          role="tree"
          aria-label={t('Navigation panel')}
          className="min-h-0 flex-1 overflow-auto pb-2"
          ref={treeEl}
          onKeyDown={onTreeKeyDown}
        >
          {rootLevel === undefined && (
            <div className="flex items-center gap-1 px-3 py-1 text-[13px] text-fg-muted">
              <LoaderCircle className="size-3.5 animate-spin" aria-hidden /> {t('Loading…')}
            </div>
          )}
          {rootLevel !== undefined && rootLevel.nodes.length === 0 && rootLevel.error === undefined && (
            <p className="px-3 py-1 text-[13px] text-fg-muted">{t('No databases')}</p>
          )}
          {rows.map((row) => (
            <Row
              key={row.key}
              row={row}
              onToggle={toggle}
              onToggleGroup={toggleGroup}
              onMore={(parent, pos, kinds) => void load(parent, pos, kinds)}
              onAction={setAction}
            />
          ))}
        </div>
      )}
      {action !== null && (
        <Suspense fallback={null}>
          <TreeActionDialog action={action} onClose={() => setAction(null)} onDone={() => undefined} />
        </Suspense>
      )}
    </>
  )
}

/**
 * What the search box finds: objects whose name contains the text, in the database of the page
 * shown (in every schema of it), or the databases themselves when no database is open.
 */
function SearchResults({
  server,
  text,
  current,
}: { server: number; text: string; current: ObjectRef | null }) {
  const [debounced, setDebounced] = useState(text)
  useEffect(() => {
    const id = setTimeout(() => setDebounced(text), 200)
    return () => clearTimeout(id)
  }, [text])
  const scope: ObjectRef = useMemo(
    () => ({ server, path: current?.path.slice(0, 1) ?? [] }),
    [server, current],
  )
  const inDatabase = scope.path.length > 0
  const q = useQuery({
    queryKey: qk.engineSearch(scope, debounced),
    queryFn: async () =>
      inDatabase
        ? (await engineApi.search(scope, debounced, { limit: 100 })).nodes
        : (await engineApi.treeChildren(scope, { search: debounced, limit: 100 })).nodes,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  })
  return (
    <div
      id="bma_engine_tree_results"
      role="tree"
      // i18n-new: label of the list of objects the search found
      aria-label={t('Search results')}
      className="min-h-0 flex-1 overflow-auto pb-2"
    >
      {q.isPending && (
        <div className="flex items-center gap-1 px-3 py-1 text-[13px] text-fg-muted">
          <LoaderCircle className="size-3.5 animate-spin" aria-hidden /> {t('Loading…')}
        </div>
      )}
      {q.isError && (
        <p className="px-3 text-xs text-error" role="alert">
          {message(q.error)}
        </p>
      )}
      {q.data !== undefined && q.data.length === 0 && (
        // i18n-new: shown when a name filter or the object search finds nothing
        <p className="px-3 py-1 text-[13px] italic text-fg-muted">{t('No matches found')}</p>
      )}
      {q.data?.map((node) => {
        const href = nodeHref(node)
        const where = node.ref.path
          .slice(1, -1)
          .map((s) => s.name)
          .join('.')
        return (
          <div
            key={treeNodeKey(node)}
            role="treeitem"
            aria-selected={false}
            data-kind={node.kind}
            data-name={node.ref.path.at(-1)?.name}
            className="flex h-[22px] items-center gap-1 whitespace-nowrap px-2 text-[13px] hover:bg-nav-pointer"
          >
            <NodeIcon name={node.icon} />
            {href === null ? (
              <span className="min-w-0 truncate text-fg">{node.label}</span>
            ) : (
              <Link to={href} className="min-w-0 truncate text-fg hover:text-accent hover:no-underline">
                {node.label}
              </Link>
            )}
            {where !== '' && <span className="shrink-0 text-[11px] text-fg-muted">{where}</span>}
          </div>
        )
      })}
    </div>
  )
}

function Row({
  row,
  onToggle,
  onToggleGroup,
  onMore,
  onAction,
}: {
  row: EngineRow
  onToggle: (node: TreeNode) => void
  onToggleGroup: (row: EngineRow & { type: 'group' }) => void
  onMore: (parent: ObjectRef, pos: number, kinds?: readonly string[]) => void
  onAction: (action: TreeAction) => void
}) {
  // the menu also opens where the row is right-clicked
  const [menu, setMenu] = useState(false)
  const pad = { paddingLeft: `calc(var(--nav-guide-base, 0px) + ${4 + row.depth * INDENT}px)` }
  if (row.type === 'error')
    return (
      <p className="pr-1 text-xs text-error" role="alert" style={pad}>
        {row.message}
      </p>
    )
  if (row.type === 'empty')
    return (
      <p className="h-[22px] pr-1 text-[13px] italic text-fg-muted" style={pad}>
        {/* i18n-new: an expanded tree node of a non-MySQL engine that has no children */}
        {t('Nothing here')}
      </p>
    )
  if (row.type === 'more')
    return (
      <div className="h-[22px] pr-1 text-[13px]" style={pad}>
        <button
          type="button"
          className="text-accent hover:underline"
          onClick={() => onMore(row.parent, row.pos, row.kinds)}
        >
          {/* i18n-new: loads the next page of a long list in the generic navigation tree */}
          {t('Show more')}
        </button>
      </div>
    )
  if (row.type === 'group') {
    const actions = headingActions(row.parent, row.kind, row.actions)
    return (
      <div
        role="treeitem"
        aria-level={row.depth + 1}
        aria-expanded={row.expanded}
        aria-selected={false}
        data-group={row.kind}
        tabIndex={-1}
        className={`group flex h-[22px] items-center gap-1 whitespace-nowrap pr-1 text-[13px] hover:bg-nav-pointer ${FOCUS}`}
        style={pad}
        onContextMenu={(e) => {
          if (actions.length === 0) return
          e.preventDefault()
          setMenu(true)
        }}
      >
        <button
          type="button"
          className="flex min-w-0 items-center gap-1 text-fg"
          tabIndex={-1}
          aria-label={kindPlural(row.kind)}
          onClick={() => {
            if (!row.loading) onToggleGroup(row)
          }}
        >
          <span className="flex size-4 shrink-0 items-center justify-center text-fg-muted">
            {row.loading ? (
              <LoaderCircle className="size-3.5 animate-spin" aria-hidden />
            ) : row.count === 0 ? null : row.expanded ? (
              <ChevronDown className="nav-chevron size-3.5" aria-hidden />
            ) : (
              <ChevronRight className="nav-chevron size-3.5" aria-hidden />
            )}
          </span>
          <NodeIcon name={row.kind} />
          <span className="truncate">{kindPlural(row.kind)}</span>
        </button>
        <span className="shrink-0 text-[11px] text-fg-muted">
          {row.count}
          {row.partial ? '+' : ''}
        </span>
        <NodeMenu actions={actions} open={menu} onOpenChange={setMenu} onAction={onAction} />
      </div>
    )
  }
  const { node } = row
  const actions = nodeActions(node.ref, node.kind, node.actions)
  return (
    <div
      role="treeitem"
      aria-level={row.depth + 1}
      aria-expanded={node.hasChildren ? row.expanded : undefined}
      aria-selected={row.current}
      data-kind={node.kind}
      data-name={node.ref.path.at(-1)?.name}
      tabIndex={-1}
      className={clsx(
        'group flex h-[22px] items-center gap-1 whitespace-nowrap pr-1 text-[13px] hover:bg-nav-pointer',
        FOCUS,
        row.current && 'selected bg-nav-pointer font-semibold',
        row.href === null && 'italic',
      )}
      style={pad}
      onContextMenu={(e) => {
        if (actions.length === 0) return
        e.preventDefault()
        setMenu(true)
      }}
    >
      {node.hasChildren ? (
        <button
          type="button"
          className="flex size-4 shrink-0 items-center justify-center rounded text-fg-muted hover:text-fg"
          title={t('Expand/Collapse')}
          aria-label={t('Expand/Collapse')}
          tabIndex={-1}
          onClick={() => {
            if (!row.loading) onToggle(node)
          }}
        >
          {row.loading ? (
            <LoaderCircle className="size-3.5 animate-spin" aria-hidden />
          ) : row.expanded ? (
            <ChevronDown className="nav-chevron size-3.5" aria-hidden />
          ) : (
            <ChevronRight className="nav-chevron size-3.5" aria-hidden />
          )}
        </button>
      ) : (
        <span className="size-4 shrink-0" />
      )}
      <NodeIcon name={node.icon} />
      {row.href === null ? (
        <span className="min-w-0 truncate text-fg">{node.label}</span>
      ) : (
        <Link
          to={row.href}
          tabIndex={-1}
          className="min-w-0 truncate text-fg hover:text-accent hover:no-underline"
        >
          {node.label}
        </Link>
      )}
      {node.badges?.map((b) => (
        <span
          key={b.text}
          title={b.title}
          className="shrink-0 rounded border border-border px-1 text-[10px] font-normal not-italic leading-4 text-fg-muted"
        >
          {b.text}
        </span>
      ))}
      <NodeMenu actions={actions} open={menu} onOpenChange={setMenu} onAction={onAction} />
    </div>
  )
}

const actionLabel = (a: TreeAction): string =>
  a.action === 'create'
    ? // i18n-new: entry of a tree heading's menu: opens the form of a new object of the heading's kind
      t('Create…')
    : a.action === 'alter'
      ? // i18n-new: entry of a tree node's menu: opens the form that changes the object
        t('Change…')
      : // i18n-new: entry of a tree node's menu: opens the dialog that drops the object
        t('Drop…')

/**
 * The menu of a tree row: one entry per action the server listed for the node. It is a button at
 * the end of the row, shown while the row is pointed at or has the focus, and a right click.
 */
function NodeMenu({
  actions,
  open,
  onOpenChange,
  onAction,
}: {
  actions: readonly TreeAction[]
  open: boolean
  onOpenChange: (open: boolean) => void
  onAction: (action: TreeAction) => void
}) {
  if (actions.length === 0) return null
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          tabIndex={-1}
          className={clsx(
            'ms-auto flex size-4 shrink-0 items-center justify-center rounded text-fg-muted hover:text-fg',
            'opacity-0 focus:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100',
            open && 'opacity-100',
          )}
          // i18n-new: button at the end of a tree row that opens the menu of what can be done with the object
          aria-label={t('Actions')}
          title={t('Actions')}
          data-testid="engine-node-menu"
        >
          <Ellipsis className="size-3.5" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent data-testid="engine-node-menu-list">
        {actions.map((a) => (
          <DropdownMenuItem key={a.action} data-action={a.action} onSelect={() => onAction(a)}>
            {actionLabel(a)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The focus ring of a tree item: inside the row, so the panel's edge does not cut it. */
const FOCUS = 'outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent'

/** The object an object page's address names below the namespace the scope gives; else null. */
function objectOfAddress(ns: ObjectRef | null, pathname: string): ObjectRef | null {
  if (ns === null || ns.path.length === 0) return null
  let base: string
  try {
    base = `${refHref(ns)}/`
  } catch {
    return null
  }
  return pathname.startsWith(base) ? (objectFromRest(ns, pathname.slice(base.length))?.ref ?? null) : null
}

/** A node's picture: the catalog's icon word, drawn with the UI kit's icon for it. */
function NodeIcon({ name }: { name: string }) {
  return <PmaIcon name={kindIcon(name)} size={14} className="shrink-0 text-fg-muted" />
}
