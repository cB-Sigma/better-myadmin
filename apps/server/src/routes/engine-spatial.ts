import { EngineSpatialDisplayRequest, type EngineSpatialDisplayResponse } from '@bettermyadmin/contracts'
import type { Context, Hono, MiddlewareHandler } from 'hono'
import { namespaceOf, withEngine } from '../engines/http.ts'
import { parseJson } from '../http/validate.ts'
import type { ServerEnv } from './server.ts'

/**
 * Spatial values prepared for a map (packages/contracts/src/engine-spatial.ts). The values travel
 * as parameters of one reading statement; the route writes nothing.
 */

type Ctx = Context<ServerEnv>
type Neutral = (handler: (c: Ctx) => Promise<Response>) => MiddlewareHandler<ServerEnv>

export function registerSpatialRoutes(routes: Hono<ServerEnv>, neutral: Neutral): void {
  routes.post(
    '/databases/:db/spatial/display',
    neutral(async (c) => {
      const req = await parseJson(c, EngineSpatialDisplayRequest)
      const { scope, ref } = namespaceOf(c)
      const body = await withEngine(c, scope, async (ctx): Promise<EngineSpatialDisplayResponse> => {
        ctx.need('types.spatial')
        const items = await ctx.port('spatial').display(ctx.session, ref, req.values)
        return { items: items.map((i) => ({ ...i, notes: [...i.notes] })) }
      })
      return c.json(body)
    }),
  )
}
