import {
  EngineGlobalsRequest,
  type EngineGlobalsResponse,
  type EngineOptionSpecs,
} from '@bettermyadmin/contracts'
import type { Context, Hono, MiddlewareHandler } from 'hono'
import { unsupported, withEngine } from '../engines/http.ts'
import { parseJson } from '../http/validate.ts'
import type { ServerEnv } from './server.ts'

/**
 * What belongs to the server as a whole, as one script (packages/contracts/src/engine-globals.ts).
 * It is read with the login of the session and nothing is changed.
 */

type Ctx = Context<ServerEnv>
type Neutral = (handler: (c: Ctx) => Promise<Response>) => MiddlewareHandler<ServerEnv>

/** A file name out of the server's name: what a file system takes everywhere. */
const fileStem = (name: string): string => name.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '')

export function registerGlobalsRoutes(routes: Hono<ServerEnv>, neutral: Neutral): void {
  routes.get(
    '/transfer/globals/options',
    neutral((c) =>
      withEngine(c, { level: 'server' }, async (ctx): Promise<EngineOptionSpecs> => {
        ctx.need('export.globals')
        const port = ctx.port('nativeDump')
        if (port.globalsOptions === undefined) throw unsupported(c, 'export.globals')
        return { options: port.globalsOptions(ctx.session) }
      }).then((body) => c.json(body)),
    ),
  )

  routes.post(
    '/transfer/globals',
    neutral(async (c) => {
      const req = await parseJson(c, EngineGlobalsRequest)
      const server = c.get('deps').engines.configured(c.get('serverIndex'))
      const body = await withEngine(c, { level: 'server' }, async (ctx): Promise<EngineGlobalsResponse> => {
        ctx.need('export.globals')
        const port = ctx.port('nativeDump')
        if (port.exportGlobals === undefined) throw unsupported(c, 'export.globals')
        const got = await port.exportGlobals(ctx.session, req.options ?? {})
        const stem = fileStem(server.verbose !== '' ? server.verbose : server.host)
        return {
          script: got.script,
          warnings: [...got.warnings],
          filename: `${stem === '' ? 'server' : stem}-roles-and-tablespaces.sql`,
        }
      })
      return c.json(body)
    }),
  )
}
