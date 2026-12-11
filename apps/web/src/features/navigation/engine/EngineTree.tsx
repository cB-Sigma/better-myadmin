import { type ObjectRef, type TreeNode, refKey, serverRef } from '@bettermyadmin/engine-api'
import { PmaIcon, type PmaIconName, pmaIcons } from '@bettermyadmin/ui'
import { useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import clsx from 'clsx'
import { ChevronDown, ChevronRight, LoaderCircle } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError } from '../../../lib/api.ts'
import { engineApi } from '../../../lib/engine/api.ts'
import { t } from '../../../lib/i18n'
import { qk } from '../../../lib/queryKeys.ts'
import {
  type EngineRow,
  type LoadedLevel,
  ancestorsToOpen,
  buildEngineRows,
  mergeLevel,
  treeNodeKey,
} from './model.ts'

const INDENT = 14

const message = (e: unknown): string => (e instanceof ApiError || e instanceof Error ? e.message : String(e))

/**
 * The sidebar tree of a server whose engine is not served by the phpMyAdmin-ported tree: generic
 * nodes, one level per request, with whatever levels the engine has (a schema level included).
 * It looks like the MySQL tree (NavTree.tsx): the same row height, indent, chevrons and selection.
 */
export function EngineTree({ server, current }: { server: number; current: ObjectRef | null }) {
  const qc = useQueryClient()
  const root = useMemo(() => serverRef(server), [server])
  const [levels, setLevels] = useState<ReadonlyMap<string, LoadedLevel>>(new Map())
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const [loading, setLoading] = useState<ReadonlySet<string>>(new Set())
  // answers of a server the panel no longer shows are dropped
  const live = useRef(server)
  live.current = server

  const load = useCallback(
    async (parent: ObjectRef, pos = 0): Promise<boolean> => {
      const key = refKey(parent)
      const flag = (on: boolean) =>
        setLoading((s) => {
          const next = new Set(s)
          if (on) next.add(key)
          else next.delete(key)
          return next
        })
      flag(true)
      try {
        const page = await qc.fetchQuery({
          queryKey: qk.engineTreeChildren(parent, { pos }),
          queryFn: () => engineApi.treeChildren(parent, { pos }),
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
    void load(root)
  }, [root, load])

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
    })()
    return () => {
      cancelled = true
    }
  }, [currentKey, server, load])
  const levelsRef = useRef(levels)
  levelsRef.current = levels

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

  const rows = buildEngineRows({ root, levels, expanded, loading, current })
  const rootLevel = levels.get(refKey(root))
  return (
    <div
      id="bma_engine_tree"
      role="tree"
      aria-label={t('Navigation panel')}
      className="min-h-0 flex-1 overflow-auto pb-2"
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
        <Row key={row.key} row={row} onToggle={toggle} onMore={(parent, pos) => void load(parent, pos)} />
      ))}
    </div>
  )
}

function Row({
  row,
  onToggle,
  onMore,
}: {
  row: EngineRow
  onToggle: (node: TreeNode) => void
  onMore: (parent: ObjectRef, pos: number) => void
}) {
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
          onClick={() => onMore(row.parent, row.pos)}
        >
          {/* i18n-new: loads the next page of a long list in the generic navigation tree */}
          {t('Show more')}
        </button>
      </div>
    )
  const { node } = row
  return (
    <div
      role="treeitem"
      aria-level={row.depth + 1}
      aria-expanded={node.hasChildren ? row.expanded : undefined}
      aria-selected={row.current}
      data-kind={node.kind}
      data-name={node.ref.path.at(-1)?.name}
      className={clsx(
        'group flex h-[22px] items-center gap-1 whitespace-nowrap pr-1 text-[13px] hover:bg-nav-pointer',
        row.current && 'selected bg-nav-pointer font-semibold',
        row.href === null && 'italic',
      )}
      style={pad}
    >
      {node.hasChildren ? (
        <button
          type="button"
          className="flex size-4 shrink-0 items-center justify-center rounded text-fg-muted hover:text-fg"
          title={t('Expand/Collapse')}
          aria-label={t('Expand/Collapse')}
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
        <Link to={row.href} className="min-w-0 truncate text-fg hover:text-accent hover:no-underline">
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
    </div>
  )
}

/** A node's icon is a name of the UI kit's set; a name this build does not have draws the table icon. */
function NodeIcon({ name }: { name: string }) {
  const known = Object.hasOwn(pmaIcons, name) ? (name as PmaIconName) : 's_tbl'
  return <PmaIcon name={known} size={14} className="text-fg-muted" />
}
