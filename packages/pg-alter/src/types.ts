/**
 * What a plan is made of: statements in the order they run, each with what it costs to run it on a
 * table that is in use.
 */

/**
 * - `metadata`: changes the catalogs only; its lock is held for an instant.
 * - `scan`: reads or writes rows while the table stays usable (VALIDATE CONSTRAINT, a concurrent build).
 * - `rewrite`: writes every row of the table again.
 * - `long-lock`: holds a lock that blocks writes (or reads and writes) for as long as the table is big.
 * - `destructive`: data or an object is gone afterwards.
 * - `non-transactional`: cannot run inside a transaction block; it is run on its own.
 */
export type Safety = 'metadata' | 'scan' | 'rewrite' | 'long-lock' | 'destructive' | 'non-transactional'

export interface PlannedStatement {
  /** one statement, without the final semicolon */
  sql: string
  safety: Safety[]
  /** what it does and what it costs, for a person */
  note: string
  /** the object it is about, e.g. `table public.orders` */
  object: string
}

export interface Plan {
  statements: PlannedStatement[]
  /** what the plan does differently from what was asked, and why */
  warnings: string[]
  /** changes PostgreSQL has no statement for: nothing in `statements` makes them */
  refused: string[]
}

/** A column (or a composite type's attribute) that keeps its data under a new name. */
export interface ColumnRename {
  /** key of the table or type in the current state */
  object: string
  from: string
  to: string
}

export interface PlanOptions {
  /** server_version_num of the server the statements are for */
  versionNum: number
  /**
   * Prefer the statements that do not block the table: constraints added NOT VALID and validated
   * afterwards, NOT NULL through a validated CHECK (a NOT VALID not-null constraint from 18),
   * primary keys and unique constraints from an index built concurrently.
   */
  lowLock?: boolean
  /** CREATE / DROP INDEX CONCURRENTLY (run outside a transaction) */
  concurrently?: boolean
  columnRenames?: ColumnRename[]
  /** `USING` expressions for type changes, by `<table key>.<column>` */
  using?: Record<string, string>
  /** drop and create again what cannot be altered, with what depends on it (default true) */
  recreate?: boolean
  /** ALTER … OWNER TO where the owner differs (default true) */
  owner?: boolean
  /** COMMENT ON where comments differ (default true) */
  comments?: boolean
}

export const TRANSACTIONAL = (s: PlannedStatement): boolean => !s.safety.includes('non-transactional')
