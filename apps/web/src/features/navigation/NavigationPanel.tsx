import type { NavBranchQuery, NavNode, NavSettings, ServerListEntry } from '@bettermyadmin/contracts'
import { Button, MessageBox, Modal, pmaDocUrl, showMessage } from '@bettermyadmin/ui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useLocation, useRouter } from '@tanstack/react-router'
import { clsx } from 'clsx'
import {
  BookOpen,
  BookText,
  ChevronsDownUp,
  Database,
  Home,
  Link as LinkIcon,
  LoaderCircle,
  LogOut,
  Menu,
  RefreshCw,
  Settings,
  Unlink,
  X,
} from 'lucide-react'
import {
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { api } from '../../lib/api'
import { scopeRef } from '../../lib/engine/ref.ts'
import { t } from '../../lib/i18n'
import { useIsMobile } from '../../lib/mobile'
import { qk } from '../../lib/queryKeys'
import { PageSettingsForm } from '../preferences/PageSettings.tsx'
import { useLogout } from '../shell/UserMenu'
import { useServerScope } from '../shell/scope.ts'
import { CreateViewDialog } from '../table/view/ViewForm'
import { NodeControls, QuickWarp } from './NavExtras'
import { NavTree, PagerRow } from './NavTree'
import { logoTarget } from './check-link.ts'
import { EngineQuickWarp } from './engine/EngineQuickWarp.tsx'
import { engineBadges, serverEngine } from './engine/servers.ts'
import { currentScope, navHref } from './links'
import { legacyRows } from './rows'
import { type NavFetchers, NavTreeStore } from './store'

export interface NavigationPanelProps {
  server: number
  /**
   * Extension point: the Recent / Favorites dropdowns (tree/quick_warp.twig) shown above the tree,
   * provided by the metadata layer.
   */
  quickWarp?: ReactNode
  /** Extension point: controls after a node's text (hide, show hidden items) from the metadata layer. */
  nodeControls?: (node: NavNode) => ReactNode
}

const WIDTH_KEY = 'bma.navigationWidth'
const DEFAULT_WIDTH = 240

function readWidth(fallback: number): number {
  try {
    const v = localStorage.getItem(WIDTH_KEY)
    if (v !== null && /^\d+$/.test(v)) return Number(v)
  } catch {
    // storage unavailable
  }
  return typeof window !== 'undefined' && window.innerWidth < 768 ? 0 : fallback
}

/** the width for the next first paint, and updateNavigationWidthConfig (the NavigationWidth preference) */
function saveWidth(width: number, server: number): void {
  try {
    localStorage.setItem(WIDTH_KEY, String(width))
  } catch {
    // storage unavailable
  }
  void api.navWidth(server, width).then((r) => {
    if (!r.success && r.message !== null) showMessage(r.message.text, false, 'error')
  })
}

// the generic tree of a non-MySQL server: a chunk of its own, never loaded for MySQL
const EngineTree = lazy(() => import('./engine/EngineTree.tsx').then((m) => ({ default: m.EngineTree })))

/**
 * The left navigation panel (pma: navigation/main.twig + navigation.ts): header links, server
 * selector, quick warp slot, tree controls and the virtualized tree, with a drag handle and a
 * collapser. The width is the NavigationWidth preference (/navigation/update-width), cached in
 * localStorage for the first paint.
 */
export function NavigationPanel({ server, quickWarp, nodeControls }: NavigationPanelProps) {
  const qc = useQueryClient()
  const auth = useQuery({ queryKey: qk.auth, queryFn: api.authState })
  const token = auth.data?.csrfToken ?? ''
  const fetchers = useMemo<NavFetchers>(
    () => ({
      tree: (q) =>
        qc.fetchQuery({
          queryKey: qk.navTree(server, q),
          queryFn: () => api.navTree(server, q),
          staleTime: 0,
        }),
      treeState: (req) => api.navTreeState(server, req),
      branch: (q) =>
        qc.fetchQuery({
          queryKey: qk.navBranch(server, q),
          queryFn: () => api.navBranch(server, q),
          staleTime: 30_000,
        }),
    }),
    [qc, server],
  )
  const store = useMemo(() => new NavTreeStore(server, fetchers, token), [server, fetchers, token])
  useSyncExternalStore(store.subscribe, store.getVersion)

  // the engine of the server: the phpMyAdmin-ported tree below serves MySQL; another engine gets
  // the generic tree (docs/architecture/18-multi-engine.md#object-addressing)
  const serverScope = useServerScope(server)
  const engine = serverEngine(auth.data?.servers, server, serverScope.data)
  const pma = engine.pmaPages

  const { pathname } = useLocation()
  const { db, table, schema } = currentScope(pathname, { schemas: engine.hasSchemas })
  const scope = useRef({ db, table })
  scope.current = { db, table }

  useEffect(() => {
    if (pma) void store.init(scope.current.db)
  }, [store, pma])

  // link with main panel: after every navigation of the main panel
  const loaded = store.root !== null
  const settings = store.root?.settings
  // ShowDatabasesNavigationAsTree = false: the legacy database select (NavigationTree::renderDbSelect)
  const legacy = settings !== undefined && !settings.ShowDatabasesNavigationAsTree
  const synced = store.synced || legacy
  useEffect(() => {
    if (loaded && synced) void store.showCurrent(db, table)
  }, [store, loaded, synced, db, table])
  const router = useRouter()
  const [syncHover, setSyncHover] = useState(false)
  // li.new_view a.ajax: "New" under Views opens the create view dialog over the page
  const [newViewDb, setNewViewDb] = useState<string | null>(null)
  const [width, setWidth] = useState(() => readWidth(DEFAULT_WIDTH))
  // phones: the panel is an off-canvas drawer over the page, its width preference untouched
  const mobile = useIsMobile()
  const drawer = useDrawer(mobile, pathname)
  const lastWidth = useRef(0)
  const appliedConfigWidth = useRef(false)
  useEffect(() => {
    // NavigationWidth (the user's preference, saved by /navigation/update-width) once the settings load
    if (settings === undefined || appliedConfigWidth.current) return
    appliedConfigWidth.current = true
    if (window.innerWidth >= 768) setWidth(settings.NavigationWidth)
  }, [settings])

  // the generic tree reloads in place: it reads its open levels again (they are cached under qk.nav)
  const [engineTreeRun, setEngineTreeRun] = useState(0)
  const reload = useCallback(async () => {
    qc.removeQueries({ queryKey: qk.nav(server), predicate: (q) => q.queryKey[3] !== 'reload-signal' })
    if (!pma) {
      setEngineTreeRun((n) => n + 1)
      return
    }
    await store.reload()
    if (store.synced) await store.showCurrent(scope.current.db, scope.current.table)
  }, [qc, server, store, pma])

  // Navigation.reload(): a page that invalidates the navigation queries (qk.nav / qk.srv, e.g. after
  // creating, renaming or dropping a database) reloads the tree. The tree loads outside the query
  // cache, so a signal query under qk.nav stands for it: invalidated, it refetches a new stamp.
  const signal = useQuery({
    queryKey: qk.navReloadSignal(server),
    queryFn: () => Date.now(),
    staleTime: Number.POSITIVE_INFINITY,
  })
  const firstSignal = useRef<number | null>(null)
  useEffect(() => {
    if (signal.data === undefined) return
    if (firstSignal.current === null) {
      firstSignal.current = signal.data
      return
    }
    if (signal.data === firstSignal.current) return
    firstSignal.current = signal.data
    void reload()
  }, [signal.data, reload])

  const prefetch = useCallback(
    (node: NavNode) => {
      const q: NavBranchQuery = { path: node.aPath, pos: store.pos }
      if (node.pagination?.position === 'pos2_nav') {
        q.pos2Name = node.pagination.name
        q.pos2Value = node.pagination.value
      }
      void qc.prefetchQuery({
        queryKey: qk.navBranch(server, q),
        queryFn: () => api.navBranch(server, q),
        staleTime: 30_000,
      })
    },
    [qc, server, store],
  )

  // ResizeHandler.panelResize: #pma_console starts after the panel and its resizer, so the console
  // never covers the end of the tree (--bma-nav-offset, read by Console.tsx)
  const panelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = panelRef.current
    if (el === null) return
    const root = document.documentElement
    const ro = new ResizeObserver(() => root.style.setProperty('--bma-nav-offset', `${el.offsetWidth}px`))
    ro.observe(el)
    return () => {
      ro.disconnect()
      root.style.removeProperty('--bma-nav-offset')
    }
  }, [])

  return (
    <div
      ref={panelRef}
      className={mobile ? 'bma-nav-drawer print:hidden' : 'relative flex shrink-0 print:hidden'}
      {...(mobile ? { 'data-open': drawer.open } : {})}
    >
      {mobile && drawer.open && (
        // biome-ignore lint/a11y/useKeyWithClickEvents: the backdrop is a pointer target; Escape and the toggle close it from the keyboard
        <div className="bma-nav-backdrop" aria-hidden onClick={drawer.close} />
      )}
      <aside
        id="pma_navigation"
        className="flex flex-col overflow-hidden border-r border-border bg-bg-subtle"
        aria-label={t('Navigation panel')}
        {...(mobile
          ? { inert: !drawer.open, ...drawer.asideHandlers }
          : { style: { width }, hidden: width === 0 })}
      >
        <NavHeader server={server} settings={settings} onReload={reload} pma={pma} />
        {settings !== undefined && auth.data !== undefined && (
          <ServerChoice server={server} settings={settings} servers={auth.data.servers} />
        )}
        {!pma && auth.data !== undefined && (
          <ServerChoice server={server} settings={ENGINE_NAV_SETTINGS} servers={auth.data.servers} />
        )}
        {quickWarp ?? (pma ? <QuickWarp server={server} /> : <EngineQuickWarp server={server} />)}
        {store.root?.controls === true && (
          // pma: #pma_navigation_sync shows, while hovered, the icon of what a click does
          <div id="navigation_controls" className="flex items-center gap-1 px-2 pb-1">
            <button
              type="button"
              id="pma_navigation_collapse"
              className="rounded p-1 text-fg-muted hover:bg-nav-pointer hover:text-fg"
              title={t('Collapse all')}
              onClick={() => store.collapseAll()}
            >
              <ChevronsDownUp className="size-4" aria-hidden />
              <span className="sr-only">{t('Collapse all')}</span>
            </button>
            <button
              type="button"
              id="pma_navigation_sync"
              className="rounded p-1 text-fg-muted hover:bg-nav-pointer hover:text-fg"
              title={store.synced ? t('Unlink from main panel') : t('Link with main panel')}
              aria-pressed={store.synced}
              onMouseEnter={() => setSyncHover(true)}
              onMouseLeave={() => setSyncHover(false)}
              onClick={() => store.setSynced(!store.synced)}
            >
              {store.synced !== syncHover ? (
                <LinkIcon className="size-4" aria-hidden />
              ) : (
                <Unlink className="size-4" aria-hidden />
              )}
              <span className="sr-only">
                {store.synced ? t('Unlink from main panel') : t('Link with main panel')}
              </span>
            </button>
          </div>
        )}
        {store.errors.length > 0 && (
          <MessageBox type="error" flush className="mx-2 mb-1">
            {[...new Set(store.errors)].map((e) => (
              <div key={e}>{e}</div>
            ))}
          </MessageBox>
        )}
        {store.rootError !== null && (
          <p className="mx-2 text-xs text-error" role="alert">
            {t('An error has occurred while loading the navigation display')}
          </p>
        )}
        {settings !== undefined && legacy && (
          <LegacyDbSelect
            server={server}
            store={store}
            db={db}
            mode={settings.TableNavigationLinksMode}
            onSelect={(href) => router.history.push(href)}
          />
        )}
        {!pma && (
          <Suspense fallback={null}>
            <EngineTree
              reloads={engineTreeRun}
              server={server}
              current={scopeRef(server, db, schema, table)}
            />
          </Suspense>
        )}
        {settings !== undefined && (
          <NavTree
            store={store}
            rows={legacy ? legacyRows(store.rows(), db).content : store.rows()}
            settings={settings}
            legacy={legacy}
            nodeControls={
              nodeControls ??
              ((node) => <NodeControls server={server} node={node} onChanged={() => void reload()} />)
            }
            onPrefetch={prefetch}
            onNewView={setNewViewDb}
          />
        )}
        {newViewDb !== null && (
          <CreateViewDialog
            server={server}
            db={newViewDb}
            sql=""
            onClose={() => setNewViewDb(null)}
            onDone={() => {
              // handleCreateViewModal: the dialog closes and the navigation reloads
              setNewViewDb(null)
              void reload()
            }}
          />
        )}
      </aside>
      {mobile ? (
        <button
          type="button"
          id="pma_navigation_collapser"
          className="bma-nav-toggle"
          title={drawer.open ? t('Hide panel') : t('Show panel')}
          aria-label={drawer.open ? t('Hide panel') : t('Show panel')}
          aria-expanded={drawer.open}
          aria-controls="pma_navigation"
          onClick={drawer.toggle}
        >
          {drawer.open ? <X className="size-5" aria-hidden /> : <Menu className="size-5" aria-hidden />}
        </button>
      ) : (
        <>
          <Resizer width={width} onResize={setWidth} onDone={(w) => saveWidth(w, server)} />
          <button
            type="button"
            id="pma_navigation_collapser"
            className="absolute top-1 z-10 flex h-5 w-4 items-center justify-center rounded border border-border bg-bg-subtle text-xs text-fg-muted hover:text-fg"
            style={{ left: Math.max(width - 18, 3) }}
            title={width === 0 ? t('Show panel') : t('Hide panel')}
            onClick={() => {
              // pma: ResizeHandler.collapse — toggles between 0 and the previous width (240 when unknown)
              const panelWidth = width === 0 && lastWidth.current === 0 ? DEFAULT_WIDTH : lastWidth.current
              lastWidth.current = width
              setWidth(panelWidth)
              saveWidth(panelWidth, server)
            }}
          >
            {width === 0 ? '→' : '←'}
          </button>
        </>
      )}
    </div>
  )
}

/**
 * The phone drawer: closed at first, toggled by the top bar's button, closed again by a navigation
 * (a link in the panel or any change of page), a tap on the backdrop, Escape or a swipe to the left.
 */
function useDrawer(mobile: boolean, pathname: string) {
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new page closes the drawer
  useEffect(() => {
    setOpen(false)
  }, [pathname, mobile])
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      // a dialog opened from the panel (settings, create view) handles its own Escape
      if (document.querySelector('[role="dialog"], [role="alertdialog"]') !== null) return
      setOpen(false)
      document.getElementById('pma_navigation_collapser')?.focus()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open])
  const touch = useRef<{ x: number; y: number } | null>(null)
  const asideHandlers = {
    onClick: (e: ReactMouseEvent) => {
      // the panel's links (the tree pushes its own history entries): the page shows, the drawer goes
      const a = (e.target as Element).closest('a[href]')
      if (a !== null && a.getAttribute('target') === null) setOpen(false)
    },
    onTouchStart: (e: ReactTouchEvent) => {
      const p = e.touches[0]
      touch.current = p === undefined || e.touches.length > 1 ? null : { x: p.clientX, y: p.clientY }
    },
    onTouchEnd: (e: ReactTouchEvent) => {
      const start = touch.current
      const p = e.changedTouches[0]
      touch.current = null
      if (start === null || p === undefined) return
      const dx = p.clientX - start.x
      if (dx < -60 && Math.abs(dx) > 2 * Math.abs(p.clientY - start.y)) setOpen(false)
    },
  }
  return { open, close, toggle: () => setOpen((o) => !o), asideHandlers }
}

/** pma: #pma_navigation_resizer + ResizeHandler.mousedown/mousemove/mouseup */
function Resizer({
  width,
  onResize,
  onDone,
}: { width: number; onResize: (w: number) => void; onDone: (w: number) => void }) {
  const clamp = (x: number) => {
    const max = window.innerWidth - 100
    return Math.max(0, Math.min(Math.round(x), max))
  }
  return (
    <div
      id="pma_navigation_resizer"
      role="separator"
      aria-orientation="vertical"
      aria-valuenow={width}
      aria-label={t('Navigation panel width')}
      tabIndex={0}
      className="w-[3px] shrink-0 cursor-col-resize bg-border hover:bg-accent"
      onPointerDown={(e) => {
        e.preventDefault()
        const target = e.currentTarget
        target.setPointerCapture(e.pointerId)
        let last = width
        const move = (ev: PointerEvent) => {
          last = clamp(ev.clientX)
          onResize(last)
        }
        const up = () => {
          target.removeEventListener('pointermove', move)
          target.removeEventListener('pointerup', up)
          onDone(last)
        }
        target.addEventListener('pointermove', move)
        target.addEventListener('pointerup', up)
      }}
      onKeyDown={(e) => {
        const step = e.key === 'ArrowLeft' ? -10 : e.key === 'ArrowRight' ? 10 : 0
        if (step === 0) return
        const w = clamp(width + step)
        onResize(w)
        onDone(w)
      }}
    />
  )
}

function NavHeader({
  server,
  settings,
  onReload,
  pma,
}: {
  server: number
  settings: NavSettings | undefined
  onReload: () => Promise<void>
  /** False on a server of the engine-neutral pages: no MySQL manual, no navigation settings. */
  pma: boolean
}) {
  // #pma_navigation_reload: the throbber shows until the tree is back (Navigation.reload's callback)
  const [reloading, setReloading] = useState(false)
  // the shell's logout: sessionStorage cleared, then LogoutURL, the partial-logout redirect to the
  // remaining server (LoginCookieDeleteAll = false) or the login page
  const logout = useLogout()
  const btn = 'rounded p-1 text-fg-muted hover:bg-nav-pointer hover:text-fg'
  const icon = 'size-4'
  const logoutText = settings?.authType === 'config' ? t('Empty session data') : t('Log out')
  const docsTitle = settings?.isMariaDb === true ? t('MariaDB Documentation') : t('MySQL Documentation')
  return (
    <div id="pma_navigation_header">
      {(settings?.NavigationDisplayLogo ?? true) && (
        <div id="pmalogo" className="flex items-center gap-2 px-3 py-3">
          <Logo server={server} settings={settings} />
        </div>
      )}
      <div id="navipanellinks" className="flex items-center gap-1 px-2 pb-2">
        <Link to="/s/$server" params={{ server }} className={btn} title={t('Home')}>
          <Home className={icon} aria-hidden />
          <span className="sr-only">{t('Home')}</span>
        </Link>
        <button
          type="button"
          className={clsx(btn, 'logout')}
          title={logoutText}
          onClick={() => logout.mutate()}
        >
          <LogOut className={icon} aria-hidden />
          <span className="sr-only">{logoutText}</span>
        </button>
        <a
          className={btn}
          href={pmaDocUrl('index')}
          target="_blank"
          rel="noopener noreferrer"
          title={t('phpMyAdmin documentation')}
        >
          <BookOpen className={icon} aria-hidden />
          <span className="sr-only">{t('phpMyAdmin documentation')}</span>
        </a>
        {pma && (
          <a
            className={btn}
            href={settings?.serverDocsUrl ?? 'https://dev.mysql.com/doc/refman/8.0/en/index.html'}
            target="_blank"
            rel="noopener noreferrer"
            title={docsTitle}
          >
            <BookText className={icon} aria-hidden />
            <span className="sr-only">{docsTitle}</span>
          </a>
        )}
        {pma && <NaviSettingsButton server={server} className={btn} iconClass={icon} />}
        <button
          type="button"
          id="pma_navigation_reload"
          className={btn}
          title={t('Reload navigation panel')}
          onClick={() => {
            setReloading(true)
            void onReload().finally(() => setReloading(false))
          }}
        >
          <RefreshCw className={icon} aria-hidden />
          <span className="sr-only">{t('Reload navigation panel')}</span>
        </button>
        {reloading && (
          <span className="throbber p-1" role="status" aria-label={t('Loading…')}>
            <LoaderCircle className={`${icon} animate-spin text-fg-muted`} aria-hidden />
          </span>
        )}
      </div>
    </div>
  )
}

/** pma: Navigation::getDisplay logo link (NavigationLogoLink / NavigationLogoLinkWindow) */
function Logo({ server, settings }: { server: number; settings: NavSettings | undefined }) {
  const inner = (
    <>
      <Database className="size-6 text-accent" aria-hidden />
      <span className="text-base font-semibold">BetterMyAdmin</span>
    </>
  )
  const target = logoTarget(
    settings?.NavigationLogoLink ?? 'index.php',
    settings?.NavigationLogoLinkWindow ?? 'main',
  )
  if (target.kind === 'none') return inner
  const win = target.newWindow ? { target: '_blank', rel: 'noopener noreferrer' } : {}
  // an internal link (index.php or relative) opens the home page of the SPA
  if (target.kind === 'home') {
    return (
      <Link
        to="/s/$server"
        params={{ server }}
        className="flex items-center gap-2 hover:no-underline"
        {...win}
      >
        {inner}
      </Link>
    )
  }
  return (
    <a href={target.href} className="flex items-center gap-2 hover:no-underline" {...win}>
      {inner}
    </a>
  )
}

/** The server selector of an engine without phpMyAdmin's navigation settings: shown, as a select. */
const ENGINE_NAV_SETTINGS = { NavigationDisplayServers: true, DisplayServersList: false }

/**
 * pma: Server\Select::render(true) — shown when NavigationDisplayServers and more than one server;
 * a list of links with DisplayServersList, otherwise a select.
 */
function ServerChoice({
  server,
  settings,
  servers,
}: {
  server: number
  settings: Pick<NavSettings, 'NavigationDisplayServers' | 'DisplayServersList'>
  servers: ServerListEntry[]
}) {
  const router = useRouter()
  if (!settings.NavigationDisplayServers || servers.length <= 1) return null
  // with servers of more than one engine each entry names its engine; one engine: nothing is added
  const badges = engineBadges(servers)
  const label = (s: ServerListEntry) => {
    const badge = badges.get(s.index)
    return badge === undefined ? s.label : `${s.label} (${badge})`
  }
  const go = (s: number) => router.history.push(`/s/${s}`)
  if (settings.DisplayServersList) {
    return (
      <div id="serverChoice" className="px-3 pb-2 text-[13px]">
        {t('Current server:')}
        <ul id="list_server" className="ml-3 list-disc">
          {servers.map((s) => (
            <li key={s.index}>
              {s.index === server ? (
                <strong>{label(s)}</strong>
              ) : (
                <Link to="/s/$server" params={{ server: s.index }}>
                  {label(s)}
                </Link>
              )}
            </li>
          ))}
        </ul>
      </div>
    )
  }
  return (
    <div id="serverChoice" className="flex flex-col gap-1 px-3 pb-2 text-[13px]">
      <label htmlFor="select_server">{t('Current server:')}</label>
      <select
        id="select_server"
        className="h-7 rounded border border-border bg-bg px-1"
        value={String(server)}
        onChange={(e) => {
          const v = Number(e.target.value)
          if (v > 0) go(v)
        }}
      >
        <option value="0">({t('Servers')}) ...</option>
        {servers.map((s) => (
          <option key={s.index} value={String(s.index)}>
            {label(s)}
          </option>
        ))}
      </select>
    </div>
  )
}

/**
 * The navigation gear: the Navi page settings (`#pma_navigation_settings`) in the "Page-related
 * settings" modal; hidden on the preferences pages (`disableNaviSettings`).
 * pma: src/Controllers/NavigationController.php (PageSettings::init('Navi', 'pma_navigation_settings')),
 *      resources/js/modules/page_settings.ts::showNaviSettings
 */
function NaviSettingsButton({
  server,
  className,
  iconClass,
}: { server: number; className: string; iconClass: string }) {
  const [open, setOpen] = useState(false)
  const submit = useRef<(() => Promise<boolean>) | null>(null)
  const { pathname } = useLocation()
  if (/\/preferences\//.test(pathname)) return null
  return (
    <>
      <button
        type="button"
        id="pma_navigation_settings_icon"
        className={className}
        title={t('Navigation panel settings')}
        onClick={() => setOpen(true)}
      >
        <Settings className={iconClass} aria-hidden />
        <span className="sr-only">{t('Navigation panel settings')}</span>
      </button>
      <Modal
        id="pageSettingsModal"
        title={t('Page-related settings')}
        open={open}
        onClose={() => setOpen(false)}
        footer={
          <>
            <Button
              id="pageSettingsModalApplyButton"
              onClick={async () => {
                if (submit.current === null || (await submit.current())) setOpen(false)
              }}
            >
              {t('Apply')}
            </Button>
            <Button id="pageSettingsModalCancelButton" onClick={() => setOpen(false)}>
              {t('Cancel')}
            </Button>
          </>
        }
      >
        <PageSettingsForm server={server} group="Navi" submit={submit} />
      </Modal>
    </>
  )
}

/**
 * pma: navigation/tree/database_select.twig — the list navigator of the databases and
 * `select#navi_db_select`, shown while a database is current (Navigation.selectCurrentDatabase);
 * a change loads the chosen database's DefaultTabDatabase (event-loader.ts change:#navi_db_select).
 */
function LegacyDbSelect({
  server,
  store,
  db,
  mode,
  onSelect,
}: {
  server: number
  store: NavTreeStore
  db: string
  mode: NavSettings['TableNavigationLinksMode']
  onSelect: (href: string) => void
}) {
  const { pager, options, current, content } = legacyRows(store.rows(), db, store.root?.dbSelect)
  return (
    <div id="pma_navigation_select_database" className="px-1 pb-1">
      {pager !== null && <PagerRow row={pager} store={store} mode={mode} />}
      <div id="pma_navigation_db_select" hidden={db === ''}>
        <select
          id="navi_db_select"
          name="db"
          aria-label={t('Databases')}
          className="h-7 w-full rounded border border-border bg-bg px-1 text-[13px]"
          value={current?.node.realName ?? ''}
          onChange={(e) => {
            const node = options.find((n) => n.realName === e.target.value)
            if (node?.link) onSelect(navHref(server, node.link.route, node.link.params))
          }}
        >
          {current === null && <option value="" />}
          {options.map((n) => (
            <option key={n.realName} value={n.realName} title={n.link?.title}>
              {n.realName}
            </option>
          ))}
        </select>
      </div>
      {current?.expanded === true && content.length === 0 && (
        <div className="px-1 text-[13px]">{t('No tables found in database.')}</div>
      )}
    </div>
  )
}
