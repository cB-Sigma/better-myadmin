import {
  type EngineNormalizeDependencies,
  type EngineNormalizeFacts,
  EngineNormalizeRequest,
  EngineRefRequest,
  type EngineStatements,
} from '@bettermyadmin/contracts'
import type { ObjectRef } from '@bettermyadmin/engine-api'
import type { NormalizationPort, NormalizationStep } from '@bettermyadmin/engine-api/server'
import type { Context, Hono, MiddlewareHandler } from 'hono'
import { namespaceOf, withEngine } from '../engines/http.ts'
import { parseJson } from '../http/validate.ts'
import { statements } from './engine-admin.ts'
import type { ServerEnv } from './server.ts'

/**
 * The normalization wizard on an engine with the normalization port (capability
 * `structure.normalize`):
 *
 *   POST [db]objects/normalize/facts          the primary key of the table
 *   POST [db]objects/normalize/dependencies   2NF: the fields a part of the key decides
 *   POST [db]objects/normalize/preview        the statements of a step, run nothing
 *   POST [db]objects/normalize                runs a step, all or nothing
 *
 * pma: src/Controllers/Normalization/**
 */

type Ctx = Context<ServerEnv>
type Neutral = (handler: (c: Ctx) => Promise<Response>) => MiddlewareHandler<ServerEnv>

export function registerNormalizeRoutes(
  routes: Hono<ServerEnv>,
  neutral: Neutral,
  refOf: (c: Ctx, path: readonly { kind: string; name: string }[] | undefined) => ObjectRef,
): void {
  const guarded = async <T>(
    c: Ctx,
    fn: (port: NormalizationPort, session: Parameters<NormalizationPort['apply']>[0]) => Promise<T>,
  ) =>
    c.json(
      (await withEngine(c, namespaceOf(c).scope, async (ctx) => {
        ctx.need('structure.normalize')
        return fn(ctx.port('normalization'), ctx.session)
      })) as object,
    )

  for (const ns of ['', '/databases/:db']) {
    routes.post(
      `${ns}/objects/normalize/facts`,
      neutral(async (c) => {
        const ref = refOf(c, (await parseJson(c, EngineRefRequest)).ref)
        return guarded(
          c,
          async (port, s): Promise<EngineNormalizeFacts> => ({
            primaryKey: await port.primaryKey(s, ref),
          }),
        )
      }),
    )
    routes.post(
      `${ns}/objects/normalize/dependencies`,
      neutral(async (c) => {
        const ref = refOf(c, (await parseJson(c, EngineRefRequest)).ref)
        return guarded(
          c,
          async (port, s): Promise<EngineNormalizeDependencies> => ({
            dependencies: (await port.partialDependencies(s, ref)).map((d) => ({
              determinant: [...d.determinant],
              dependents: [...d.dependents],
            })),
          }),
        )
      }),
    )
    for (const [path, apply] of [
      ['objects/normalize/preview', false],
      ['objects/normalize', true],
    ] as const) {
      routes.post(
        `${ns}/${path}`,
        neutral(async (c) => {
          const req = await parseJson(c, EngineNormalizeRequest)
          const step = { ...req.step, container: refOf(c, req.ref) } as NormalizationStep
          return guarded(
            c,
            async (port, s): Promise<EngineStatements> =>
              statements(apply ? await port.apply(s, step) : await port.script(s, step)),
          )
        }),
      )
    }
  }
}
