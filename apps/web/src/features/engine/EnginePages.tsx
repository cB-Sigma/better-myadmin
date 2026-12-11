import { type ObjectRef, refLeaf } from '@bettermyadmin/engine-api'
import { Loading, TabBar } from '@bettermyadmin/ui'
import { useLocation } from '@tanstack/react-router'
import { type ReactNode, useMemo } from 'react'
import { capsOf, engineInfoOf } from '../../lib/engine/caps.ts'
import { refFromPathname, refHref } from '../../lib/engine/ref.ts'
import { TabLink } from '../shell/ScopeTabBars.tsx'
import { Sticky } from '../shell/layout/ScopeLayouts.tsx'
import { useServerScope } from '../shell/scope.ts'
import { tabItems } from '../shell/tab-items.ts'
import { type TabLevel, registerTab } from '../shell/tabs.ts'
import { BrowsePage } from './BrowsePage.tsx'
import { ContainerStructure } from './ContainerStructurePage.tsx'
import { DefinitionPage } from './DefinitionPage.tsx'
import { InsertPage } from './InsertPage.tsx'
import { ObjectListPage } from './ObjectListPage.tsx'
import { ServerHomePage } from './ServerHomePage.tsx'
import { SqlConsolePage } from './SqlConsolePage.tsx'
import { LevelActions, adminPage } from './admin/pages.tsx'
import { adminTabKeys } from './admin/tabs.ts'
import { EngineErrorBox, NotAvailable, useContainer } from './common.tsx'

// The Definition tab: the statements that recreate an object. Only the neutral pages have it.
registerTab('table', 'definition', { text: 'Definition', icon: 'b_report', path: 'definition' })
registerTab('schema', 'definition', { text: 'Definition', icon: 'b_report', path: 'definition' })

/**
 * The pages of a server that is not served by the pages ported from phpMyAdmin
 * (docs/architecture/18-multi-engine.md#contracts-paths-and-pages): the shell hands the whole page
 * area to this, which reads the address — the object it names and the page below it — and shows
 * the tab bar of the level and the page. An address without a page here says so; nothing of the
 * MySQL pages is mounted or asked for.
 */
export default function EnginePages({ server }: { server: number }) {
  const scope = useServerScope(server)
  const { pathname } = useLocation()
  const hasSchemas = engineInfoOf(scope.data).hasSchemas
  const at = useMemo(() => {
    const parsed = refFromPathname(pathname, { schemas: hasSchemas })
    if (parsed === null) return null
    return { ref: parsed.ref, rest: decodeURIComponent(parsed.rest).replace(/\/+$/, '') }
  }, [pathname, hasSchemas])
  if (scope.isPending) return <Loading />
  if (scope.isError) return <EngineErrorBox error={scope.error} />
  if (at === null || scope.data.neutral === undefined) return <NotAvailable />
  const { ref, rest } = at
  const leaf = refLeaf(ref)
  const key = `${pathname}`
  if (leaf === null) return <ServerLevel server={server} rest={rest} />
  if (leaf.kind === 'table')
    return (
      <ContainerLevel
        key={refHref(ref)}
        pageRef={ref}
        rest={rest}
        pathname={key}
        kinds={scope.data.neutral.containers}
        definitions={scope.data.neutral.definitions}
      />
    )
  return (
    <NamespaceLevel
      key={refHref(ref)}
      ns={ref}
      rest={rest}
      pathname={key}
      level={leaf.kind === 'schema' ? 'schema' : 'database'}
      // the innermost namespace holds the objects: its definition is one script
      definitions={scope.data.neutral.definitions && (leaf.kind === 'schema' || !hasSchemas)}
    />
  )
}

function LevelTabBar({
  level,
  keys,
  base,
  pathname,
  label,
  search,
}: {
  level: TabLevel
  keys: readonly string[]
  base: string
  pathname: string
  label: string
  search?: Readonly<Record<string, string>>
}) {
  return (
    <Sticky>
      <TabBar ariaLabel={label} link={TabLink} items={tabItems(level, keys, base, pathname, search)} />
    </Sticky>
  )
}

/** `/s/:s/…`: the server's tab bar is the shell's (the scope sends its keys). */
function ServerLevel({ server, rest }: { server: number; rest: string }) {
  const root: ObjectRef = useMemo(() => ({ server, path: [] }), [server])
  if (rest === '') return <ServerHomePage server={server} />
  if (rest === 'databases')
    return (
      <>
        <LevelActions parent={root} />
        <ObjectListPage parent={root} />
      </>
    )
  if (rest === 'sql') return <SqlConsolePage ns={root} />
  return adminPage('server', root, rest) ?? <NotAvailable />
}

function NamespaceLevel({
  ns,
  rest,
  pathname,
  level,
  definitions,
}: {
  ns: ObjectRef
  rest: string
  pathname: string
  level: 'database' | 'schema'
  definitions: boolean
}) {
  const scope = useServerScope(ns.server).data
  const keys = [
    'structure',
    'sql',
    ...(definitions ? ['definition'] : []),
    ...adminTabKeys(level, capsOf(scope), scope?.neutral?.ports ?? []),
  ]
  let page: ReactNode
  if (rest === '' || rest === 'structure')
    page = (
      <>
        <LevelActions parent={ns} />
        <ObjectListPage parent={ns} />
      </>
    )
  else if (rest === 'sql') page = <SqlConsolePage ns={ns} />
  else if (rest === 'definition' && definitions) page = <DefinitionPage target={ns} of="namespace" />
  else page = adminPage(level, ns, rest) ?? <NotAvailable />
  // without a page of its own the address still shows Structure as the tab in use
  const shown = rest === '' ? `${refHref(ns)}/structure` : pathname
  return (
    <>
      <LevelTabBar
        level={level}
        keys={keys}
        base={refHref(ns)}
        pathname={shown}
        label={level === 'schema' ? 'Schema menu' : 'Database menu'}
      />
      {page}
    </>
  )
}

function ContainerLevel({
  pageRef,
  rest,
  pathname,
  kinds,
  definitions,
}: {
  pageRef: ObjectRef
  rest: string
  pathname: string
  kinds: readonly string[]
  definitions: boolean
}) {
  const q = useContainer(pageRef, kinds)
  const scope = useServerScope(pageRef.server).data
  const d = q.data
  const features = d?.features ?? []
  const browsable = d === undefined || features.includes('browse')
  const keys = [
    ...(browsable ? ['browse'] : []),
    'structure',
    'sql',
    ...(features.includes('insert') ? ['insert'] : []),
    ...(definitions ? ['definition'] : []),
    ...adminTabKeys('table', capsOf(scope), scope?.neutral?.ports ?? []),
  ]
  const page = rest === '' ? (browsable ? 'browse' : 'structure') : rest
  const ns: ObjectRef = { server: pageRef.server, path: pageRef.path.slice(0, -1) }
  let body: ReactNode
  if (q.isPending) body = <Loading />
  else if (q.isError) body = <EngineErrorBox error={q.error} />
  else if (page === 'browse' && browsable) body = <BrowsePage description={q.data} base={refHref(pageRef)} />
  else if (page === 'structure') body = <ContainerStructure d={q.data} />
  else if (page === 'sql') body = <SqlConsolePage ns={ns} container={q.data} />
  else if (page === 'insert' && features.includes('insert'))
    body = <InsertPage description={q.data} base={refHref(pageRef)} />
  else if (page === 'definition' && definitions) body = <DefinitionPage target={q.data.ref} of="container" />
  else body = adminPage('table', pageRef, rest, q.data.ref) ?? <NotAvailable />
  return (
    <>
      <LevelTabBar
        level="table"
        keys={keys}
        base={refHref(pageRef)}
        pathname={rest === '' ? `${refHref(pageRef)}/${page}` : pathname}
        label="Table menu"
      />
      {body}
    </>
  )
}
