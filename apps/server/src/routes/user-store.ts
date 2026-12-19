import { serverDefaults } from '@bettermyadmin/config'
import {
  BookmarkCreateRequest,
  BookmarkResolveRequest,
  ConsoleBookmarkAddRequest,
  PrefsOptionRequest,
  PrefsSaveRequest,
  type UiMessage,
} from '@bettermyadmin/contracts'
import { sprintf } from '@bettermyadmin/i18n'
import { applyVariables, arrayRead, getUserFormFields } from '@bettermyadmin/metadata'
import { type Context, Hono } from 'hono'
import { NotFoundError } from '../http/errors.ts'
import { parseJson } from '../http/validate.ts'
import { defaultOfPath, withMeta } from '../metadata/service.ts'
import type { ServerEnv } from './server.ts'

/**
 * What a person keeps on a server whatever its engine: bookmarks, the query history and the
 * preferences. On a MySQL-family server they are in the phpMyAdmin configuration storage when it
 * has the table, on every other one in the local store (metadata/service.ts picks); the routes
 * are the same, so they are mounted before the routers of the MySQL page services
 * (docs/architecture/22-configuration-store.md).
 */
export const userStoreRoutes = new Hono<ServerEnv>()

/**
 * A message through the request's catalogue: `text` (and `detail`) are phpMyAdmin msgids, filled with
 * `args` like `sprintf(__(…), …)`; texts that are not msgids (MySQL errors) come back unchanged.
 */
export const msg = (
  c: Context<ServerEnv>,
  type: UiMessage['type'],
  msgid: string,
  detail?: string,
  args: string[] = [],
): UiMessage => {
  const tr = c.get('tr')
  const t = args.length > 0 ? sprintf(tr.gettext(msgid), ...args) : tr.gettext(msgid)
  return detail === undefined || detail === ''
    ? { type, text: t }
    : { type, text: t, detail: tr.gettext(detail) }
}

/** A message built by packages/metadata (English text, msgid + args when interpolated). */
export const pkgMsg = (
  c: Context<ServerEnv>,
  m: {
    type: UiMessage['type']
    text: string
    detail?: string | undefined
    msgid?: string | undefined
    args?: string[] | undefined
  },
): UiMessage => msg(c, m.type, m.msgid ?? m.text, m.detail, m.args ?? [])

// ---------------------------------------------------------------------------------------------
// Bookmarks
// ---------------------------------------------------------------------------------------------

/** GET /api/servers/:s/bookmarks?db= — pma: SqlQueryForm (getList(user, db)) */
userStoreRoutes.get('/bookmarks', (c) => {
  const db = c.req.query('db')
  return withMeta(c, { db: db ?? '' }, async (m) => {
    const repo = (await m.meta()).bookmarks()
    return c.json({
      available: repo.available,
      allowSharedBookmarks: m.cfg.AllowSharedBookmarks,
      bookmarks: await repo.getList(m.user, db === undefined ? false : db),
    })
  })
})

/** POST /api/servers/:s/bookmarks — pma: SqlController::addBookmark, Sql::storeTheQueryAsBookmark (bkm_replace) */
userStoreRoutes.post('/bookmarks', async (c) => {
  const req = await parseJson(c, BookmarkCreateRequest, {})
  return withMeta(c, { db: req.db }, async (m) => {
    const repo = (await m.meta()).bookmarks()
    let ok: boolean
    if (req.replace) {
      await repo.storeTheQueryAsBookmark(req.db, m.user, req.query, req.label, true, req.shared)
      ok = repo.createBookmark(req.query, req.label, m.user, req.db, req.shared) !== false
    } else {
      const b = repo.createBookmark(req.query, req.label, m.user, req.db, req.shared)
      ok = b !== false && (await repo.save(b))
    }
    return c.json(
      ok
        ? {
            success: true,
            message: msg(c, 'success', 'Bookmark %s has been created.', undefined, [req.label]),
          }
        : { success: false, message: msg(c, 'error', 'Bookmark not created!') },
      ok ? 200 : 400,
    )
  })
})

/** GET /api/servers/:s/bookmarks/:id — pma: ImportController action_bookmark=1 ("Showing bookmark") */
userStoreRoutes.get('/bookmarks/:id{[0-9]+}', (c) =>
  withMeta(c, {}, async (m) => {
    const b = await (await m.meta()).bookmarks().get(m.user, Number(c.req.param('id')))
    // i18n-new: API error (phpMyAdmin has no JSON API)
    if (b === null) throw new NotFoundError(c.get('tr').gettext('Bookmark not found.'))
    return c.json({ bookmark: b, message: msg(c, 'success', 'Showing bookmark') })
  }),
)

/** POST /api/servers/:s/bookmarks/:id/delete — pma: ImportController action_bookmark=2 */
userStoreRoutes.post('/bookmarks/:id{[0-9]+}/delete', (c) =>
  withMeta(c, {}, async (m) => {
    const repo = (await m.meta()).bookmarks()
    const b = await repo.get(m.user, Number(c.req.param('id')))
    // i18n-new: API error (phpMyAdmin has no JSON API)
    if (b === null) throw new NotFoundError(c.get('tr').gettext('Bookmark not found.'))
    await repo.delete(b.id)
    return c.json({ success: true, message: msg(c, 'success', 'The bookmark has been deleted.') })
  }),
)

/**
 * POST /api/servers/:s/bookmarks/:id/resolve: the statement of a bookmark with its variables
 * filled in (Bookmark::applyVariables), for a page that runs it itself (the query page of a
 * server of the engine-neutral pages; the MySQL pages have `…/run`).
 */
userStoreRoutes.post('/bookmarks/:id{[0-9]+}/resolve', async (c) => {
  const req = await parseJson(c, BookmarkResolveRequest, {})
  return withMeta(c, {}, async (m) => {
    const b = await (await m.meta()).bookmarks().get(m.user, Number(c.req.param('id')))
    // i18n-new: API error (phpMyAdmin has no JSON API)
    if (b === null) throw new NotFoundError(c.get('tr').gettext('Bookmark not found.'))
    return c.json({
      bookmark: b,
      query: req.variables !== undefined ? applyVariables(b.query, req.variables) : b.query,
    })
  })
})

/** GET /api/servers/:s/console/bookmarks — pma: Console::getBookmarkContent (/console/bookmark/refresh) */
userStoreRoutes.get('/console/bookmarks', (c) =>
  withMeta(c, {}, async (m) => {
    const repo = (await m.meta()).bookmarks()
    const bookmarks = await repo.getList(m.user)
    return c.json({
      available: repo.available,
      // Console::getBookmarkContent's welcome line, in the request language
      welcomeMessage: !repo.available
        ? ''
        : bookmarks.length > 0
          ? sprintf(
              c
                .get('tr')
                .ngettext(
                  'Showing %1$d bookmark (both private and shared)',
                  'Showing %1$d bookmarks (both private and shared)',
                  bookmarks.length,
                ),
              bookmarks.length,
            )
          : c.get('tr').gettext('No bookmarks'),
      bookmarks,
    })
  }),
)

/** POST /api/servers/:s/console/bookmarks — pma: Console\Bookmark\AddController */
userStoreRoutes.post('/console/bookmarks', async (c) => {
  const req = await parseJson(c, ConsoleBookmarkAddRequest, {})
  return withMeta(c, { db: req.db }, async (m) => {
    const repo = (await m.meta()).bookmarks()
    const b = repo.createBookmark(req.bookmark_query, req.label, m.user, req.db, req.shared)
    if (b === false || !(await repo.save(b))) return c.json({ message: c.get('tr').gettext('Failed') })
    return c.json({
      message: c.get('tr').gettext('Succeeded'),
      data: {
        bkm_database: req.db,
        bkm_user: m.user,
        bkm_sql_query: req.bookmark_query,
        bkm_label: req.label,
      },
      isShared: req.shared,
    })
  })
})

// ---------------------------------------------------------------------------------------------
// SQL history
// ---------------------------------------------------------------------------------------------

/** GET /api/servers/:s/sql/history — pma: History::getHistory (console) */
userStoreRoutes.get('/sql/history', (c) =>
  withMeta(c, {}, async (m) => {
    const settings = await m.settings()
    return c.json({
      history: await (await m.meta()).history().getHistory(m.user),
      queryHistoryDB: settings.QueryHistoryDB,
    })
  }),
)

// ---------------------------------------------------------------------------------------------
// User preferences (storage only)
// ---------------------------------------------------------------------------------------------

/** Stored key of a form path: `Servers/1/only_db` is stored as `Server/only_db`. */
const storedKey = (path: string) => path.replace(/^Servers\/1\//, 'Server/')

/** GET /api/servers/:s/prefs — pma: UserPreferences::load + apply, with the source of each value */
userStoreRoutes.get('/prefs', (c) =>
  withMeta(c, {}, async (m) => {
    const prefs = await (await m.meta()).userPreferences().load()
    const disallow = new Set(m.cfg.UserprefsDisallow)
    const paths = [
      ...new Set([
        ...getUserFormFields(m.cfg.UserprefsDeveloperTab).filter((p) => !p.startsWith(':')),
        'ThemeDefault',
      ]),
    ]
    const sDefaults = serverDefaults()
    const values: Record<
      string,
      {
        value: unknown
        default: unknown
        config: unknown
        source: 'default' | 'config' | 'user'
        disallowed: boolean
      }
    > = {}
    for (const path of paths) {
      const isServer = path.startsWith('Servers/1/')
      const sub = path.slice('Servers/1/'.length)
      const def = isServer ? arrayRead(sub, sDefaults) : defaultOfPath(path)
      const config = isServer ? arrayRead(sub, m.server) : arrayRead(path, m.cfg)
      const key = storedKey(path)
      const disallowed = disallow.has(path) || disallow.has(key)
      const stored = prefs.config_data[key]
      let source: 'default' | 'config' | 'user' =
        JSON.stringify(config) === JSON.stringify(def) ? 'default' : 'config'
      let value = config
      if (stored !== undefined && !disallowed) {
        source = 'user'
        value = stored
      }
      values[path] = { value, default: def, config, source, disallowed }
    }
    return c.json({ storage: prefs.type, mtime: prefs.mtime, configData: prefs.config_data, values })
  }),
)

/** POST /api/servers/:s/prefs — replace the stored map (UserPreferences::save, keeps `2fa`) */
userStoreRoutes.post('/prefs', async (c) => {
  const req = await parseJson(c, PrefsSaveRequest, {})
  return withMeta(c, {}, async (m) => {
    const r = await (await m.meta()).userPreferences().save(req.configData)
    return r === true
      ? c.json({ success: true, message: null })
      : c.json({ success: false, message: pkgMsg(c, r) }, 500)
  })
})

/** POST /api/servers/:s/prefs/option — one value (UserPreferencesHandler::setUserValue → persistOption) */
userStoreRoutes.post('/prefs/option', async (c) => {
  const req = await parseJson(c, PrefsOptionRequest, {})
  return withMeta(c, {}, async (m) => {
    const def = 'default' in req ? req.default : defaultOfPath(req.path)
    const r = await (await m.meta()).userPreferences().persistOption(req.path, req.value, def)
    return r === true
      ? c.json({ success: true, message: null })
      : c.json({ success: false, message: pkgMsg(c, r) }, 500)
  })
})

/** POST /api/servers/:s/prefs/reset — pma: Preferences\ManageController (submit_clear → save([])) */
userStoreRoutes.post('/prefs/reset', (c) =>
  withMeta(c, {}, async (m) => {
    const r = await (await m.meta()).userPreferences().save({})
    return r === true
      ? c.json({ success: true, message: msg(c, 'success', 'Configuration has been saved.') })
      : c.json({ success: false, message: pkgMsg(c, r) }, 500)
  }),
)

// ---------------------------------------------------------------------------------------------
// Navigation width (pma: /navigation/update-width)
// ---------------------------------------------------------------------------------------------

/**
 * PHP's is_numeric() of a string: a decimal number with optional exponent and white space around.
 * The digits are `\d+(\.\d*)?|\.\d+`, which a number matches one way only (`\d+\.?\d*` took quadratic
 * time on a long run of digits followed by something else).
 */
export const isNumericText = (s: string): boolean =>
  /^\s*[+-]?(\d+(?:\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/.test(s)

/** POST /api/servers/:s/navigation/width — UpdateNavWidthConfigController: the NavigationWidth preference */
userStoreRoutes.post('/navigation/width', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { value?: unknown } | null
  const raw = body?.value
  // is_numeric($value) && $value >= 0, then (int)
  const n =
    typeof raw === 'number' ? raw : typeof raw === 'string' && isNumericText(raw) ? Number(raw) : Number.NaN
  if (Number.isNaN(n) || n < 0) {
    return c.json({ success: false, message: msg(c, 'error', 'Unexpected parameter value.') })
  }
  return withMeta(c, {}, async (m) => {
    const r = await (await m.meta())
      .userPreferences()
      .persistOption('NavigationWidth', Math.trunc(n), defaultOfPath('NavigationWidth'))
    return r === true
      ? c.json({ success: true, message: null })
      : c.json({ success: false, message: pkgMsg(c, r) })
  })
})
