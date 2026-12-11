import { z } from 'zod'
import { EngineOptionValues } from './engine-admin.ts'
import type { EngineNativeQuery } from './engine.ts'
import { RefPath } from './engine.ts'

/**
 * The engine-neutral API, fourth part: comparing two namespaces (capability `structure.compare`)
 * and the actions of the replication page.
 *
 * Paths (below /api/servers/:s):
 *
 *   GET  compare/options                                                   → EngineOptionSpecs
 *   POST compare                                  EngineCompareRequest     → EngineCompareResponse
 *   GET  [db]replication/actions                                           → EngineReplicationActionKinds
 *   POST [db]replication/actions/preview          EngineReplicationActionRequest → EngineStatements
 *   POST [db]replication/actions/apply            EngineReplicationActionRequest → EngineStatements
 *
 * A comparison answers with the statements that would make the target (a database or a schema of
 * this server) hold what the source holds. The source may be on another configured server of the
 * same engine that the session is logged in to. Nothing is run: the statements are for the SQL
 * page of the target, or for the routes that apply a script.
 */
export const EngineCompareRequest = z.object({
  source: z.object({
    /** Index of the source's server; absent: the server of the path. */
    server: z.number().int().min(1).max(10_000).optional(),
    path: RefPath.min(1).max(2),
  }),
  target: RefPath.min(1).max(2),
  options: EngineOptionValues.optional(),
})
export type EngineCompareRequest = z.infer<typeof EngineCompareRequest>

export interface EngineCompareStatement {
  query: EngineNativeQuery
  /** What running it costs, in the engine's classes: 'metadata', 'scan', 'rewrite', 'long-lock', 'destructive', 'non-transactional'. */
  safety: string[]
  note: string
  object: string
}
export interface EngineCompareResponse {
  differences: { object: string; change: 'create' | 'alter' | 'drop' }[]
  statements: EngineCompareStatement[]
  warnings: string[]
  refused: string[]
}

export const EngineReplicationActionRequest = z.object({
  kind: z.string().min(1).max(64),
  action: z.string().min(1).max(64),
  name: z.string().min(1).max(256).optional(),
  values: EngineOptionValues.default({}),
})
export type EngineReplicationActionRequest = z.infer<typeof EngineReplicationActionRequest>

/** `ReplicationActionKind[]` of packages/engine-api. */
export interface EngineReplicationActionKinds {
  kinds: {
    kind: string
    label: string
    actions: { id: string; label: string; destructive?: boolean; properties: unknown[] }[]
  }[]
}
