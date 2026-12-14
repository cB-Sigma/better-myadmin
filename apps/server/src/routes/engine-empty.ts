import { EngineRefRequest, type EngineStatements } from '@bettermyadmin/contracts'
import type { ObjectRef } from '@bettermyadmin/engine-api'
import type { Context, Hono, MiddlewareHandler } from 'hono'
import { namespaceOf, unsupported, withEngine } from '../engines/http.ts'
import { withTrackedDdl } from '../engines/tracking.ts'
import { parseJson } from '../http/validate.ts'
import { statements } from './engine-admin.ts'
import type { ServerEnv } from './server.ts'

/**
 * Emptying a record container (`DdlPort.empty`, capability `structure.empty`): every record goes,
 * the container stays.
 *
 *   POST [db]objects/empty/preview   the statements, run nothing
 *   POST [db]objects/empty           runs them
 *
 * pma: src/Controllers/Table/EmptyTableController.php
 */

type Ctx = Context<ServerEnv>
type Neutral = (handler: (c: Ctx) => Promise<Response>) => MiddlewareHandler<ServerEnv>

export function registerEmptyRoutes(
  routes: Hono<ServerEnv>,
  neutral: Neutral,
  refOf: (c: Ctx, path: readonly { kind: string; name: string }[] | undefined) => ObjectRef,
): void {
  for (const ns of ['', '/databases/:db']) {
    for (const [path, apply] of [
      ['objects/empty/preview', false],
      ['objects/empty', true],
    ] as const) {
      routes.post(
        `${ns}/${path}`,
        neutral(async (c) => {
          const ref = refOf(c, (await parseJson(c, EngineRefRequest)).ref)
          const body: EngineStatements = await withEngine(c, namespaceOf(c).scope, async (ctx) => {
            ctx.need('structure.empty')
            const port = ctx.port('ddl')
            const { emptyScript, empty } = port
            if (emptyScript === undefined || empty === undefined) throw unsupported(c, 'structure.empty')
            const plan = () => emptyScript.call(port, ctx.session, ref)
            return statements(
              apply
                ? await withTrackedDdl(c, ctx, plan, () => empty.call(port, ctx.session, ref))
                : await plan(),
            )
          })
          return c.json(body)
        }),
      )
    }
  }
}
