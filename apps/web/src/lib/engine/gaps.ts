import type {
  EngineCompareResponse,
  EngineGlobalsResponse,
  EngineReplicationActionKinds,
  EngineStatements,
} from '@bettermyadmin/contracts'
import type { ObjectRef, PropertySpec } from '@bettermyadmin/engine-api'
import { call } from '../api.ts'
import { type OptionValues, dbPrefix } from './admin.ts'

/**
 * Comparing two namespaces, the actions of the replication page and the script of what belongs to
 * the server as a whole (packages/contracts/src/engine-compare.ts, engine-globals.ts).
 */

export interface ReplicationActionSpec {
  id: string
  label: string
  destructive?: boolean
  properties: PropertySpec[]
}
export interface ReplicationActionKind {
  kind: string
  label: string
  actions: ReplicationActionSpec[]
}
export interface ReplicationActionBody {
  kind: string
  action: string
  name?: string
  values: OptionValues
}
export type CompareStatement = EngineCompareResponse['statements'][number]

export const gapsApi = {
  compareOptions: async (server: number) =>
    (await call<{ options: unknown[] }>('GET', `/servers/${server}/compare/options`))
      .options as PropertySpec[],
  /** What has to run on `target` for it to hold what `source` holds. Runs nothing. */
  compare: (target: ObjectRef, source: ObjectRef, options: OptionValues) =>
    call<EngineCompareResponse>('POST', `/servers/${target.server}/compare`, {
      source: { ...(source.server !== target.server ? { server: source.server } : {}), path: source.path },
      target: target.path,
      options,
    }),
  replicationActionKinds: async (scope: ObjectRef) =>
    (await call<EngineReplicationActionKinds>('GET', `${dbPrefix(scope)}/replication/actions`))
      .kinds as ReplicationActionKind[],
  replicationAction: (scope: ObjectRef, apply: boolean, body: ReplicationActionBody) =>
    call<EngineStatements>(
      'POST',
      `${dbPrefix(scope)}/replication/actions/${apply ? 'apply' : 'preview'}`,
      body,
    ),
  globalsOptions: async (server: number) =>
    (await call<{ options: unknown[] }>('GET', `/servers/${server}/transfer/globals/options`))
      .options as PropertySpec[],
  globals: (server: number, options: OptionValues) =>
    call<EngineGlobalsResponse>('POST', `/servers/${server}/transfer/globals`, { options }),
}
