import type { NavParams } from '@bettermyadmin/contracts'
import type { ObjectRef } from '@bettermyadmin/engine-api'
import { refFromPathname, refNames } from '../../lib/engine/ref.ts'

/**
 * Maps a phpMyAdmin route + parameters (as the navigation nodes carry them) onto the SPA URL that
 * replaces it (docs/reference/pma-route-map.md): `/database/*` → `/s/:s/db/:db/*`,
 * `/table/*` → `/s/:s/db/:db/t/:table/*`. The default tabs open the scope index routes.
 *
 * `schema` (a server whose engine has a schema level, docs/architecture/18-multi-engine.md) adds the
 * `/schema/:schema` segment after the database; MySQL never passes one.
 */
export function navHref(server: number, route: string, params: NavParams, schema?: string): string {
  const rest = new URLSearchParams()
  let db: string | undefined
  let table: string | undefined
  for (const [k, v] of Object.entries(params)) {
    if (v === null) continue
    if (k === 'db') db = String(v)
    else if (k === 'table') table = String(v)
    else rest.append(k, String(v))
  }
  const e = encodeURIComponent
  const srv = `/s/${server}`
  const dbBase =
    db === undefined
      ? srv
      : schema === undefined || schema === ''
        ? `${srv}/db/${e(db)}`
        : `${srv}/db/${e(db)}/schema/${e(schema)}`
  const tblBase = table === undefined ? `${dbBase}/table` : `${dbBase}/t/${e(table)}`
  let path: string
  if (route === '/' || route === '') path = srv
  else if (route === '/sql') {
    // Browse (`pos=0`): the table index route shows Browse
    if (table !== undefined && rest.get('pos') === '0') rest.delete('pos')
    path = table !== undefined ? `${tblBase}/` : db !== undefined ? `${dbBase}/sql` : `${srv}/sql`
  } else if (route.startsWith('/server/')) path = `${srv}/${route.slice('/server/'.length)}`
  else if (route === '/database/structure' && rest.size === 0) path = `${dbBase}/`
  else if (route.startsWith('/database/')) path = `${dbBase}/${route.slice('/database/'.length)}`
  // the table routes whose SPA page has another name: the database's "New" table, a table's "New"
  // column, and Insert (pma: /table/change, the NavigationTreeDefaultTabTable2 'insert' icon)
  else if (route === '/table/create') path = `${dbBase}/create-table`
  else if (route === '/table/add-field') path = `${tblBase}/structure/add`
  else if (route === '/table/change') path = `${tblBase}/${rest.has('where_clause') ? 'edit' : 'insert'}`
  // a column node (pma NodeColumn: change_column=1&field=x) opens the Change form, which takes `fields`
  else if (route === '/table/structure/change' && rest.has('field')) {
    rest.set('fields', rest.get('field') ?? '')
    rest.delete('field')
    rest.delete('change_column')
    path = `${tblBase}/structure/change`
  } else if (route.startsWith('/table/')) path = `${tblBase}/${route.slice('/table/'.length)}`
  else if (route === '/triggers') path = `${table !== undefined ? tblBase : dbBase}/triggers`
  // the Events page is /events (and /events/export) since phpMyAdmin 2b5b66989b
  else if (route === '/events') path = `${dbBase}/events`
  else if (route.startsWith('/view/')) path = `${dbBase}/view/${route.slice('/view/'.length)}`
  else path = `${srv}${route}`
  const qs = rest.toString()
  return qs === '' ? path : `${path}?${qs}`
}

/**
 * The page of a phpMyAdmin-style route for an object: the ref gives the server, database, schema and
 * table; `params` the rest of the query. `refNavHref(ref, '/table/structure')`.
 */
export function refNavHref(ref: ObjectRef, route: string, params: NavParams = {}): string {
  const { server, db, schema, table } = refNames(ref)
  return navHref(
    server,
    route,
    { ...(db !== '' ? { db } : {}), ...(table !== '' ? { table } : {}), ...params },
    schema,
  )
}

/**
 * The database and table of the main panel, read from the URL (`Current::$database` / `$table`).
 * `schema` is only read where the server has a schema level (`opts.schemas`), else it is ''.
 */
export function currentScope(
  pathname: string,
  opts: { schemas?: boolean } = {},
): { db: string; table: string; schema: string } {
  const at = refFromPathname(pathname, opts)
  if (at === null) return { db: '', table: '', schema: '' }
  const { db, table, schema } = refNames(at.ref)
  return { db, table, schema }
}
