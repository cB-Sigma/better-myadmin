import type { ObjectRef } from '@bettermyadmin/engine-api'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  PmaIcon,
} from '@bettermyadmin/ui'
import { Link } from '@tanstack/react-router'
import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { refHref } from '../../../lib/engine/ref.ts'
import { t } from '../../../lib/i18n'
import {
  type Shelf,
  type ShelfEntry,
  entryKey,
  entryLabel,
  entryRef,
  forgetTable,
  hasEntry,
  loadShelf,
  subscribeShelves,
  toggleFavorite,
  visitTable,
} from './recents.ts'

const NONE: ShelfEntry[] = []

/** A shelf of this browser, re-read when it changes here or in another page. */
export function useShelf(shelf: Shelf, server: number): ShelfEntry[] {
  const get = useCallback(() => loadShelf(shelf, server), [shelf, server])
  return useSyncExternalStore(subscribeShelves, get, () => NONE)
}

/**
 * The page of a table tells the shelves what became of it: one that opened goes to the front of
 * Recent, one the server no longer has leaves both lists (as phpMyAdmin forgets a recent table
 * that is gone).
 */
export function useTableVisit(pageRef: ObjectRef, state: 'pending' | 'found' | 'missing'): void {
  const key = `${pageRef.server}:${entryKey(pageRef.path)}`
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key stands for the reference
  useEffect(() => {
    if (state === 'found') visitTable(pageRef)
    else if (state === 'missing') forgetTable(pageRef)
  }, [key, state])
}

/** The star of a table in a list: adds it to Favorites or takes it out. */
export function FavoriteStar({ target }: { target: ObjectRef }) {
  const favorite = hasEntry(useShelf('favorite', target.server), target.path)
  const label = favorite ? t('Remove from Favorites') : t('Add to Favorites')
  return (
    <button
      type="button"
      className="favorite_table_anchor inline-flex items-center"
      title={label}
      aria-label={label}
      aria-pressed={favorite}
      onClick={() => toggleFavorite(target)}
      data-testid="engine-favorite"
    >
      <PmaIcon name={favorite ? 'b_favorite' : 'b_no_favorite'} />
    </button>
  )
}

/**
 * The Recent and Favorites lists above the tree of a server with the engine-neutral pages: the
 * same two buttons as phpMyAdmin's quick_warp.twig, fed from this browser's shelves. Nothing shows
 * until one of the lists has a table.
 */
export function EngineQuickWarp({ server }: { server: number }) {
  const recent = useShelf('recent', server)
  const favorite = useShelf('favorite', server)
  if (recent.length === 0 && favorite.length === 0) return null
  const link = (e: ShelfEntry) => (
    <Link to={`${refHref(entryRef(server, e))}/` as never} className="min-w-0 break-all">
      {entryLabel(e.path)}
    </Link>
  )
  return (
    <div className="my-3 mx-1 flex gap-1" id="recentFavoriteTablesWrapper" data-testid="engine-quick-warp">
      {recent.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="secondary" title={t('Recently visited tables')}>
              {t('Recent')}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent id="recentTableList">
            {recent.map((e) => (
              <DropdownMenuItem key={entryKey(e.path)} asChild>
                {link(e)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {favorite.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="secondary" title={t('Favorite tables')}>
              {t('Favorites')}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent id="favoriteTableList">
            {favorite.map((e) => (
              <DropdownMenuItem key={entryKey(e.path)} onSelect={(ev) => ev.preventDefault()}>
                <button
                  type="button"
                  className="favorite_table_anchor me-2"
                  title={t('Remove from Favorites')}
                  aria-label={t('Remove from Favorites')}
                  onClick={(ev) => {
                    ev.stopPropagation()
                    ev.preventDefault()
                    toggleFavorite(entryRef(server, e))
                  }}
                >
                  <PmaIcon name="b_favorite" />
                </button>
                {link(e)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )
}
