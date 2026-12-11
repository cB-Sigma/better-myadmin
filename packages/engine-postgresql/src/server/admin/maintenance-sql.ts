/**
 * VACUUM, ANALYZE, REINDEX and CLUSTER as text, with the options each supported version has
 * (the manual's pages of these commands). An option the server's version does not have is refused
 * here with a RangeError, not left for the server to reject as a syntax error.
 */
import { quoteIdentAlways as ident, quoteLiteral, quoteQualifiedAlways } from '@bettermyadmin/pg-sql'

const V14 = 140000
const V16 = 160000

export interface TableTarget {
  schema: string
  name: string
  /** ANALYZE, or VACUUM with ANALYZE: only these columns. */
  columns?: readonly string[]
}

export interface VacuumOptions {
  full?: boolean
  freeze?: boolean
  verbose?: boolean
  analyze?: boolean
  disablePageSkipping?: boolean
  skipLocked?: boolean
  /** 'auto' from PostgreSQL 14. */
  indexCleanup?: 'auto' | 'on' | 'off'
  /** From PostgreSQL 16. */
  processMain?: boolean
  /** From PostgreSQL 14. */
  processToast?: boolean
  truncate?: boolean
  /** Parallel workers for index vacuuming; 0 disables. */
  parallel?: number
  /** From PostgreSQL 16. */
  skipDatabaseStats?: boolean
  /** From PostgreSQL 16; without a table. */
  onlyDatabaseStats?: boolean
  /** A size such as '256MB', or '0'. From PostgreSQL 16. */
  bufferUsageLimit?: string
}

export interface AnalyzeOptions {
  verbose?: boolean
  skipLocked?: boolean
  /** From PostgreSQL 16. */
  bufferUsageLimit?: string
}

const bool = (name: string, v: boolean | undefined): string[] =>
  v === undefined ? [] : [`${name} ${v ? 'TRUE' : 'FALSE'}`]
const flag = (name: string, v: boolean | undefined): string[] => (v === true ? [name] : [])

function need(versionNum: number, min: number, what: string): void {
  if (versionNum < min) throw new RangeError(`${what} needs PostgreSQL ${min / 10000}`)
}

function bufferLimit(value: string, versionNum: number): string {
  need(versionNum, V16, 'BUFFER_USAGE_LIMIT')
  if (!/^[0-9]+\s*(kB|MB|GB|TB)?$/.test(value)) {
    throw new RangeError(`"${value}" is not a buffer size: write a number with kB, MB or GB`)
  }
  return `BUFFER_USAGE_LIMIT ${quoteLiteral(value)}`
}

function tableSql(t: TableTarget, withColumns: boolean): string {
  const cols =
    withColumns && t.columns !== undefined && t.columns.length > 0
      ? ` (${t.columns.map(ident).join(', ')})`
      : ''
  return `${quoteQualifiedAlways(t.schema, t.name)}${cols}`
}

const withOptions = (command: string, options: readonly string[]): string =>
  options.length > 0 ? `${command} (${options.join(', ')})` : command

/** `target` null: every table of the database the role may vacuum. */
export function vacuumSql(target: TableTarget | null, o: VacuumOptions, versionNum: number): string {
  const options = [
    ...flag('FULL', o.full),
    ...flag('FREEZE', o.freeze),
    ...flag('VERBOSE', o.verbose),
    ...flag('ANALYZE', o.analyze),
    ...flag('DISABLE_PAGE_SKIPPING', o.disablePageSkipping),
    ...flag('SKIP_LOCKED', o.skipLocked),
  ]
  if (o.indexCleanup !== undefined) {
    if (o.indexCleanup === 'auto') need(versionNum, V14, 'INDEX_CLEANUP AUTO')
    options.push(`INDEX_CLEANUP ${o.indexCleanup.toUpperCase()}`)
  }
  if (o.processMain !== undefined) {
    need(versionNum, V16, 'PROCESS_MAIN')
    options.push(...bool('PROCESS_MAIN', o.processMain))
  }
  if (o.processToast !== undefined) {
    need(versionNum, V14, 'PROCESS_TOAST')
    options.push(...bool('PROCESS_TOAST', o.processToast))
  }
  options.push(...bool('TRUNCATE', o.truncate))
  if (o.parallel !== undefined) {
    if (!Number.isInteger(o.parallel) || o.parallel < 0 || o.parallel > 1024) {
      throw new RangeError('PARALLEL takes a number of workers from 0 to 1024')
    }
    if (o.full === true) throw new RangeError('VACUUM FULL does not run in parallel')
    options.push(`PARALLEL ${o.parallel}`)
  }
  if (o.skipDatabaseStats !== undefined) {
    need(versionNum, V16, 'SKIP_DATABASE_STATS')
    options.push(...bool('SKIP_DATABASE_STATS', o.skipDatabaseStats))
  }
  if (o.onlyDatabaseStats === true) {
    need(versionNum, V16, 'ONLY_DATABASE_STATS')
    if (target !== null) throw new RangeError('ONLY_DATABASE_STATS takes no table')
    options.push('ONLY_DATABASE_STATS')
  }
  if (o.bufferUsageLimit !== undefined) options.push(bufferLimit(o.bufferUsageLimit, versionNum))
  if (target?.columns !== undefined && target.columns.length > 0 && o.analyze !== true) {
    throw new RangeError('A column list needs the ANALYZE option')
  }
  const head = withOptions('VACUUM', options)
  return target === null ? head : `${head} ${tableSql(target, true)}`
}

export function analyzeSql(target: TableTarget | null, o: AnalyzeOptions, versionNum: number): string {
  const options = [...flag('VERBOSE', o.verbose), ...flag('SKIP_LOCKED', o.skipLocked)]
  if (o.bufferUsageLimit !== undefined) options.push(bufferLimit(o.bufferUsageLimit, versionNum))
  const head = withOptions('ANALYZE', options)
  return target === null ? head : `${head} ${tableSql(target, true)}`
}

export type ReindexTarget =
  | { kind: 'index' | 'table'; schema: string; name: string }
  | { kind: 'schema'; name: string }
  /** The connection's database: its name is required before PostgreSQL 16. */
  | { kind: 'database' | 'system'; name: string }

export interface ReindexOptions {
  /** Without blocking writes; not for `system`. */
  concurrently?: boolean
  verbose?: boolean
  /** Rebuild into this tablespace. From PostgreSQL 14. */
  tablespace?: string
}

export function reindexSql(t: ReindexTarget, o: ReindexOptions, versionNum: number): string {
  if (o.concurrently === true && t.kind === 'system') {
    throw new RangeError('System catalogues cannot be reindexed concurrently')
  }
  const options = [...flag('VERBOSE', o.verbose)]
  if (o.tablespace !== undefined) {
    need(versionNum, V14, 'REINDEX … TABLESPACE')
    options.push(`TABLESPACE ${ident(o.tablespace)}`)
  }
  const name =
    t.kind === 'index' || t.kind === 'table' ? quoteQualifiedAlways(t.schema, t.name) : ident(t.name)
  return `${withOptions('REINDEX', options)} ${t.kind.toUpperCase()}${o.concurrently === true ? ' CONCURRENTLY' : ''} ${name}`
}

/** `index` absent: the index the table was last clustered on. */
export function clusterSql(
  target: { schema: string; name: string; index?: string },
  o: { verbose?: boolean } = {},
  versionNum = V14,
): string {
  const verbose = o.verbose === true ? (versionNum >= V14 ? ' (VERBOSE)' : ' VERBOSE') : ''
  const using = target.index !== undefined ? ` USING ${ident(target.index)}` : ''
  return `CLUSTER${verbose} ${quoteQualifiedAlways(target.schema, target.name)}${using}`
}
