import { z } from 'zod'
import { EngineOptionValues } from './engine-admin.ts'

/**
 * The engine-neutral API, fifth part: what belongs to the server as a whole (its accounts, its
 * storage locations) as one script (capability `export.globals`).
 *
 * Paths (below /api/servers/:s):
 *
 *   GET  transfer/globals/options                              → EngineOptionSpecs
 *   POST transfer/globals            EngineGlobalsRequest      → EngineGlobalsResponse
 *
 * The script is read in one transaction and nothing is changed. It is small next to a dump of
 * data (one statement or two per account), so it is answered whole.
 */
export const EngineGlobalsRequest = z.object({
  options: EngineOptionValues.optional(),
})
export type EngineGlobalsRequest = z.infer<typeof EngineGlobalsRequest>

export interface EngineGlobalsResponse {
  script: string
  /** What the script leaves out and why (password hashes the role may not read). */
  warnings: string[]
  filename: string
}
