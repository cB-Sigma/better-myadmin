import { TabBar, type TabItem, type TabLinkComponent } from '@bettermyadmin/ui'
import { Link, useLocation } from '@tanstack/react-router'
import { usesNeutralPages } from '../../lib/engine/caps.ts'
import { refHref, scopeRef } from '../../lib/engine/ref.ts'
import { parsePhpQuery } from '../../lib/search'
// registers the tabs of the engine-neutral pages the scopes name
import '../engine/admin/tabs.ts'
import { useDatabaseScope, useServerScope, useTableScope } from './scope.ts'
import { TABLE_TAB_SEARCH, tabItems } from './tab-items.ts'

/** The router link the tab bar renders (Link prefetches on intent, per the preloading policy). */
export const TabLink: TabLinkComponent = ({ href, className, children, ...rest }) => {
  const [path = '', qs = ''] = href.split('?')
  return (
    <Link to={path} search={parsePhpQuery(qs) as never} className={className} {...rest}>
      {children}
    </Link>
  )
}

/** pma: src/Menu.php::getServerTabs → templates/menu/main.twig */
export function ServerTabBar({ server }: { server: number }) {
  const scope = useServerScope(server)
  const { pathname } = useLocation()
  const keys: string[] = scope.data?.tabs.map((t) => t.key) ?? []
  // a server of the engine-neutral pages: the scope names its administration tabs
  if (usesNeutralPages(scope.data)) keys.push(...(scope.data?.neutral?.adminTabs ?? []))
  return (
    <TabBar
      ariaLabel="Server menu"
      link={TabLink}
      items={tabItems('server', keys, refHref(scopeRef(server)), pathname)}
    />
  )
}

/**
 * pma: src/Menu.php::getDbTabs. With `schema` (an engine with a schema level): the tabs of that
 * schema, below `/s/:s/db/:db/schema/:schema`.
 */
export function DatabaseTabBar({ server, db, schema }: { server: number; db: string; schema?: string }) {
  const scope = useDatabaseScope(server, db, schema)
  const inSchema = schema !== undefined && schema !== ''
  const { pathname } = useLocation()
  const keys = scope.data?.tabs.map((t) => t.key) ?? []
  return (
    <TabBar
      ariaLabel={inSchema ? 'Schema menu' : 'Database menu'}
      link={TabLink}
      items={tabItems(
        inSchema ? 'schema' : 'database',
        keys,
        refHref(scopeRef(server, db, schema)),
        pathname,
      )}
    />
  )
}

/** pma: src/Menu.php::getTableTabs (Browse carries pos=0, Export single_table=true) */
export function TableTabBar({
  server,
  db,
  table,
  schema,
}: { server: number; db: string; table: string; schema?: string }) {
  const scope = useTableScope(server, db, table, schema)
  const { pathname } = useLocation()
  const keys = scope.data?.tabs.map((t) => t.key) ?? []
  return (
    <TabBar
      ariaLabel="Table menu"
      link={TabLink}
      items={tabItems(
        'table',
        keys,
        refHref(scopeRef(server, db, schema, table)),
        pathname,
        TABLE_TAB_SEARCH,
      )}
    />
  )
}
