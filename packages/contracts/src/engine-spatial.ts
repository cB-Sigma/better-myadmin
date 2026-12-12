import { SPATIAL_NOTES } from '@bettermyadmin/engine-api'
import { z } from 'zod'

/**
 * The engine-neutral API, spatial values (capability `types.spatial`).
 *
 * Path (below /api/servers/:s):
 *
 *   POST databases/:db/spatial/display     EngineSpatialDisplayRequest → EngineSpatialDisplayResponse
 *
 * The request carries values of `geometry` columns as the cells of a result carry them; the answer
 * holds, in the same order, what a flat map draws: two-dimensional text with straight segments, in
 * WGS 84, web Mercator or plain coordinates, and what was done to get there. Nothing stored changes.
 */
export const MAX_SPATIAL_DISPLAY_VALUES = 2000

export const EngineSpatialDisplayRequest = z.object({
  values: z.array(z.string().max(16_000_000).nullable()).max(MAX_SPATIAL_DISPLAY_VALUES),
})
export type EngineSpatialDisplayRequest = z.infer<typeof EngineSpatialDisplayRequest>

export const EngineSpatialDisplayItem = z.object({
  wkt: z.string().nullable(),
  srid: z.number().int(),
  storedSrid: z.number().int(),
  type: z.string().nullable(),
  notes: z.array(z.enum(SPATIAL_NOTES)),
})
export type EngineSpatialDisplayItem = z.infer<typeof EngineSpatialDisplayItem>

export interface EngineSpatialDisplayResponse {
  items: EngineSpatialDisplayItem[]
}
