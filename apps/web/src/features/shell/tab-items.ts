import type { TabItem } from '@bettermyadmin/ui'
import { t } from '../../lib/i18n'
import { type TabLevel, isTabActive, tabDef } from './tabs.ts'

/**
 * The tab bar of a scope: the keys the server sent, in its order, looked up in the registry.
 * `base` is the scope root (`/s/1/db/shop`), `pathname` the current address; `search` adds a query
 * string to a tab's link (Browse `?pos=0`, Export `?single_table=true`). A key without a registered
 * page is left out.
 */
export function tabItems(
  level: TabLevel,
  keys: readonly string[],
  base: string,
  pathname: string,
  search: Readonly<Record<string, string>> = {},
): TabItem[] {
  const rest = pathname.startsWith(`${base}/`) ? decodeURIComponent(pathname.slice(base.length + 1)) : ''
  const out: TabItem[] = []
  for (const key of keys) {
    const d = tabDef(level, key)
    if (d === undefined) continue
    out.push({
      key,
      // Menu::get*Tabs: __('Databases'), __('SQL'), …
      label: t(d.text),
      icon: d.icon,
      href: `${base}/${d.path}${search[key] ?? ''}`,
      active: isTabActive(d, rest.replace(/\/$/, '')),
    })
  }
  return out
}

/** Browse carries pos=0, Export single_table=true (Menu::getTableTabs). */
export const TABLE_TAB_SEARCH: Readonly<Record<string, string>> = {
  browse: '?pos=0',
  export: '?single_table=true',
}
