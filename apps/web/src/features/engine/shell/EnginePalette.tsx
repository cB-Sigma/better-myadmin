import type { ObjectRef } from '@bettermyadmin/engine-api'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useLocation, useNavigate } from '@tanstack/react-router'
import { useEffect, useMemo, useState } from 'react'
import { engineApi } from '../../../lib/engine/api.ts'
import { engineInfoOf } from '../../../lib/engine/caps.ts'
import { kindIcon, kindSingular } from '../../../lib/engine/kinds.ts'
import { refFromPathname, refHref } from '../../../lib/engine/ref.ts'
import { t } from '../../../lib/i18n'
import { qk } from '../../../lib/queryKeys.ts'
import { useShelf } from '../../navigation/engine/EngineQuickWarp.tsx'
import { nodeHref } from '../../navigation/engine/model.ts'
import { entryKey, entryRef } from '../../navigation/engine/recents.ts'
import { PaletteFrame, PaletteList, useCommonCommands } from '../../shell/palette/CommandPalette.tsx'
import type { PaletteEntry } from '../../shell/palette/groups.ts'
import { registeredCommands, useRegistryVersion } from '../../shell/palette/registry.ts'
import { useServerScope } from '../../shell/scope.ts'
import { tabDef } from '../../shell/tabs.ts'

/** Rows of found objects the palette shows. */
export const PALETTE_SEARCH_LIMIT = 40
const DEBOUNCE_MS = 150

/**
 * Where the palette looks for objects by name: the database the page is in (an engine searches one
 * database at a time), or the server when the page is in none.
 */
export function paletteSearchScope(current: ObjectRef): ObjectRef {
  const database = current.path.find((s) => s.kind === 'database')
  return { server: current.server, path: database === undefined ? [] : [database] }
}

/**
 * The command palette on a server of the engine-neutral pages: the same button, shortcut and list
 * as on a MySQL server, filled from the engine-neutral API — the tables opened lately, the tabs of
 * the level (the page's tab bar registers them), the commands every server has, and the objects
 * whose name holds what was typed (`GET …/search`, of every kind the engine's search finds).
 */
export function EnginePalette({ server, shortcutsDisabled }: { server: number; shortcutsDisabled: boolean }) {
  return (
    <PaletteFrame shortcutsDisabled={shortcutsDisabled}>
      {(choose) => <Body server={server} onChoose={choose} />}
    </PaletteFrame>
  )
}

function Body({ server, onChoose }: { server: number; onChoose: (entry: PaletteEntry) => void }) {
  const navigate = useNavigate()
  const scope = useServerScope(server)
  const { pathname } = useLocation()
  const hasSchemas = engineInfoOf(scope.data).hasSchemas
  const current = useMemo(
    () => refFromPathname(pathname, { schemas: hasSchemas })?.ref ?? { server, path: [] },
    [pathname, hasSchemas, server],
  )
  const within = useMemo(() => paletteSearchScope(current), [current])
  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')
  useEffect(() => {
    const h = setTimeout(() => setDebounced(query.trim()), DEBOUNCE_MS)
    return () => clearTimeout(h)
  }, [query])
  const found = useQuery({
    queryKey: qk.engineSearch(within, debounced, { limit: PALETTE_SEARCH_LIMIT, palette: true }),
    queryFn: async () => (await engineApi.search(within, debounced, { limit: PALETTE_SEARCH_LIMIT })).nodes,
    enabled: debounced !== '',
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    retry: false,
  })
  const recent = useShelf('recent', server)
  const common = useCommonCommands(server)
  useRegistryVersion()
  const go = (href: string) => void navigate({ to: href as never })

  // i18n-new: heading of the command palette's matches
  const headings = { recent: t('Recently visited tables'), server: t('Server'), found: t('Search results') }
  const entries: PaletteEntry[] = []
  if (query.trim() === '') {
    for (const e of recent) {
      const ref = entryRef(server, e)
      const where = e.path.slice(0, -1).map((s) => s.name)
      entries.push({
        id: `recent:${entryKey(e.path)}`,
        group: headings.recent,
        label: e.path.at(-1)?.name ?? '',
        detail: where.join('.'),
        icon: 's_tbl',
        match: [e.path.at(-1)?.name ?? ''],
        run: () => go(`${refHref(ref)}/browse`),
      })
    }
  }
  // the server's own tabs when the page is of no database (a level below registers its tab bar)
  if (current.path.length === 0) {
    for (const tab of scope.data?.tabs ?? []) {
      const d = tabDef('server', tab.key)
      if (d === undefined) continue
      entries.push({
        id: `tab:server:${tab.key}`,
        group: headings.server,
        label: t(d.text),
        icon: d.icon,
        keywords: [d.text, d.path],
        run: () => go(`/s/${server}/${d.path}`),
      })
    }
  }
  entries.push(...registeredCommands({ server, db: '', table: '' }), ...common)
  if (query.trim() !== '') {
    for (const n of found.data ?? []) {
      const href = nodeHref(n)
      if (href === null) continue
      const where = n.ref.path.slice(0, -1).map((s) => s.name)
      entries.push({
        id: `found:${JSON.stringify(n.ref.path)}`,
        group: headings.found,
        label: n.label,
        detail: [kindSingular(n.kind), where.join('.')].filter((x) => x !== '').join(' · '),
        icon: kindIcon(n.icon),
        match: [n.label, [...where, n.label].join('.')],
        run: () => go(href),
      })
    }
  }
  return (
    <PaletteList
      entries={entries}
      query={query}
      onQuery={setQuery}
      limits={{ [headings.found]: PALETTE_SEARCH_LIMIT }}
      fetching={found.isFetching}
      onChoose={onChoose}
    />
  )
}
