import {
  EngineFavoriteRequest,
  EngineFavoritesRequest,
  EngineMark,
  type EngineMarks,
} from '@bettermyadmin/contracts'
import type { ObjectRef } from '@bettermyadmin/engine-api'
import type { Context, Hono, MiddlewareHandler } from 'hono'
import { parse, parseJson } from '../http/validate.ts'
import { localStore } from '../metadata/service.ts'
import type { ServerEnv } from './server.ts'

type Ctx = Context<ServerEnv>
type Neutral = (handler: (c: Ctx) => Promise<Response>) => MiddlewareHandler<ServerEnv>
type List = 'recent' | 'favorite'

/**
 * The key of the lists in the local store. Its tables hold the lists of the MySQL pages under the
 * login name, in another shape, so the neutral lists of the same login get a name no login has.
 */
const storeUser = (user: string): string => `\u0001engine\u0001${user}`

const same = (a: EngineMark, b: EngineMark): boolean =>
  a.path.length === b.path.length &&
  a.path.every((s, i) => s.kind === b.path[i]?.kind && s.name === b.path[i]?.name)

/** What was stored, as far as it still has the shape of a list. */
function marks(stored: unknown): EngineMark[] {
  if (!Array.isArray(stored)) return []
  const out: EngineMark[] = []
  for (const item of stored) {
    try {
      out.push(parse(EngineMark, item))
    } catch {
      // an entry of another shape is not a mark
    }
  }
  return out
}

/**
 * Recently opened and favourite objects of the engine-neutral pages. Nothing of it is the engine's:
 * the lists are kept by this application per server and login, in the local store when one is
 * configured (DataDir) and in the session otherwise.
 */
export function registerMarkRoutes(
  routes: Hono<ServerEnv>,
  neutral: Neutral,
  refOf: (c: Ctx, path: readonly { kind: string; name: string }[] | undefined) => ObjectRef,
): void {
  const backend = (c: Ctx, list: List) =>
    localStore(c.get('deps').cfg)?.driver(c.get('serverIndex'))[list] ?? null

  async function read(c: Ctx, list: List): Promise<EngineMark[]> {
    const store = backend(c, list)
    if (store === null) return marks(c.get('session').engineMarks?.[String(c.get('serverIndex'))]?.[list])
    const text = await store.read(storeUser(c.get('creds').user))
    if (text === null) return []
    try {
      return marks(JSON.parse(text))
    } catch {
      return []
    }
  }

  async function write(c: Ctx, list: List, items: EngineMark[]): Promise<void> {
    const store = backend(c, list)
    if (store !== null) {
      await store.write(storeUser(c.get('creds').user), JSON.stringify(items))
      return
    }
    const session = c.get('session')
    session.engineMarks ??= {}
    const s = String(c.get('serverIndex'))
    const mine = session.engineMarks[s] ?? { recent: [], favorite: [] }
    mine[list] = items
    session.engineMarks[s] = mine
  }

  const limits = (c: Ctx) => {
    const { cfg } = c.get('deps')
    return { recent: cfg.NumRecentTables, favorites: cfg.NumFavoriteTables }
  }

  async function body(c: Ctx): Promise<EngineMarks> {
    const max = limits(c)
    return {
      recent: max.recent === 0 ? [] : (await read(c, 'recent')).slice(0, max.recent),
      favorites: max.favorites === 0 ? [] : await read(c, 'favorite'),
      limits: max,
      persistent: backend(c, 'recent') !== null,
    }
  }

  /** A mark of the request, its reference in the shape of the server's engine. */
  function checked<T extends EngineMark>(c: Ctx, mark: T): T {
    refOf(c, mark.path)
    return mark
  }

  /** GET marks: both lists. */
  routes.get(
    '/marks',
    neutral(async (c) => c.json(await body(c))),
  )

  /** POST marks/recent: an object was opened; it moves to the head of the list. */
  routes.post(
    '/marks/recent',
    neutral(async (c) => {
      const mark = checked(c, await parseJson(c, EngineMark, {}))
      const max = limits(c).recent
      if (max > 0) {
        const list = (await read(c, 'recent')).filter((m) => !same(m, mark))
        await write(c, 'recent', [mark, ...list].slice(0, max))
      }
      return c.json(await body(c))
    }),
  )

  /** DELETE marks/recent: the list is emptied. */
  routes.delete(
    '/marks/recent',
    neutral(async (c) => {
      await write(c, 'recent', [])
      return c.json(await body(c))
    }),
  )

  /** POST marks/favorites: one object is marked or unmarked. A full list refuses another. */
  routes.post(
    '/marks/favorites',
    neutral(async (c) => {
      const { on, ...mark } = checked(c, await parseJson(c, EngineFavoriteRequest, {}))
      const max = limits(c).favorites
      const list = (await read(c, 'favorite')).filter((m) => !same(m, mark))
      if (on && max > 0 && list.length < max) list.push(mark)
      await write(c, 'favorite', list)
      return c.json(await body(c))
    }),
  )

  /** PUT marks/favorites: the whole list, as the person ordered it. */
  routes.put(
    '/marks/favorites',
    neutral(async (c) => {
      const req = await parseJson(c, EngineFavoritesRequest, {})
      const list: EngineMark[] = []
      for (const mark of req.favorites) if (!list.some((m) => same(m, checked(c, mark)))) list.push(mark)
      await write(c, 'favorite', list.slice(0, limits(c).favorites))
      return c.json(await body(c))
    }),
  )
}
