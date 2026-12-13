import type { ConsoleSettings } from '@bettermyadmin/contracts'
import { useQuery } from '@tanstack/react-query'
import { useLocation, useRouter } from '@tanstack/react-router'
import { SquareTerminal, X } from 'lucide-react'
import { type MouseEvent as ReactMouseEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../../../lib/api'
import { engineInfoOf } from '../../../lib/engine/caps.ts'
import { queryLanguagesOf } from '../../../lib/engine/language.ts'
import { refFromPathname, refHref } from '../../../lib/engine/ref.ts'
import { t } from '../../../lib/i18n'
import { isMobileViewport, useIsMobile } from '../../../lib/mobile'
import { qk } from '../../../lib/queryKeys.ts'
import { OptionsCard } from '../../console/OptionsCard.tsx'
import { CONSOLE_DEFAULTS, normaliseMode, saveConsoleSetting } from '../../console/config.ts'
import { CONSOLE_TOGGLE_EVENT } from '../../shell/hotkeys/useShortcuts.tsx'
import { useServerScope } from '../../shell/scope.ts'
import { SqlEditor, userHasActed } from '../../sql/editor/SqlEditor'
import type { SqlEditorHandle } from '../../sql/editor/types'
import '../../sql/sql.css'
import { SQL_DRAFT_EVENT, SQL_RAN_EVENT, type SqlRan, sqlDraft } from '../admin/sql-draft.ts'
import { historyKey, loadHistory } from '../history.ts'
import {
  type EngineConsoleMessage,
  cleared,
  consoleNamespace,
  historyMessages,
  nthLast,
  withRan,
} from './consoleModel.ts'

const newId = () => `c${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`
const clock = (at: number) => {
  const d = new Date(at)
  return `${d.getHours()}:${d.getMinutes()}:${d.getSeconds()}`
}

/**
 * The console drawer at the bottom of every page of a server of the engine-neutral pages: the same
 * strip, options and keys as the console of the MySQL pages (`#pma_console`), in the query language
 * of the server. What is typed runs on the query page of the place the page is in — the script is
 * handed over to it, so its results, messages and errors show where every other script's do, and
 * its session rules are the page's. The list starts with the history this browser keeps of the
 * query page (per server and database) and follows what that page runs.
 *
 * Not here, because they belong to the configuration storage of the MySQL pages: bookmarks, the
 * debug list of statements, and the "current browsing query" line.
 */
export default function EngineConsole({ server }: { server: number }) {
  const remote = useQuery({ queryKey: qk.consoleConfig(server), queryFn: () => api.consoleConfig(server) })
  const scope = useServerScope(server)
  if (remote.data === undefined || scope.data === undefined) return null
  // an engine without a query language has no query page: nothing could be run
  if (scope.data.neutral === undefined || scope.data.neutral.languages.length === 0) return null
  return <Dock server={server} initial={{ ...CONSOLE_DEFAULTS, ...remote.data.settings }} />
}

function Dock({ server, initial }: { server: number; initial: ConsoleSettings }) {
  const scope = useServerScope(server)
  const language = queryLanguagesOf(scope.data)[0]
  const hasSchemas = engineInfoOf(scope.data).hasSchemas
  const router = useRouter()
  const { pathname } = useLocation()
  const ns = useMemo(
    () => consoleNamespace(refFromPathname(pathname, { schemas: hasSchemas })?.ref ?? { server, path: [] }),
    [pathname, hasSchemas, server],
  )
  const database = ns.path.find((s) => s.kind === 'database')?.name ?? ''
  const [settings, setSettings] = useState(initial)
  const mode0 = normaliseMode(initial.Mode)
  const [open, setOpen] = useState(mode0 === 'show' && !isMobileViewport())
  const [focusOnOpen, setFocusOnOpen] = useState(() => mode0 !== 'show' || !userHasActed())
  const [height, setHeight] = useState(Math.max(92, initial.Height))
  const [messages, setMessages] = useState<EngineConsoleMessage[]>([])
  const [card, setCard] = useState(false)
  const input = useRef<SqlEditorHandle>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const historyCount = useRef(0)
  const preserved = useRef('')
  const lastMessage = messages.at(-1)
  // biome-ignore lint/correctness/useExhaustiveDependencies: scrolls on these changes only
  useEffect(() => {
    const el = contentRef.current
    const list = el?.querySelector<HTMLElement>('.console_message_container')
    if (el != null && list != null) el.scrollTop = list.offsetHeight
  }, [messages.length, lastMessage?.state, open])

  const set = useCallback(
    <K extends keyof ConsoleSettings>(key: K, value: ConsoleSettings[K]) => {
      setSettings((s) => ({ ...s, [key]: value }))
      void saveConsoleSetting(server, key, value)
    },
    [server],
  )

  // the history of the database the page is in, re-read when the page moves to another
  useEffect(() => {
    const stored = loadHistory(historyKey(server, database === '' ? null : database))
    setMessages((list) => [
      ...historyMessages(stored, database, initial.StartHistory),
      ...list.filter((m) => !m.history),
    ])
  }, [server, database, initial.StartHistory])

  // what the query page ran: the line that waited for it, or a new one
  const expandNew = settings.AlwaysExpand
  useEffect(() => {
    const on = (e: Event) => {
      const ran = (e as CustomEvent<SqlRan>).detail
      if (ran.server !== server) return
      setMessages((list) =>
        withRan(
          list,
          { text: ran.text, database: ran.database ?? '', failed: ran.failed },
          { id: newId(), at: Date.now(), expanded: expandNew },
        ),
      )
    }
    window.addEventListener(SQL_RAN_EVENT, on)
    return () => window.removeEventListener(SQL_RAN_EVENT, on)
  }, [server, expandNew])

  const show = useCallback(
    (focus = false) => {
      setFocusOnOpen(true)
      setOpen(true)
      set('Mode', 'show')
      if (focus) setTimeout(() => input.current?.focus(), 0)
    },
    [set],
  )
  const collapse = useCallback(() => {
    setOpen(false)
    set('Mode', 'collapse')
    setCard(false)
  }, [set])
  const openRef = useRef(open)
  openRef.current = open
  const toggle = useCallback(() => {
    if (openRef.current) {
      openRef.current = false
      collapse()
    } else {
      openRef.current = true
      show(true)
    }
  }, [collapse, show])
  const toggleRef = useRef(toggle)
  toggleRef.current = toggle
  useEffect(() => {
    const onToggle = () => toggleRef.current()
    window.addEventListener(CONSOLE_TOGGLE_EVENT, onToggle)
    return () => window.removeEventListener(CONSOLE_TOGGLE_EVENT, onToggle)
  }, [])

  /** The script goes to the query page of the place the page is in, which runs it. */
  const execute = (text: string) => {
    if (!/[a-z]/i.test(text)) return
    setMessages((list) => [
      ...list,
      {
        id: newId(),
        text: text.trim(),
        database,
        state: 'pending',
        history: false,
        hidden: false,
        expanded: settings.AlwaysExpand,
        at: Date.now(),
      },
    ])
    input.current?.setValue('')
    historyCount.current = 0
    sqlDraft.set(text, { run: true })
    const target = `${refHref(ns)}/sql`
    // a query page that is open takes it; else the page opens and finds it
    if (router.state.location.pathname.replace(/\/+$/, '') === target)
      window.dispatchEvent(new CustomEvent(SQL_DRAFT_EVENT))
    else router.history.push(target)
  }

  const historyNavigate = (up: boolean): boolean => {
    const ed = input.current
    if (ed === null) return false
    let next: number
    let text: string | null
    if (up) {
      if (!ed.cursorOnFirstLine()) return false
      if (historyCount.current === 0) preserved.current = ed.getValue()
      next = historyCount.current + 1
      text = nthLast(messages, next)
    } else {
      if (!ed.cursorOnLastLine() || historyCount.current === 0) return false
      next = historyCount.current - 1
      text = next === 0 ? preserved.current : nthLast(messages, next)
    }
    if (text === null) return false
    historyCount.current = next
    ed.setValue(text)
    return true
  }
  const clearMessages = () => setMessages(cleared)
  const run = (fn: () => void) => () => {
    fn()
    return true
  }
  const executeInput = run(() => execute(input.current?.getValue() ?? ''))
  const keys = [
    ...(settings.EnterExecutes
      ? [
          { key: 'Enter', run: executeInput },
          { key: 'Shift-Enter', run: () => false },
        ]
      : [{ key: 'Ctrl-Enter', run: executeInput }]),
    { key: 'Ctrl-l', run: run(() => input.current?.setValue('')) },
    { key: 'Ctrl-u', run: run(clearMessages) },
    { key: 'ArrowUp', run: () => historyNavigate(true) },
    { key: 'ArrowDown', run: () => historyNavigate(false) },
  ]

  const onToolbarMouseDown = (e: ReactMouseEvent) => {
    if (!open || (e.target as HTMLElement).closest('button') !== null) return
    const startY = e.pageY
    const startH = height
    let h = startH
    const move = (ev: MouseEvent) => {
      if (ev.pageY < 35) return
      h = startH + (startY - ev.pageY)
      setHeight(Math.max(32, h))
    }
    const noSelect = (ev: Event) => ev.preventDefault()
    const up = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.removeEventListener('selectstart', noSelect)
      set('Height', Math.max(1, Math.round(h)))
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
    document.addEventListener('selectstart', noSelect)
  }

  const shownHeight = open ? Math.min(Math.max(92, height), window.innerHeight - 25) : undefined
  const fullScreen = useIsMobile() && open
  const tb = 'rounded px-2 py-0.5 hover:bg-nav-pointer'
  if (language === undefined) return null

  return (
    <div
      id="pma_console_container"
      className="pointer-events-none fixed inset-x-0 bottom-0 z-40 print:hidden"
    >
      <div
        id="pma_console"
        className="pointer-events-auto relative border-t border-border-strong bg-bg-elevated text-sm shadow"
        style={{ marginInlineStart: 'var(--bma-nav-offset, 0px)' }}
        data-engine-console=""
        {...(fullScreen ? { 'data-fullscreen': '' } : {})}
      >
        <div
          className={`toolbar group flex items-center gap-1 bg-bg-subtle px-2 py-1 ${open ? 'cursor-n-resize' : 'collapsed'}`}
          onMouseDown={onToolbarMouseDown}
          role="toolbar"
          aria-label={t('SQL Query Console')}
        >
          <button
            type="button"
            className={`console_switch flex items-center gap-1 ${tb}`}
            onClick={toggle}
            aria-expanded={open}
          >
            <SquareTerminal className="size-4" aria-hidden />
            <span>{t('Console')}</span>
          </button>
          <div className={`${open ? 'flex' : 'hidden group-hover:flex'} items-center gap-1`}>
            <button type="button" className={`clear ${tb}`} onClick={clearMessages}>
              {t('Clear')}
            </button>
            <button
              type="button"
              className={`history ${tb}`}
              onClick={() => {
                setMessages((list) => list.map((m) => ({ ...m, hidden: false })))
                if (!open) show()
              }}
            >
              {t('History')}
            </button>
            <button
              type="button"
              className={`options ${tb}`}
              onClick={() => {
                if (!open) show()
                setCard(true)
              }}
            >
              {t('Options')}
            </button>
          </div>
          {fullScreen && (
            <button
              type="button"
              className={`bma-console-close ${tb}`}
              onClick={toggle}
              aria-label={t('Close')}
            >
              <X className="size-5" aria-hidden />
            </button>
          )}
        </div>

        {open && (
          <div
            className="relative overflow-hidden"
            style={fullScreen ? undefined : { height: (shownHeight ?? 92) - 30 }}
          >
            <div
              ref={contentRef}
              className={`content h-full overflow-auto ${settings.DarkTheme ? 'console_dark_theme' : ''}`}
              onClick={(e) => {
                if (e.target === e.currentTarget) input.current?.focus()
              }}
              onKeyDown={() => {}}
            >
              <div className="console_message_container px-2 py-1" data-testid="console-messages">
                <div className="message welcome text-fg-subtle">
                  {settings.EnterExecutes
                    ? t('Press Enter to execute query')
                    : t('Press Ctrl+Enter to execute query')}
                </div>
                {messages.map((m) => (
                  <Message
                    key={m.id}
                    m={m}
                    onToggle={(expanded) =>
                      setMessages((list) => list.map((x) => (x.id === m.id ? { ...x, expanded } : x)))
                    }
                    onRequery={() => execute(m.text)}
                    onEdit={() => {
                      input.current?.setValue(m.text)
                      input.current?.focus()
                    }}
                  />
                ))}
              </div>
              <div className="query_input border-t border-border">
                <SqlEditor
                  handleRef={input}
                  autoFocus={focusOnOpen}
                  ariaLabel={t('SQL Query Console')}
                  initialValue=""
                  rows={2}
                  height={56}
                  codemirror
                  lint={null}
                  language={language.editor}
                  autocomplete={null}
                  keys={keys}
                  dark={settings.DarkTheme}
                  className="console_query_input rounded-none border-0"
                />
              </div>
            </div>
            {card && (
              <>
                <button
                  type="button"
                  aria-label={t('Close')}
                  className="mid_layer absolute inset-0 bg-black/15"
                  onClick={() => setCard(false)}
                />
                <div className="card absolute inset-y-0 right-0 left-[6%] overflow-auto border-l border-border bg-bg-elevated">
                  <OptionsCard
                    settings={settings}
                    set={set}
                    onClose={() => setCard(false)}
                    without={['CurrentQuery']}
                  />
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

function Message({
  m,
  onToggle,
  onRequery,
  onEdit,
}: {
  m: EngineConsoleMessage
  onToggle: (expanded: boolean) => void
  onRequery: () => void
  onEdit: () => void
}) {
  if (m.hidden) return null
  const reusable = m.history || m.state === 'successed'
  const action = 'action cursor-pointer text-accent hover:underline'
  return (
    <div
      className={`message group relative border-b border-border/50 py-0.5 ${m.expanded ? 'expanded' : 'collapsed'} ${m.history ? 'history' : ''} ${m.state ?? ''}`}
      data-msgid={m.id}
      data-state={m.state ?? 'history'}
    >
      <div
        className={`action_content flex flex-wrap gap-x-3 text-xs ${m.expanded ? '' : 'absolute bottom-full left-0 z-10 hidden rounded border border-border bg-bg-subtle px-2 group-hover:flex'}`}
      >
        <button type="button" className={action} onClick={() => onToggle(!m.expanded)}>
          {m.expanded ? t('Collapse') : t('Expand')}
        </button>
        {reusable && (
          <button type="button" className={action} onClick={onRequery}>
            {t('Requery')}
          </button>
        )}
        <button type="button" className={action} onClick={onEdit}>
          {t('Edit')}
        </button>
        {m.state === 'failed' && <span className="text failed text-error">{t('Query failed')}</span>}
        {reusable && m.database !== '' && (
          <span className="text targetdb">
            {t('Database')}: <span>{m.database}</span>
          </span>
        )}
        {m.state !== 'failed' && (
          <span className="text query_time">
            {t('Queried time')}: <span>{m.history ? new Date(m.at).toLocaleString() : clock(m.at)}</span>
          </span>
        )}
      </div>
      <div
        className={`flex gap-1 ${m.state === 'pending' ? 'opacity-50' : ''} ${m.state === 'failed' ? 'text-error' : ''}`}
      >
        <span aria-hidden>{m.state === 'failed' ? '=' : '>'}</span>
        <code
          className={`query min-w-0 ${m.expanded ? 'whitespace-pre-wrap' : 'truncate whitespace-nowrap'}`}
        >
          {m.text}
        </code>
      </div>
    </div>
  )
}
