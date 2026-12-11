import { TabBar, type TabItem, type TabLinkComponent } from '@bettermyadmin/ui'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { refHref, scopeRef } from '../../lib/engine/ref.ts'
import { t } from '../../lib/i18n'
import { TABLE_TAB_SEARCH, tabItems } from './tab-items.ts'
import { DB_TABS, SERVER_TABS, TABLE_TABS, type TabDef, isTabActive, registerTab, tabDef } from './tabs.ts'

/**
 * The tab bars as they were built before the registry (ScopeTabBars.tsx `items` over the three
 * tables, with the bases written out): the registry must give the same items for every key set a
 * MySQL or MariaDB server sends.
 */
function formerItems<K extends string>(
  defs: Record<K, TabDef>,
  keys: K[],
  base: string,
  pathname: string,
  search: Partial<Record<K, string>> = {},
): TabItem[] {
  const rest = pathname.startsWith(`${base}/`) ? decodeURIComponent(pathname.slice(base.length + 1)) : ''
  return keys.map((key) => {
    const d = defs[key]
    return {
      key,
      label: t(d.text),
      icon: d.icon,
      href: `${base}/${d.path}${search[key] ?? ''}`,
      active: isTabActive(d, rest.replace(/\/$/, '')),
    }
  })
}
const enc = encodeURIComponent
const keysOf = <K extends string>(defs: Record<K, TabDef>) => Object.keys(defs) as K[]

// what the server sends: a superuser on MySQL (every tab), and a MariaDB account without the
// privileges for accounts, the binary log and replication, with no configuration storage
const MYSQL = {
  server: keysOf(SERVER_TABS),
  database: keysOf(DB_TABS),
  table: keysOf(TABLE_TABS),
}
const MARIADB = {
  server: MYSQL.server.filter((k) => !['rights', 'binlog', 'replication'].includes(k)),
  database: MYSQL.database.filter(
    (k) => !['privileges', 'tracking', 'designer', 'central_columns'].includes(k),
  ),
  table: MYSQL.table.filter((k) => !['privileges', 'tracking'].includes(k)),
}
const NAMES = [
  ['shop', 'orders'],
  ['a b', 'ü/t'],
  ['100%', 'a?b#c'],
] as const
const PAGES = [
  '',
  'structure',
  'structure/',
  'sql',
  'status/monitor',
  'preferences/features',
  'relation',
  'zoom-search',
  'nope',
]

const Anchor: TabLinkComponent = ({ href, className, children, ...rest }) => (
  <a href={href} className={className} {...rest}>
    {children}
  </a>
)

describe('tab bars from the registry', () => {
  for (const [flavour, keys] of [
    ['MySQL', MYSQL],
    ['MariaDB', MARIADB],
  ] as const) {
    it(`${flavour}: the same items as the tables gave, for every page`, () => {
      for (const page of PAGES) {
        const srv = '/s/3'
        expect(tabItems('server', keys.server, refHref(scopeRef(3)), `${srv}/${page}`)).toEqual(
          formerItems(SERVER_TABS, keys.server, srv, `${srv}/${page}`),
        )
        for (const [db, table] of NAMES) {
          const dbBase = `/s/3/db/${enc(db)}`
          expect(tabItems('database', keys.database, refHref(scopeRef(3, db)), `${dbBase}/${page}`)).toEqual(
            formerItems(DB_TABS, keys.database, dbBase, `${dbBase}/${page}`),
          )
          const tblBase = `${dbBase}/t/${enc(table)}`
          expect(
            tabItems(
              'table',
              keys.table,
              refHref(scopeRef(3, db, '', table)),
              `${tblBase}/${page}`,
              TABLE_TAB_SEARCH,
            ),
          ).toEqual(
            formerItems(TABLE_TABS, keys.table, tblBase, `${tblBase}/${page}`, {
              browse: '?pos=0',
              export: '?single_table=true',
            }),
          )
        }
      }
    })

    it(`${flavour}: the rendered bars`, () => {
      const html = [
        tabItems('server', keys.server, '/s/1', '/s/1/sql'),
        tabItems('database', keys.database, '/s/1/db/shop', '/s/1/db/shop/structure'),
        tabItems(
          'table',
          keys.table,
          '/s/1/db/shop/t/orders',
          '/s/1/db/shop/t/orders/browse',
          TABLE_TAB_SEARCH,
        ),
      ].map((items) => renderToStaticMarkup(<TabBar ariaLabel="menu" link={Anchor} items={items} />))
      expect(html.join('\n')).toMatchSnapshot()
    })
  }

  it('leaves out a key without a page and keeps the order the server sent', () => {
    const items = tabItems(
      'database',
      ['sql', 'from_a_newer_server', 'structure'],
      '/s/1/db/x',
      '/s/1/db/x/sql',
    )
    expect(items.map((i) => [i.key, i.active])).toEqual([
      ['sql', true],
      ['structure', false],
    ])
  })

  it('an engine adds tabs; a schema shows the pages of a database plus its own', () => {
    const sequences: TabDef = { text: 'Sequences', icon: 's_tbl', path: 'sequences' }
    expect(tabDef('schema', 'sequences')).toBeUndefined()
    registerTab('schema', 'sequences', sequences)
    registerTab('schema', 'sequences', { ...sequences })
    expect(() => registerTab('schema', 'sequences', { ...sequences, path: 'seq' })).toThrow(
      /already registered/,
    )
    expect(tabDef('database', 'sequences')).toBeUndefined()
    expect(tabDef('schema', 'structure')).toBe(DB_TABS.structure)
    const base = refHref(scopeRef(1, 'shop', 'public'))
    expect(
      tabItems('schema', ['structure', 'sql', 'sequences'], base, `${base}/sequences`).map((i) => [
        i.href,
        i.active,
      ]),
    ).toEqual([
      ['/s/1/db/shop/schema/public/structure', false],
      ['/s/1/db/shop/schema/public/sql', false],
      ['/s/1/db/shop/schema/public/sequences', true],
    ])
    const tbl = refHref(scopeRef(1, 'shop', 'public', 'orders'))
    expect(tabItems('table', ['browse'], tbl, `${tbl}/browse`, TABLE_TAB_SEARCH)[0]).toMatchObject({
      href: '/s/1/db/shop/schema/public/t/orders/browse?pos=0',
      active: true,
    })
  })
})
