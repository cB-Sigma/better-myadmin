import { z } from 'zod'

/**
 * What a server of the engine-neutral pages keeps about its databases in BetterMyAdmin's own
 * store instead of a phpMyAdmin configuration storage: the central list of columns, the display
 * and input transformations of columns, and tracking
 * (docs/architecture/22-configuration-store.md). Every answer says whether the store exists
 * (`available`); without one (no `DataDir`) the lists are empty and nothing can be saved.
 */

const Name = z.string().min(1).max(256)

// ── central columns ────────────────────────────────────────────────────────────────────────────

export const EngineCentralColumn = z.object({
  name: Name,
  /** The type as the engine writes it. */
  type: z.string().min(1).max(512),
  nullable: z.boolean().default(false),
  /** An expression of the engine; null for no default. */
  default: z.string().max(4096).nullable().default(null),
  collation: z.string().max(256).default(''),
  extra: z.string().max(256).default(''),
})
export type EngineCentralColumn = z.infer<typeof EngineCentralColumn>

export const EngineCentralColumnsQuery = z.object({
  pos: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(25),
  filter: z.string().max(256).default(''),
})

export interface EngineCentralColumns {
  available: boolean
  columns: EngineCentralColumn[]
  /** The columns that match the filter, on every page. */
  total: number
  pos: number
  limit: number
}

/** POST …/central-columns: one new column of the list */
export const EngineCentralColumnAdd = z.object({ column: EngineCentralColumn })
/** POST …/central-columns/update: `original` is the name the column has in the list now */
export const EngineCentralColumnUpdate = z.object({ original: Name, column: EngineCentralColumn })
/** POST …/central-columns/delete */
export const EngineCentralColumnsDelete = z.object({ names: z.array(Name).min(1).max(1000) })
/**
 * POST <container>/central-columns: the named columns of the container are put on the list as they
 * are defined (`add`), or taken off it (`remove`).
 */
export const EngineCentralColumnsOfContainer = z.object({
  action: z.enum(['add', 'remove']),
  columns: z.array(Name).min(1).max(2000),
})

export interface EngineCentralColumnsResult {
  ok: boolean
  /** The names the request put on the list, or took off it. */
  changed: string[]
  /** The names that were on the list already (an add), or were not on it (a remove). */
  skipped: string[]
  message: string
}

// ── transformations ────────────────────────────────────────────────────────────────────────────

export const EngineTransformation = z.object({
  mimetype: z.string().max(255).default(''),
  transformation: z.string().max(255).default(''),
  transformationOptions: z.string().max(255).default(''),
  inputTransformation: z.string().max(255).default(''),
  inputTransformationOptions: z.string().max(255).default(''),
})
export type EngineTransformation = z.infer<typeof EngineTransformation>

/** POST <container>/transformations: what one column gets; everything empty removes it */
export const EngineTransformationSave = EngineTransformation.extend({ column: Name })

export interface EngineTransformationPlugin {
  /** What is stored: `Output/Text_Plain_Json`. */
  file: string
  /** `Text/Plain: JSON` */
  label: string
  mimetype: string
  /** What it does, translated. */
  info: string
}

export interface EngineTransformations {
  available: boolean
  /** The login may alter the container, and so set what its columns show and accept. */
  editable: boolean
  /** BrowseMIME: the grid applies display transformations. */
  enabled: boolean
  /** Column → what is stored for it, the options as the lists the plugins read. */
  columns: Record<string, EngineTransformation & { options: string[]; inputOptions: string[] }>
  /** The columns of the container, in order. */
  fields: { name: string; type: string }[]
  /** What can be chosen on this server. */
  mimeTypes: string[]
  display: EngineTransformationPlugin[]
  input: EngineTransformationPlugin[]
}

// ── tracking ───────────────────────────────────────────────────────────────────────────────────

export interface EngineTrackingVersion {
  version: number
  createdAt: string
  updatedAt: string
  createdBy: string
  structure: boolean
  data: boolean
  active: boolean
}

export interface EngineTrackingPage {
  available: boolean
  /** The newest version is active: statements are being recorded. */
  tracked: boolean
  /** Newest first. */
  versions: EngineTrackingVersion[]
  /**
   * Statements typed in the query console are attributed to tables (the engine's query language
   * can tell which table a statement changes). Without it only the record pages and the object
   * forms are recorded.
   */
  console: boolean
}

/** POST <container>/tracking/versions */
export const EngineTrackingCreate = z.object({
  structure: z.boolean().default(true),
  data: z.boolean().default(true),
})
/** POST <container>/tracking/toggle */
export const EngineTrackingToggle = z.object({ version: z.number().int().min(1), active: z.boolean() })
/** POST <container>/tracking/versions/delete */
export const EngineTrackingDelete = z.object({ version: z.number().int().min(1) })
/** POST <container>/tracking/report */
export const EngineTrackingReportRequest = z.object({
  version: z.number().int().min(1),
  kind: z.enum(['structure', 'data', 'both']).default('both'),
  /** ISO timestamps, inclusive; '' for no bound. */
  from: z.string().max(40).default(''),
  to: z.string().max(40).default(''),
  /** '*' or '' for everyone, else names separated by commas. */
  users: z.string().max(1024).default('*'),
})
/** POST <container>/tracking/entries/delete */
export const EngineTrackingEntryDelete = z.object({
  version: z.number().int().min(1),
  id: z.number().int().min(1),
})

export interface EngineTrackingEntry {
  id: number
  kind: 'structure' | 'data'
  at: string
  username: string
  operation: string
  statement: string
  /** The values a statement was sent with, as text; null where it had none. */
  params: (string | null)[] | null
}

export interface EngineTrackingReport {
  version: EngineTrackingVersion
  entries: EngineTrackingEntry[]
  /** The columns and indexes of the table when the version was created. */
  snapshot: {
    columns: { name: string; type: string; nullable: boolean | null; default: string | null }[]
    indexes: { name: string; unique: boolean; columns: string[] }[]
  } | null
  /** The statements that recreate the table as it was then; '' when the engine has none. */
  definition: string
}

export interface EngineTrackedTables {
  available: boolean
  tables: (EngineTrackingVersion & {
    /** The names below the database: `[schema, table]` or `[table]`. */
    names: string[]
  })[]
}

export interface EngineStoreOk {
  ok: true
  message: string
}
