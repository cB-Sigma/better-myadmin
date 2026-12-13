import type { ObjectRef } from '@bettermyadmin/engine-api'
import { Button, Input, NativeCheckbox, showMessage } from '@bettermyadmin/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api } from '../../../lib/api'
import { useConfig } from '../../../lib/config'
import { storeApi } from '../../../lib/engine/store.ts'
import { t } from '../../../lib/i18n'
import { qk } from '../../../lib/queryKeys.ts'
import { type BookmarkEntry, bookmarks as bookmarkApi, useBookmarks } from '../../bookmarks/provider'
import { type BookmarkAction, BookmarkedQuery } from '../../sql/BookmarkedQuery'
import { errorParts } from '../common.tsx'

/**
 * Bookmarks on the query page of a server of the engine-neutral pages (pma: the SQL tab's
 * "Bookmark this SQL query" and "Bookmarked SQL query"): the same cards as on a MySQL server.
 * A bookmark is the user's, or shared with everyone of this server; it is kept in BetterMyAdmin's
 * own store (in the session without one). Submit puts the statement, with its variables filled
 * in, through the page's own run.
 */
export function ConsoleBookmarks({
  ns,
  text,
  onShow,
  onRun,
}: {
  ns: ObjectRef
  /** What the editor holds now. */
  text: () => string
  /** "View only": the statement goes into the editor. */
  onShow: (query: string) => void
  /** "Submit": the statement is run. */
  onRun: (query: string) => void
}) {
  const server = ns.server
  const db = ns.path.find((p) => p.kind === 'database')?.name ?? ''
  const list = useBookmarks(server, db)
  const allowShared = useConfig().AllowSharedBookmarks
  const [label, setLabel] = useState('')
  const [shared, setShared] = useState(false)
  const [replace, setReplace] = useState(false)
  const [busy, setBusy] = useState(false)
  if (!list.enabled) return null
  const add = async () => {
    const sql = text().trim()
    if (label.trim() === '' || sql === '') return
    setBusy(true)
    try {
      const r = await bookmarkApi.create(server, { label: label.trim(), db, sql, shared, replace })
      showMessage(r.message, null, r.ok ? 'success' : 'error')
      if (r.ok) setLabel('')
    } finally {
      setBusy(false)
      void list.refetch()
    }
  }
  const go = async (b: BookmarkEntry, action: BookmarkAction, variables: Record<number, string>) => {
    try {
      if (action === 'delete') {
        const r = await bookmarkApi.remove(server, b.id)
        showMessage(r.message !== '' ? r.message : t('The bookmark has been deleted.'), null, 'success')
        void list.refetch()
        return
      }
      const r = await storeApi.bookmarkResolve(
        server,
        b.id,
        Object.fromEntries(Object.entries(variables).map(([k, v]) => [String(k), v])),
      )
      if (action === 'view') onShow(r.bookmark.query)
      else {
        onShow(r.query)
        onRun(r.query)
      }
    } catch (e) {
      showMessage(errorParts(e).message, null, 'error')
    }
  }
  return (
    <div className="space-y-3" data-testid="engine-bookmarks">
      <form
        className="flex flex-wrap items-center gap-3 text-[13px]"
        onSubmit={(e) => {
          e.preventDefault()
          void add()
        }}
      >
        <label htmlFor="engine_bkm_label">{t('Bookmark this SQL query:')}</label>
        <Input
          id="engine_bkm_label"
          className="w-48"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          data-testid="engine-bookmark-label"
        />
        {label.length > 0 && allowShared === true && (
          <label className="flex items-center gap-1" htmlFor="engine_bkm_shared">
            <NativeCheckbox
              id="engine_bkm_shared"
              checked={shared}
              onChange={(e) => setShared(e.target.checked)}
            />
            {t('Let every user access this bookmark')}
          </label>
        )}
        {label.length > 0 && (
          <label className="flex items-center gap-1" htmlFor="engine_bkm_replace">
            <NativeCheckbox
              id="engine_bkm_replace"
              checked={replace}
              onChange={(e) => setReplace(e.target.checked)}
            />
            {t('Replace existing bookmark of same name')}
          </label>
        )}
        <Button
          type="submit"
          size="sm"
          disabled={busy || label.trim() === ''}
          data-testid="engine-bookmark-save"
        >
          {/* i18n-new: saves the statement of the query page as a bookmark */}
          {t('Save bookmark')}
        </Button>
      </form>
      {list.bookmarks.length > 0 && (
        <BookmarkedQuery bookmarks={list.bookmarks} onGo={(b, a, v) => void go(b, a, v)} />
      )}
    </div>
  )
}

/**
 * The query history the server keeps for the user (pma: the console's History with
 * `QueryHistoryDB`): what this person ran on the query pages of this server, from any browser.
 * Shown where the directive is on; the list of this browser is beside it either way.
 */
export function ServerHistory({ server, onPick }: { server: number; onPick: (text: string) => void }) {
  const [open, setOpen] = useState(false)
  const qc = useQueryClient()
  const q = useQuery({
    queryKey: qk.storeSqlHistory(server),
    queryFn: () => api.sqlHistory(server),
    staleTime: 0,
  })
  if (q.data === undefined || !q.data.queryHistoryDB) return null
  const entries = q.data.history === false ? [] : q.data.history
  return (
    <details
      className="rounded-(--radius) border border-border text-[13px]"
      open={open}
      onToggle={(e) => {
        setOpen(e.currentTarget.open)
        if (e.currentTarget.open) void qc.invalidateQueries({ queryKey: qk.storeSqlHistory(server) })
      }}
      data-testid="engine-server-history"
    >
      <summary className="cursor-pointer select-none px-3 py-1.5 text-fg-muted">
        {/* i18n-new: heading of the list of queries the server keeps for the user (QueryHistoryDB), with their number */}
        {t('History kept on the server')} ({entries.length})
      </summary>
      {open && (
        <ul className="max-h-64 divide-y divide-border overflow-y-auto border-border border-t">
          {entries.map((e, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the same statement can be in the history twice
            <li key={i}>
              <button
                type="button"
                className="flex w-full items-baseline gap-3 px-3 py-1.5 text-start hover:bg-hover focus-visible:bg-hover"
                onClick={() => onPick(e.sqlquery)}
                data-testid="engine-server-history-entry"
              >
                {e.timevalue !== undefined && (
                  <span className="shrink-0 whitespace-nowrap text-fg-muted text-xs tabular-nums">
                    {e.timevalue}
                  </span>
                )}
                {e.db !== '' && <span className="shrink-0 text-fg-muted text-xs">{e.db}</span>}
                <span className="min-w-0 flex-1 truncate font-mono text-xs">
                  {e.sqlquery.replace(/\s+/g, ' ')}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </details>
  )
}
