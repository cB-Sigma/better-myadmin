import type {
  BookmarkResolveResponse,
  EngineCentralColumn,
  EngineCentralColumns,
  EngineCentralColumnsResult,
  EngineStoreOk,
  EngineTrackedTables,
  EngineTrackingPage,
  EngineTrackingReport,
  EngineTransformation,
  EngineTransformations,
} from '@bettermyadmin/contracts'
import type { ObjectRef } from '@bettermyadmin/engine-api'
import { call } from '../api.ts'
import { containerPath, nsPath } from './api.ts'

/**
 * What a server of the engine-neutral pages keeps in BetterMyAdmin's own store
 * (packages/contracts/src/engine-store.ts, docs/architecture/22-configuration-store.md): the
 * central list of columns, the transformations of a table's columns, and tracking.
 */

/** The database of a ref: the lists are a database's, whatever is below it. */
const dbPath = (ref: ObjectRef): string => nsPath({ server: ref.server, path: ref.path.slice(0, 1) })

export const storeApi = {
  centralColumns: (db: ObjectRef, q: { pos: number; limit: number; filter: string }) =>
    call<EngineCentralColumns>(
      'GET',
      `${dbPath(db)}/central-columns?pos=${q.pos}&limit=${q.limit}&filter=${encodeURIComponent(q.filter)}`,
    ),
  centralColumnAdd: (db: ObjectRef, column: EngineCentralColumn) =>
    call<EngineCentralColumnsResult>('POST', `${dbPath(db)}/central-columns`, { column }),
  centralColumnUpdate: (db: ObjectRef, original: string, column: EngineCentralColumn) =>
    call<EngineCentralColumnsResult>('POST', `${dbPath(db)}/central-columns/update`, { original, column }),
  centralColumnsDelete: (db: ObjectRef, names: readonly string[]) =>
    call<EngineCentralColumnsResult>('POST', `${dbPath(db)}/central-columns/delete`, { names }),
  /** Columns of a table go on the list as they are defined, or off it. */
  centralColumnsOf: (container: ObjectRef, action: 'add' | 'remove', columns: readonly string[]) =>
    call<EngineCentralColumnsResult>('POST', `${containerPath(container)}/central-columns`, {
      action,
      columns,
    }),

  transformations: (container: ObjectRef) =>
    call<EngineTransformations>('GET', `${containerPath(container)}/transformations`),
  transformationSave: (container: ObjectRef, column: string, t: Partial<EngineTransformation>) =>
    call<EngineStoreOk>('POST', `${containerPath(container)}/transformations`, { column, ...t }),

  tracking: (container: ObjectRef) => call<EngineTrackingPage>('GET', `${containerPath(container)}/tracking`),
  trackingCreate: (container: ObjectRef, what: { structure: boolean; data: boolean }) =>
    call<EngineStoreOk>('POST', `${containerPath(container)}/tracking/versions`, what),
  trackingToggle: (container: ObjectRef, version: number, active: boolean) =>
    call<EngineStoreOk>('POST', `${containerPath(container)}/tracking/toggle`, { version, active }),
  trackingDelete: (container: ObjectRef, version: number) =>
    call<EngineStoreOk>('POST', `${containerPath(container)}/tracking/versions/delete`, { version }),
  trackingReport: (
    container: ObjectRef,
    req: { version: number; kind: 'structure' | 'data' | 'both'; from: string; to: string; users: string },
  ) => call<EngineTrackingReport>('POST', `${containerPath(container)}/tracking/report`, req),
  trackingEntryDelete: (container: ObjectRef, version: number, id: number) =>
    call<EngineStoreOk>('POST', `${containerPath(container)}/tracking/entries/delete`, { version, id }),
  trackedTables: (db: ObjectRef) => call<EngineTrackedTables>('GET', `${dbPath(db)}/tracking`),

  /** The statement of a bookmark with its variables filled in; the page runs it. */
  bookmarkResolve: (server: number, id: number, variables: Record<string, string>) =>
    call<BookmarkResolveResponse>('POST', `/servers/${server}/bookmarks/${id}/resolve`, { variables }),
}
