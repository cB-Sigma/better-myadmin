import { PmaIcon, iconParts, useUiSettings } from '@bettermyadmin/ui'
import { Link } from '@tanstack/react-router'
import type { MouseEvent, ReactNode } from 'react'
import { useConfig } from '../../lib/config.ts'
import { kindIcon, kindSingular } from '../../lib/engine/kinds.ts'
import { t } from '../../lib/i18n'
import { useIsMobile } from '../../lib/mobile'
import { useNeutralCrumb } from './neutralCrumb.ts'
import { useDatabaseScope, useServerScope, useTableScope } from './scope.ts'
import { defaultDatabasePath, defaultServerPath, defaultTablePath } from './tabs.ts'

/**
 * `nav#server-breadcrumb`: Server › Database (+ “db comment”) › Table/View (+ “table comment”).
 * Icons and the "Server:" / "Database:" / "Table:" / "View:" prefixes follow TabsMode. Clicking
 * the bar (not a link) scrolls the page to the top unless Ctrl/Meta is held.
 * pma: src/Menu.php::getBreadcrumbs, templates/menu/main.twig, functions.ts::breadcrumbScrollToTop
 */
export function Breadcrumb({
  server,
  db,
  table,
  schema = '',
  onScrollTop,
}: {
  server: number
  db: string
  table: string
  /** The schema, on a server whose engine has a schema level (a crumb between database and table). */
  schema?: string
  onScrollTop: () => void
}) {
  const cfg = useConfig()
  const { TabsMode } = useUiSettings()
  const parts = iconParts(TabsMode)
  const scope = useServerScope(server)
  const dbScope = useDatabaseScope(server, db)
  const tblScope = useTableScope(server, db, table, schema === '' ? undefined : schema)
  const isView = tblScope.data?.isView === true
  // a server of the engine-neutral pages says what kind the object is; null on every other server
  const crumb = useNeutralCrumb(server, db, schema, table)
  const enc = encodeURIComponent
  const srvPath = defaultServerPath(cfg.DefaultTabServer)

  const onBarClick = (e: MouseEvent<HTMLElement>) => {
    if ((e.target as HTMLElement).closest('a') !== null) return
    if (e.ctrlKey || e.metaKey) return
    onScrollTop()
  }

  const name = scope.data?.name ?? ''
  const serverHref: string = `/s/${server}${srvPath === '' ? '' : `/${srvPath}`}`
  const dbHref: string = `/s/${server}/db/${enc(db)}/${defaultDatabasePath(cfg.DefaultTabDatabase)}`
  const schemaHref: string = `/s/${server}/db/${enc(db)}/schema/${enc(schema)}/`
  const tableHref: string =
    schema === ''
      ? `/s/${server}/db/${enc(db)}/t/${enc(table)}/${defaultTablePath(cfg.DefaultTabTable)}`
      : `${schemaHref}t/${enc(table)}/`
  const comment =
    crumb !== null
      ? crumb.comment
      : table !== ''
        ? (tblScope.data?.comment ?? '')
        : db !== ''
          ? (dbScope.data?.comment ?? '')
          : ''
  // the kind word of a neutral container that is neither a table nor a view ("Materialized view:")
  const kindPrefix =
    crumb === null || crumb.kind === 'table'
      ? t('Table:')
      : crumb.kind === 'view'
        ? t('View:')
        : `${kindSingular(crumb.kind)}:`

  // phones: one line (styles/mobile-shell.css); the "Server:" / "Database:" prefixes stay for screen
  // readers when an icon already says it
  const mobile = useIsMobile()
  const prefix = (text: string): ReactNode =>
    mobile && parts.icon ? <span className="sr-only">{text}</span> : text

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: mouse convenience; the scroll-to-top icon is the keyboard path
    <nav
      id="server-breadcrumb"
      aria-label="breadcrumb"
      onClick={onBarClick}
      className="breadcrumb-navbar min-w-0"
    >
      <ol className="flex min-w-0 flex-wrap items-center gap-x-1 text-[13px]">
        <li className="breadcrumb-item inline-flex items-center gap-1">
          {parts.icon && <PmaIcon name="s_host" />}
          <Link to={serverHref} data-raw-text={name} draggable={false}>
            {parts.text && prefix(`${t('Server:')} `)}
            {name}
          </Link>
        </li>
        {db !== '' && (
          <li className="breadcrumb-item inline-flex items-center gap-1">
            <span aria-hidden className="breadcrumb-divider px-1">
              »
            </span>
            {parts.icon && <PmaIcon name="s_db" />}
            <Link to={dbHref} data-raw-text={db} draggable={false}>
              {parts.text && prefix(`${t('Database:')} `)}
              {db}
            </Link>
          </li>
        )}
        {db !== '' && schema !== '' && (
          <li className="breadcrumb-item inline-flex items-center gap-1">
            <span aria-hidden className="breadcrumb-divider px-1">
              »
            </span>
            {parts.icon && <PmaIcon name="b_props" />}
            <Link to={schemaHref} data-raw-text={schema} draggable={false}>
              {/* i18n-new: breadcrumb prefix of the schema level of an engine that has one */}
              {parts.text && prefix(`${t('Schema:')} `)}
              {schema}
            </Link>
          </li>
        )}
        {db !== '' && table !== '' && (
          <li className="breadcrumb-item inline-flex items-center gap-1">
            <span aria-hidden className="breadcrumb-divider px-1">
              »
            </span>
            {parts.icon && (
              <PmaIcon name={crumb !== null ? kindIcon(crumb.kind) : isView ? 'b_views' : 's_tbl'} />
            )}
            <Link
              to={tableHref}
              search={{ pos: 0 } as never}
              data-raw-text={table}
              data-kind={crumb?.kind}
              draggable={false}
            >
              {parts.text && prefix(`${crumb !== null ? kindPrefix : isView ? t('View:') : t('Table:')} `)}
              {table}
            </Link>
          </li>
        )}
        {crumb !== null && crumb.href !== null && (
          <li className="breadcrumb-item inline-flex min-w-0 items-center gap-1">
            <span aria-hidden className="breadcrumb-divider px-1">
              »
            </span>
            {parts.icon && <PmaIcon name={kindIcon(crumb.kind)} />}
            <Link
              to={crumb.href as never}
              data-raw-text={crumb.name}
              data-kind={crumb.kind}
              draggable={false}
              className="min-w-0 truncate"
            >
              {parts.text && prefix(`${kindPrefix} `)}
              {crumb.name}
            </Link>
          </li>
        )}
        {comment !== '' && (
          <span className="breadcrumb-comment ps-2 font-bold italic" draggable={false}>
            “{comment}”
          </span>
        )}
      </ol>
    </nav>
  )
}
