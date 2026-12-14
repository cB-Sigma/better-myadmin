import { type ObjectRef, refLeaf } from '@bettermyadmin/engine-api'
import { Loading, TabBar } from '@bettermyadmin/ui'
import { useLocation, useRouter } from '@tanstack/react-router'
import { type ReactNode, useEffect, useMemo } from 'react'
import { engineInfoOf, usesNeutralPages } from '../../lib/engine/caps.ts'
import { markNeutralServer } from '../../lib/engine/neutralServers.ts'
import { objectFromRest, refFromPathname, refHref } from '../../lib/engine/ref.ts'
import { t } from '../../lib/i18n'
import { useTableVisit } from '../navigation/engine/EngineQuickWarp.tsx'
import { TabLink } from '../shell/ScopeTabBars.tsx'
import { Sticky } from '../shell/layout/ScopeLayouts.tsx'
import { useRegisterCommands } from '../shell/palette/registry.ts'
import { useServerScope } from '../shell/scope.ts'
import { tabItems } from '../shell/tab-items.ts'
import { type TabLevel, registerTab } from '../shell/tabs.ts'
import { BrowsePage } from './BrowsePage.tsx'
import { ContainerStructure } from './ContainerStructurePage.tsx'
import { DefinitionPage } from './DefinitionPage.tsx'
import { InsertPage } from './InsertPage.tsx'
import { NamespaceInfoPage } from './NamespaceInfoPage.tsx'
import { ObjectListPage } from './ObjectListPage.tsx'
import { ObjectPage } from './ObjectPage.tsx'
import { ObjectSearchPage } from './ObjectSearchPage.tsx'
import { EngineFindReplace, EngineSearchPills, EngineZoomSearch } from './SearchTools.tsx'
import { ServerHomePage } from './ServerHomePage.tsx'
import { SqlConsolePage } from './SqlConsolePage.tsx'
import { TableSearchPage } from './TableSearchPage.tsx'
import { LevelActions, adminPage } from './admin/pages.tsx'
import { levelTabKeys, useEngineScope } from './admin/tabs.ts'
import { EngineErrorBox, NotAvailable, isNotFound, useContainer } from './common.tsx'
import { EngineDesignerPage } from './erd/EngineDesignerPage.tsx'
import { EnginePreferences } from './shell/EnginePreferences.tsx'

// The Definition tab: the statements that recreate an object. Only the neutral pages have it.
registerTab('table', 'definition', { text: 'Definition', icon: 'b_report', path: 'definition' })
registerTab('schema', 'definition', { text: 'Definition', icon: 'b_report', path: 'definition' })
// i18n-new: tab of a database or schema: the engine's own facts of it (a SQLite file's size, page size, journal mode)
registerTab('database', 'info', { text: 'Info', icon: 's_info', path: 'info' })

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
    return {
      ref: parsed.ref,
      rest: decodeURIComponent(parsed.rest).replace(/\/+$/, ''),
      // an object's name is one encoded segment (a function's has commas, spaces, maybe a slash)
      object: refLeaf(parsed.ref)?.kind === 'table' ? null : objectFromRest(parsed.ref, parsed.rest),
    }
  }, [pathname, hasSchemas])
  // the ported page at `/s/N/databases` has search parameters with defaults; this server's page at
  // that address has none: once the server is known as neutral they are taken out of the address
  const router = useRouter()
  const isNeutral = usesNeutralPages(scope.data)
  const search = useLocation({ select: (l) => l.searchStr })
  useEffect(() => {
    if (!isNeutral) return
    markNeutralServer(server)
    if (/^\/s\/\d+\/databases\/?$/.test(pathname) && search !== '') router.history.replace(pathname)
  }, [isNeutral, server, pathname, search, router])
  if (scope.isPending) return <Loading />
  if (scope.isError) return <EngineErrorBox error={scope.error} />
  if (at === null || !usesNeutralPages(scope.data)) return <NotAvailable />
  const { ref, rest, object } = at
  const leaf = refLeaf(ref)
  const key = `${pathname}`
  if (leaf === null) return <ServerLevel server={server} rest={rest} />
  // `o/<kind>/<name>`: a record container the tree could not link as one opens as one; anything
  // else has the object page
  if (object !== null) {
    const objectLeaf = refLeaf(object.ref)
    if (objectLeaf !== null && scope.data.neutral.containers.includes(objectLeaf.kind)) {
      const asTable: ObjectRef = {
        server,
        path: [...ref.path, { kind: 'table', name: objectLeaf.name }],
      }
      const base = refHref(asTable)
      return (
        <ContainerLevel
          key={base}
          pageRef={asTable}
          rest={object.page}
          pathname={object.page === '' ? base : `${base}/${object.page}`}
          kinds={scope.data.neutral.containers}
          definitions={scope.data.neutral.definitions}
        />
      )
    }
    return (
      <NamespaceLevel
        key={refHref(ref)}
        ns={ref}
        rest={rest}
        pathname={key}
        level={leaf.kind === 'schema' ? 'schema' : 'database'}
        definitions={scope.data.neutral.definitions && (leaf.kind === 'schema' || !hasSchemas)}
        object={object.ref}
      />
    )
  }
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
  const items = tabItems(level, keys, base, pathname, search)
  const router = useRouter()
  // the command palette lists the tabs of the level the page is on
  const heading =
    level === 'table'
      ? t('Table')
      : level === 'schema'
        ? // i18n-new: a PostgreSQL or SQL Server schema (a level between database and table)
          t('Schema')
        : level === 'database'
          ? t('Database')
          : t('Server')
  const listed = items.map((i) => `${i.key}\u0000${i.href}`).join('\u0001')
  useRegisterCommands(
    () =>
      items.map((i) => ({
        id: `tab:${level}:${i.key}`,
        group: heading,
        label: i.label,
        icon: i.icon,
        keywords: [i.key],
        run: () => router.history.push(i.href),
      })),
    [listed, heading],
  )
  return (
    <Sticky>
      <TabBar ariaLabel={label} link={TabLink} items={items} />
    </Sticky>
  )
}

/**
 * The server pages behind a tab of the server's tab bar, by the tab's key (apps/server/src/routes/
 * engine.ts adminTabs). An address whose tab the server does not have is not available: its page
 * is not shown first only to say so.
 */
export const SERVER_PAGE_TABS: Readonly<Record<string, string>> = {
  status: 'status',
  activity: 'engine-activity',
  privileges: 'rights',
  configuration: 'engine-settings',
  replication: 'replication',
  export: 'export',
  jobs: 'engine-jobs',
}

/** `/s/:s/…`: the server's tab bar is the shell's (the scope sends its keys). */
function ServerLevel({ server, rest }: { server: number; rest: string }) {
  const root: ObjectRef = useMemo(() => ({ server, path: [] }), [server])
  const scope = useServerScope(server)
  const tab = SERVER_PAGE_TABS[rest.split('/')[0] ?? '']
  if (tab !== undefined) {
    if (scope.data === undefined) return scope.isError ? <NotAvailable /> : <Loading />
    if (!(scope.data.neutral?.adminTabs ?? []).includes(tab)) return <NotAvailable />
  }
  if (rest === '') return <ServerHomePage server={server} />
  if (rest === 'databases')
    return (
      <>
        <LevelActions parent={root} />
        <ObjectListPage parent={root} />
      </>
    )
  if (rest === 'sql') return <SqlConsolePage ns={root} />
  if (rest === 'preferences' || rest.startsWith('preferences/'))
    return <EnginePreferences server={server} page={rest.slice('preferences/'.length)} />
  return adminPage('server', root, rest) ?? <NotAvailable />
}

function NamespaceLevel({
  ns,
  rest,
  pathname,
  level,
  definitions,
  object,
}: {
  ns: ObjectRef
  rest: string
  pathname: string
  level: 'database' | 'schema'
  definitions: boolean
  /** The object of an `o/<kind>/<name>` address: its page shows below the namespace's tabs. */
  object?: ObjectRef
}) {
  const keys = levelTabKeys(useEngineScope(ns).data, [
    'structure',
    'sql',
    'search',
    ...(definitions ? ['definition'] : []),
  ])
  let page: ReactNode
  if (object !== undefined) page = <ObjectPage key={pathname} target={object} />
  else if (rest === '' || rest === 'structure')
    page = (
      <>
        <LevelActions parent={ns} />
        <ObjectListPage parent={ns} />
      </>
    )
  else if (rest === 'search') page = <ObjectSearchPage scope={ns} />
  else if (rest === 'sql') page = <SqlConsolePage ns={ns} />
  else if (rest === 'definition' && definitions) page = <DefinitionPage target={ns} of="namespace" />
  else if (rest === 'designer' && keys.includes('designer')) page = <EngineDesignerPage ns={ns} />
  else if (rest === 'info' && keys.includes('info')) page = <NamespaceInfoPage ns={ns} />
  else page = adminPage(level, ns, rest) ?? <NotAvailable />
  // without a page of its own the address still shows Structure as the tab in use; so does the
  // page of an object, which is reached from that list
  const shown = rest === '' || object !== undefined ? `${refHref(ns)}/structure` : pathname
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
  useTableVisit(pageRef, q.isSuccess ? 'found' : q.isError && isNotFound(q.error) ? 'missing' : 'pending')
  const d = q.data
  const features = d?.features ?? []
  const browsable = d === undefined || features.includes('browse')
  // the scope is asked for once the container is known by its kind (`q.data.ref`)
  const keys = levelTabKeys(useEngineScope(d?.ref ?? pageRef, d !== undefined).data, [
    ...(browsable ? ['browse'] : []),
    'structure',
    'sql',
    ...(browsable ? ['search'] : []),
    ...(features.includes('insert') ? ['insert'] : []),
    ...(definitions ? ['definition'] : []),
  ])
  const page = rest === '' ? (browsable ? 'browse' : 'structure') : rest
  const ns: ObjectRef = { server: pageRef.server, path: pageRef.path.slice(0, -1) }
  let body: ReactNode
  if (q.isPending) body = <Loading />
  else if (q.isError) body = <EngineErrorBox error={q.error} />
  else if (page === 'browse' && browsable) body = <BrowsePage description={q.data} base={refHref(pageRef)} />
  else if (page === 'structure') body = <ContainerStructure d={q.data} />
  else if (page === 'sql') body = <SqlConsolePage ns={ns} container={q.data} />
  else if (page === 'search' && browsable)
    body = (
      <>
        <EngineSearchPills base={refHref(pageRef)} active="search" server={pageRef.server} />
        <TableSearchPage description={q.data} base={refHref(pageRef)} />
      </>
    )
  else if (page === 'zoom-search' && browsable)
    body = <EngineZoomSearch description={q.data} base={refHref(pageRef)} />
  else if (page === 'find-replace' && browsable)
    body = <EngineFindReplace description={q.data} base={refHref(pageRef)} />
  else if (page === 'insert' && features.includes('insert'))
    body = <InsertPage description={q.data} base={refHref(pageRef)} />
  else if (page === 'edit' && features.includes('update'))
    body = <InsertPage description={q.data} base={refHref(pageRef)} mode="edit" />
  else if (page === 'definition' && definitions) body = <DefinitionPage target={q.data.ref} of="container" />
  else body = adminPage('table', pageRef, rest, q.data.ref) ?? <NotAvailable />
  return (
    <>
      <LevelTabBar
        level="table"
        keys={keys}
        base={refHref(pageRef)}
        // the form of one record is reached from Browse, and shows under its tab
        pathname={
          rest === ''
            ? `${refHref(pageRef)}/${page}`
            : page === 'edit'
              ? `${refHref(pageRef)}/browse`
              : pathname
        }
        label="Table menu"
      />
      {body}
    </>
  )
}
