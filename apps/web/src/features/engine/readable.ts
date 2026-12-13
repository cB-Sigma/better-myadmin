import { t } from '../../lib/i18n'
import { factLabel, sizeText } from './structureFacts.ts'

/**
 * What a server prints for its own book-keeping, as a person reads it: `-1` for "no limit" or
 * "never counted", `t`/`f` for a switch, a count of bytes, and the names of columns and keys that
 * are the server's identifiers. Formatting only; the pages keep the server's key beside it
 * (`data-key`), and what is not known here is shown as words made from its name.
 */

const key = (name: string): string => name.replace(/[^a-z0-9]/gi, '').toLowerCase()

/** The names with a label of their own, by their letters (`inRecovery`, `in_recovery`). */
function labels(): Record<string, string> {
  return {
    // i18n-new: replication state: the server is a standby replaying changes
    inrecovery: t('In recovery'),
    // i18n-new: replication state: the position a primary has written its log up to
    currentlsn: t('Current write position'),
    // i18n-new: replication state: the last log position a standby received
    receivelsn: t('Last position received'),
    // i18n-new: replication state: the last log position a standby applied
    replaylsn: t('Last position replayed'),
    // i18n-new: replication state: when a standby last applied a change
    replayedat: t('Last replayed at'),
    // i18n-new: replication state: a standby has stopped applying changes
    replaypaused: t('Replay paused'),
    // i18n-new: replication setting: how much the write-ahead log records
    wallevel: t('WAL level'),
    // i18n-new: replication setting: how many senders of the write-ahead log may run
    maxwalsenders: t('Maximum WAL senders'),
    // i18n-new: replication setting: how many replication slots may exist
    maxreplicationslots: t('Maximum replication slots'),
    // i18n-new: column of the table sizes: the schema the table is in
    schema: t('Schema'),
    name: t('Name'),
    // i18n-new: column of the table sizes: table, materialized view or partitioned table
    kind: t('Kind'),
    // i18n-new: column of the table sizes: the table with its indexes and large values
    totalbytes: t('Total size'),
    // i18n-new: column of the table sizes: the table without its indexes
    tablebytes: t('Table size'),
    // i18n-new: column of the table sizes: all indexes of the table
    indexbytes: t('Index size'),
    // i18n-new: column of the table sizes: the planner's estimate of the number of rows
    estimatedrows: t('Estimated rows'),
    // i18n-new: column of the table sizes: rows that are visible
    liverows: t('Live rows'),
    // i18n-new: column of the table sizes: rows deleted or replaced and not yet cleaned up
    deadrows: t('Dead rows'),
    // i18n-new: column of the table sizes: rows changed since the statistics were last collected
    changedsinceanalyze: t('Changed since analyze'),
    // i18n-new: column of the table sizes: when VACUUM was last run by hand
    lastvacuum: t('Last vacuum'),
    // i18n-new: column of the table sizes: when the server last vacuumed the table itself
    lastautovacuum: t('Last autovacuum'),
    // i18n-new: column of the table sizes: when ANALYZE was last run by hand
    lastanalyze: t('Last analyze'),
    // i18n-new: column of the table sizes: when the server last analysed the table itself
    lastautoanalyze: t('Last autoanalyze'),
    // i18n-new: column of the table sizes: how many times VACUUM was run by hand
    vacuumcount: t('Vacuums'),
    // i18n-new: column of the table sizes: how many times the server vacuumed the table itself
    autovacuumcount: t('Autovacuums'),
    // i18n-new: column of the table sizes: how many times ANALYZE was run by hand
    analyzecount: t('Analyzes'),
    // i18n-new: column of the table sizes: how many times the server analysed the table itself
    autoanalyzecount: t('Autoanalyzes'),
    // i18n-new: column of the table sizes: how old the oldest transaction ID in the table is
    xidage: t('Transaction ID age'),
    // i18n-new: column of the table sizes: the server vacuums the table itself
    autovacuum: t('Autovacuum'),
    // i18n-new: fact of a table: the planner's estimate of the number of rows
    reltuples: t('Estimated rows'),
  }
}

/** `inRecovery` → "In recovery", `total_bytes` → "Total size"; an unknown name as words. */
export function readableName(name: string): string {
  return labels()[key(name)] ?? factLabel(name.replace(/_bytes$/i, 'Bytes'))
}

const isLimit = (k: string) => /conn(ection)?limit$/.test(k)
const isEstimate = (k: string) => k === 'reltuples' || k === 'estimatedrows'
/** A name that says yes or no: `in_recovery`, `isTemplate`, `replayPaused`, `autovacuum`. */
const isSwitch = (name: string) =>
  /^(in|is|has|can|allow)(_|[A-Z])|paused$|^autovacuum$|enabled$/i.test(name) && !/^in[a-z]/.test(name)
const isSize = (name: string) => /(^|[_ ])size$|bytes$/i.test(name)

/**
 * A value under its name, readable; null where the server's text is as good as it gets.
 * `-1` of a connection limit is no limit, `-1` of a row estimate is a table never analysed.
 */
export function readableValue(name: string, text: string): string | null {
  const k = key(name)
  // i18n-new: a connection limit of -1: any number of connections
  if (isLimit(k) && text === '-1') return t('No limit')
  // i18n-new: a row estimate of -1: the table was never vacuumed or analysed, so there is none
  if (isEstimate(k) && text === '-1') return t('Not analysed yet')
  if (isSwitch(name)) {
    if (text === 't' || text === 'true') return t('Yes')
    if (text === 'f' || text === 'false') return t('No')
  }
  if (isSize(name) && /^\d+$/.test(text)) return sizeText(Number(text))
  if (k === 'identity') {
    // i18n-new: how a SQLite table's records are addressed: by the rowid its INTEGER PRIMARY KEY is
    if (text === 'alias') return t('Rowid (the INTEGER PRIMARY KEY)')
    // i18n-new: how a SQLite table's records are addressed: by their primary key values
    if (text === 'key') return t('Primary key')
    // i18n-new: how a SQLite table's records are addressed: by rowid, checked against the row's values
    if (text === 'row') return t("Rowid and the row's values")
  }
  return null
}
