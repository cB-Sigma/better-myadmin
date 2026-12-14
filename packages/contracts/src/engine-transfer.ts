import type { EngineError } from '@bettermyadmin/engine-api'
import { z } from 'zod'
import { EngineOptionValues } from './engine-admin.ts'
import { EngineNativeQuery, RefPath } from './engine.ts'

/**
 * The engine-neutral API, third part: export and import in the engine's own formats (capabilities
 * `export.nativeDump`, `export.bulk`, `import.nativeDump`, `import.bulk`).
 *
 * Nothing is held in memory on the way: an export is registered and then downloaded as a stream, an
 * import reads the request body as it arrives and answers with a stream of events.
 *
 * Paths (below /api/servers/:s):
 *
 *   GET  databases/:db/transfer/options                                       → EngineTransferOptions
 *   POST databases/:db/export                            EngineExportRequest  → EngineExportTicket
 *   GET  transfer/download/:id                                                → the file (attachment)
 *   POST databases/:db/import?…                          EngineImportQuery, body: the script
 *                                                                             → EngineImportEvent per line
 *   POST databases/:db/schemas/:schema/<kind>s/:name/import?…
 *                                                        EngineBulkImportQuery, body: the file
 *                                                                             → EngineBulkImportResponse
 *
 * The body of an import is the file itself (any content type but a form), read up to
 * `MaxUploadSize`; a gzip file is recognised by its first bytes and read through, up to
 * `MaxDecompressedSize`. Pasted SQL is sent the same way. Closing the request cancels: the
 * statement that runs is stopped and, in one transaction, everything is rolled back.
 * `ExecTimeLimit` ends an import or an export that runs longer.
 */

export const EngineCompression = z.enum(['none', 'gzip', 'zip'])
export type EngineCompression = z.infer<typeof EngineCompression>

/**
 * The name of the downloaded file without its extension: strftime sequences (`%Y-%m-%d`) and
 * `@SERVER@`, `@DATABASE@`, `@TABLE@`, as the MySQL export's templates.
 */
const FilenameTemplate = z.string().min(1).max(255)

const common = {
  compression: EngineCompression.default('none'),
  filename: FilenameTemplate.optional(),
}

export const EngineExportRequest = z.discriminatedUnion('kind', [
  /** The engine's dump: the database of the path, some of its schemas, or some of its tables. */
  z.object({
    kind: z.literal('dump'),
    /** Schemas or tables of the path's database; empty: the whole database. */
    objects: z.array(RefPath.min(1)).max(10_000).default([]),
    options: EngineOptionValues.default({}),
    ...common,
  }),
  /** The records of one container, or of one query, in a bulk format (`csv`, `text`). */
  z.object({
    kind: z.literal('bulk'),
    source: z.union([
      z.object({ container: RefPath.min(1), fields: z.array(z.string().min(1)).max(1664).optional() }),
      z.object({ query: EngineNativeQuery.omit({ params: true }) }),
    ]),
    format: z.string().min(1).max(32),
    options: EngineOptionValues.optional(),
    ...common,
  }),
  /** The database as the engine's own file, copied at one moment (`export.file`: a SQLite file). */
  z.object({
    kind: z.literal('file'),
    ...common,
  }),
])
export type EngineExportRequest = z.infer<typeof EngineExportRequest>

export interface EngineExportTicket {
  /** GET transfer/download/:id, once, within ten minutes. */
  id: string
  filename: string
  mimeType: string
}

export interface EngineTransferOptions {
  /** `PropertySpec[]` of the dump, when the connection has `export.nativeDump`. */
  dump: unknown[] | null
  /** `PropertySpec[]` of a script import, when the connection has `import.nativeDump`. */
  import: unknown[] | null
  /** `BulkFormat[]`, when the connection has `export.bulk` or `import.bulk`. */
  bulk: unknown[] | null
  /**
   * The database can be downloaded as the engine's own file (`export.file`): its file name
   * extension and media type; null when it cannot.
   */
  file?: { extension: string; mimeType: string } | null
  compressions: EngineCompression[]
  /** The default file name templates, by what is exported. */
  filenameTemplates: { database: string; table: string }
  /** Bytes an upload may have. */
  maxUploadSize: number
  /**
   * The formats a query result is exported in (`EngineExportRequest` kind 'bulk' with a `query`
   * source): the engine's bulk formats and 'json', which the server writes itself from the rows.
   */
  resultFormats?: string[]
}

const jsonParam = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => {
    if (typeof v !== 'string') return v
    try {
      return JSON.parse(v)
    } catch {
      return v
    }
  }, schema)

/** POST databases/:db/import: the query string; the body is the script. */
export const EngineImportQuery = z.object({
  onError: z.enum(['stop', 'continue']).default('stop'),
  options: jsonParam(EngineOptionValues.optional()),
})
export type EngineImportQuery = z.infer<typeof EngineImportQuery>

/** One line of the answer of an import (`application/x-ndjson`). The last line is `done` or `failed`. */
export type EngineImportEvent =
  | { type: 'progress'; bytes: number; statements: number; records: number; errors: number }
  /** A statement that failed: `line` is where it starts in the script, `error.position` an offset into `error.statement`. */
  | { type: 'issue'; line: number | null; error: EngineError }
  | { type: 'notice'; level: 'info' | 'warning'; message: string }
  | { type: 'done'; ok: boolean; statements: number; records: number; errors: number; message: string | null }
  /** The import ended before the script did: cancelled, timed out, too large, or the connection broke. */
  | { type: 'failed'; error: { kind: string; message: string } }

/** POST …/<kind>s/:name/import: the query string; the body is the file. */
export const EngineBulkImportQuery = z.object({
  format: z.string().min(1).max(32).default('csv'),
  /**
   * The fields the file's columns go to, in order; absent: the container's fields in their order.
   * null at a place: the file's column there is read and left out.
   */
  fields: jsonParam(z.array(z.string().min(1).nullable()).max(1664).optional()),
  /** A record that is already there (a key, a unique constraint): 'error' (the default) or 'skip'. */
  onConflict: z.enum(['error', 'skip']).optional(),
  options: jsonParam(EngineOptionValues.optional()),
})
export type EngineBulkImportQuery = z.infer<typeof EngineBulkImportQuery>

export interface EngineBulkImportResponse {
  records: number
  /** With `onConflict: 'skip'`: the records of the file that were already there. */
  skipped?: number
}
