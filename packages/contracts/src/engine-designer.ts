import { z } from 'zod'
import type { DesignerResponse } from './designer.ts'

/**
 * The engine-neutral API, fifth part: the Designer of a database of an engine-neutral server
 * (offered where the connection has `objects.foreignKey`). The canvas is the one of the MySQL pages, so the answers have
 * its shapes (./designer.ts): a table's `db` is its owner on the canvas, the schema where the
 * engine has schemas below a database and the database itself otherwise.
 *
 * Paths (below /api/servers/:s/databases/:db):
 *
 *   GET  designer?page=&schema=                  → EngineDesignerResponse
 *   GET  designer/pages                          → DesignerPagesResponse
 *   GET  designer/table?db=&table=               → DesignerTable[]
 *   GET  designer/names?owner=                   → { names }   owners, or the tables of one
 *   POST designer/save-page   DesignerSavePageRequest   → DesignerSavePageResponse
 *   POST designer/delete-page DesignerDeletePageRequest → { success }
 *   POST designer/setting     DesignerSettingRequest    → { success }
 *   POST designer/relation    EngineDesignerRelationRequest → EngineStatements
 *
 * Pages are kept by this application per server, login and database: in its local store when one
 * is configured (DataDir), in the session otherwise. A relation is a change of the engine's `ddl`
 * port: without `apply` the statements come back as a preview and nothing runs.
 */
export const EngineDesignerQuery = z.object({
  page: z.string().optional(),
  /** Only the tables of this schema; absent: of every schema of the database. */
  schema: z.string().optional(),
})
export type EngineDesignerQuery = z.output<typeof EngineDesignerQuery>

export const EngineDesignerNamesQuery = z.object({ owner: z.string().default('') })

const End = z.object({ owner: z.string().min(1), table: z.string().min(1), field: z.string().min(1) })

export const EngineDesignerRelationRequest = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('add'),
    apply: z.boolean().default(false),
    /** The referencing side. */
    source: End,
    /** The referenced side. */
    target: End,
    onDelete: z.string().max(40).optional(),
    onUpdate: z.string().max(40).optional(),
  }),
  z.object({
    action: z.literal('drop'),
    apply: z.boolean().default(false),
    owner: z.string().min(1),
    table: z.string().min(1),
    constraint: z.string().min(1),
  }),
])
export type EngineDesignerRelationRequest = z.output<typeof EngineDesignerRelationRequest>

export interface EngineDesignerResponse extends DesignerResponse {
  /** The words a new relation's ON DELETE and ON UPDATE take, the engine's default first; [] when it has none. */
  relationRules: string[]
  /** The engine can add and remove relations from the canvas. */
  relationsEditable: boolean
  /** Where pages are kept: the application's local store, or this session only. */
  pageStore: 'local' | 'session'
  /** More tables exist than the canvas was given (the first `limit` of each owner). */
  truncated: boolean
}
