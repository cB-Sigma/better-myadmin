/**
 * Maintenance (`engine.feature('maintenance')`): index rebuild and reorganize, statistics, DBCC
 * CHECKDB and CHECKTABLE, and shrinking a database. What DBCC reports arrives as messages.
 *
 *   database   UPDATE STATISTICS of every table (sp_updatestats), DBCC CHECKDB, DBCC SHRINKDATABASE
 *   table      ALTER INDEX … REBUILD / REORGANIZE (all indexes, or one), UPDATE STATISTICS, DBCC CHECKTABLE
 *
 * A statement for another database than the session's runs through that database's
 * sp_executesql, which runs it there. The overview lists each index with its fragmentation from
 * sys.dm_db_index_physical_stats (LIMITED: it reads the upper levels only), which needs VIEW
 * DATABASE STATE; without it the fragmentation is empty.
 */
import type { Cell, NativeQuery, ObjectRef, PropertySpec, ResultItem } from '@bettermyadmin/engine-api'
import type { MaintenanceOperation, MaintenancePort, Session } from '@bettermyadmin/engine-api/server'
import { quoteConstant, quoteName } from '@bettermyadmin/mssql-sql'
import { MSSQL_TSQL } from '../../descriptor/index.ts'
import { parts } from '../catalog.ts'
import { MssqlEngineError } from '../errors.ts'
import { type MssqlSession, ms } from '../session.ts'
import { type AdminTable, mssqlAdminTable, mssqlRecords } from './run.ts'

export interface MssqlMaintenancePort extends Required<MaintenancePort> {
  statement(s: Session, ref: ObjectRef, id: string, options?: Readonly<Record<string, Cell>>): NativeQuery
  overview(s: Session, scope: ObjectRef): Promise<AdminTable>
}

type Options = Record<string, boolean | number | string>

interface Operation {
  id: string
  label: string
  options: PropertySpec[]
  /** The statement with the options chosen, in the database of the object. */
  build(o: Options): string
  /** DBCC SHRINK… cannot run inside a user transaction. */
  standalone?: boolean
}

const flag = (name: string, label: string, help?: string): PropertySpec => ({
  name,
  label,
  type: 'boolean',
  ...(help !== undefined ? { help } : {}),
})
const integer = (name: string, label: string, help?: string): PropertySpec => ({
  name,
  label,
  type: 'integer',
  ...(help !== undefined ? { help } : {}),
})

const refuse = (what: string): never => {
  throw new MssqlEngineError('invalid-value', what)
}

/** The values of `specs` in `given`; an option not offered, or of the wrong form, is refused. */
function readOptions(
  specs: readonly PropertySpec[],
  given: Readonly<Record<string, Cell>> | undefined,
): Options {
  const out: Options = {}
  if (given === undefined) return out
  const byName = new Map(specs.map((s) => [s.name, s]))
  for (const [name, cell] of Object.entries(given)) {
    const spec = byName.get(name)
    if (spec === undefined) refuse(`There is no option "${name}" here`)
    if (cell === null || cell === '') continue
    if (spec?.type === 'boolean') {
      if (cell === 'true' || cell === '1' || cell === 'on') out[name] = true
      else if (cell === 'false' || cell === '0' || cell === 'off') out[name] = false
      else refuse(`The option "${name}" is true or false`)
    } else if (spec?.type === 'integer') {
      if (typeof cell === 'string' && /^\d{1,9}$/.test(cell)) out[name] = Number(cell)
      else refuse(`The option "${name}" is a whole number`)
    } else if (spec?.type === 'select') {
      if (typeof cell !== 'string' || !spec.options?.some((o) => o.value === cell))
        refuse(`"${String(cell)}" is not a value of the option "${name}"`)
      out[name] = cell as string
    }
  }
  return out
}

const between = (name: string, v: number, lo: number, hi: number): number =>
  v < lo || v > hi ? refuse(`The option "${name}" is from ${lo} to ${hi}`) : v

/** `WITH (…)` of the options that are set, or nothing. */
const withList = (items: (string | null)[]): string => {
  const set = items.filter((i): i is string => i !== null)
  return set.length === 0 ? '' : ` WITH (${set.join(', ')})`
}

function databaseOperations(db: string): Operation[] {
  const d = quoteName(db)
  return [
    {
      id: 'update-statistics',
      label: 'UPDATE STATISTICS (sp_updatestats)',
      options: [flag('resample', 'RESAMPLE', 'Use the sample rate of the last update of each statistic')],
      build: (o) => `EXEC ${d}.sys.sp_updatestats${o.resample === true ? " @resample = 'resample'" : ''}`,
    },
    {
      id: 'checkdb',
      label: 'DBCC CHECKDB',
      options: [
        flag('physicalOnly', 'PHYSICAL_ONLY', 'Check the pages and their links only: much faster'),
        flag('extendedLogicalChecks', 'EXTENDED_LOGICAL_CHECKS'),
        flag('dataPurity', 'DATA_PURITY'),
        flag('tablock', 'TABLOCK', 'Take locks instead of a database snapshot'),
        flag('allMessages', 'ALL_ERRORMSGS', 'Report every error of each object, not the first 200'),
      ],
      build: (o) =>
        `DBCC CHECKDB (${quoteConstant(db)}) WITH NO_INFOMSGS${[
          o.allMessages === true ? ', ALL_ERRORMSGS' : '',
          o.physicalOnly === true ? ', PHYSICAL_ONLY' : '',
          o.extendedLogicalChecks === true ? ', EXTENDED_LOGICAL_CHECKS' : '',
          o.dataPurity === true ? ', DATA_PURITY' : '',
          o.tablock === true ? ', TABLOCK' : '',
        ].join('')}`,
    },
    {
      id: 'shrink',
      label: 'DBCC SHRINKDATABASE',
      options: [
        integer('targetPercent', 'Free space to leave (%)'),
        flag(
          'truncateOnly',
          'TRUNCATEONLY',
          'Release the free space at the end of the files without moving pages',
        ),
      ],
      build: (o) => {
        const pct =
          o.targetPercent === undefined ? null : between('targetPercent', Number(o.targetPercent), 0, 99)
        return `DBCC SHRINKDATABASE (${quoteConstant(db)}${pct !== null ? `, ${pct}` : ''}${
          o.truncateOnly === true ? ', TRUNCATEONLY' : ''
        }) WITH NO_INFOMSGS`
      },
      standalone: true,
    },
  ]
}

function tableOperations(
  schema: string,
  table: string,
  indexes: readonly string[],
  online: boolean,
): Operation[] {
  const name = `${quoteName(schema)}.${quoteName(table)}`
  const indexOption: PropertySpec = {
    name: 'index',
    label: 'Index',
    type: 'select',
    options: [{ value: '', label: 'All' }, ...indexes.map((i) => ({ value: i, label: i }))],
  }
  const on = (o: Options) =>
    `ALTER INDEX ${typeof o.index === 'string' && o.index !== '' ? quoteName(o.index) : 'ALL'} ON ${name}`
  return [
    {
      id: 'rebuild',
      label: 'ALTER INDEX … REBUILD',
      options: [
        indexOption,
        ...(online ? [flag('online', 'ONLINE', 'Keep the table usable while the index is built')] : []),
        integer('fillfactor', 'FILLFACTOR'),
        flag('sortInTempdb', 'SORT_IN_TEMPDB'),
        integer('maxdop', 'MAXDOP'),
      ],
      build: (o) =>
        `${on(o)} REBUILD${withList([
          o.online === true ? 'ONLINE = ON' : null,
          o.fillfactor !== undefined
            ? `FILLFACTOR = ${between('fillfactor', Number(o.fillfactor), 1, 100)}`
            : null,
          o.sortInTempdb === true ? 'SORT_IN_TEMPDB = ON' : null,
          o.maxdop !== undefined ? `MAXDOP = ${between('maxdop', Number(o.maxdop), 0, 64)}` : null,
        ])}`,
    },
    {
      id: 'reorganize',
      label: 'ALTER INDEX … REORGANIZE',
      options: [indexOption, flag('lobCompaction', 'LOB_COMPACTION')],
      build: (o) => `${on(o)} REORGANIZE${o.lobCompaction === false ? ' WITH (LOB_COMPACTION = OFF)' : ''}`,
    },
    {
      id: 'update-statistics',
      label: 'UPDATE STATISTICS',
      options: [
        flag('fullscan', 'FULLSCAN', 'Read every row'),
        integer('samplePercent', 'SAMPLE (%)'),
        flag('resample', 'RESAMPLE'),
      ],
      build: (o) => {
        const opts = [
          o.fullscan === true ? 'FULLSCAN' : null,
          o.samplePercent !== undefined
            ? `SAMPLE ${between('samplePercent', Number(o.samplePercent), 1, 100)} PERCENT`
            : null,
          o.resample === true ? 'RESAMPLE' : null,
        ].filter((x) => x !== null)
        if (opts.length > 1) refuse('Choose one of FULLSCAN, SAMPLE and RESAMPLE')
        return `UPDATE STATISTICS ${name}${opts.length > 0 ? ` WITH ${opts[0]}` : ''}`
      },
    },
    {
      id: 'checktable',
      label: 'DBCC CHECKTABLE',
      options: [
        flag('physicalOnly', 'PHYSICAL_ONLY'),
        flag('extendedLogicalChecks', 'EXTENDED_LOGICAL_CHECKS'),
      ],
      build: (o) =>
        `DBCC CHECKTABLE (${quoteConstant(name)}) WITH NO_INFOMSGS${o.physicalOnly === true ? ', PHYSICAL_ONLY' : ''}${
          o.extendedLogicalChecks === true ? ', EXTENDED_LOGICAL_CHECKS' : ''
        }`,
    },
  ]
}

/** ONLINE index operations are in the Enterprise and Developer editions (EngineEdition 3) and Azure. */
const ONLINE_EDITIONS = new Set([3, 5, 8])

async function engineEdition(s: MssqlSession): Promise<number> {
  const r = await s.row("SELECT CONVERT(int, SERVERPROPERTY('EngineEdition'))", undefined, 'maintenance')
  return Number(r?.[0])
}

/** The database, schema and table of a reference to maintain; null schema for a database. */
function target(ref: ObjectRef): { db: string; schema: string | null; table: string | null } {
  const p = parts(ref)
  if (p.kind !== null && p.kind !== 'table') return { db: p.db, schema: p.schema, table: null }
  return { db: p.db, schema: p.schema, table: p.kind === 'table' ? p.name : null }
}

async function operationsOf(session: Session, ref: ObjectRef): Promise<Operation[]> {
  const s = ms(session)
  const t = target(ref)
  if (t.schema === null) return databaseOperations(t.db)
  if (t.table === null) return []
  const indexes = await mssqlRecords(
    s,
    `SELECT i.name FROM ${quoteName(t.db)}.sys.indexes i
       JOIN ${quoteName(t.db)}.sys.tables o ON o.object_id = i.object_id
       JOIN ${quoteName(t.db)}.sys.schemas c ON c.schema_id = o.schema_id
      WHERE c.name = @p0 AND o.name = @p1 AND i.index_id > 0 AND i.is_hypothetical = 0
      ORDER BY i.index_id`,
    [t.schema, t.table],
    'maintenance',
  )
  const ops = tableOperations(
    t.schema,
    t.table,
    indexes.map((i) => i.name ?? '').filter((n) => n !== ''),
    ONLINE_EDITIONS.has(await engineEdition(s)),
  )
  // a heap has no index to rebuild or reorganize
  return indexes.length > 0 ? ops : ops.filter((o) => o.id !== 'rebuild' && o.id !== 'reorganize')
}

/** The statement as it runs in the session's database. */
function inDatabase(s: MssqlSession, db: string, text: string, op: Operation): string {
  // the database statements name their database themselves
  if (db === s.database || op.id === 'checkdb' || op.id === 'shrink' || text.startsWith('EXEC ')) return text
  return `EXEC ${quoteName(db)}.sys.sp_executesql ${quoteConstant(text)}`
}

/** The overview: the indexes of the tables below a database or a schema, with their fragmentation. */
const overviewSql = (db: string, state: boolean) => {
  const d = quoteName(db)
  return `
SELECT c.name AS [schema], o.name AS [table], i.name AS [index], i.type_desc AS index_type,
       (SELECT SUM(p.rows) FROM ${d}.sys.partitions p WHERE p.object_id = i.object_id AND p.index_id = i.index_id) AS [rows],
       (SELECT SUM(a.total_pages) * 8192 FROM ${d}.sys.partitions p
          JOIN ${d}.sys.allocation_units a ON a.container_id = p.partition_id
         WHERE p.object_id = i.object_id AND p.index_id = i.index_id) AS total_bytes,
       ${state ? 'CONVERT(decimal(5, 1), f.avg_fragmentation_in_percent)' : 'CONVERT(decimal(5, 1), NULL)'} AS fragmentation_percent,
       ${state ? 'f.page_count' : 'CONVERT(bigint, NULL)'} AS pages,
       STATS_DATE(i.object_id, i.index_id) AS statistics_updated,
       ${
         state
           ? `CASE WHEN f.page_count < 1000 THEN NULL
            WHEN f.avg_fragmentation_in_percent > 30 THEN 'REBUILD'
            WHEN f.avg_fragmentation_in_percent > 5 THEN 'REORGANIZE' END`
           : 'CONVERT(varchar(10), NULL)'
       } AS suggested
  FROM ${d}.sys.indexes i
  JOIN ${d}.sys.tables o ON o.object_id = i.object_id
  JOIN ${d}.sys.schemas c ON c.schema_id = o.schema_id${
    state
      ? `
  OUTER APPLY (SELECT SUM(x.avg_fragmentation_in_percent * x.page_count) / NULLIF(SUM(x.page_count), 0) AS avg_fragmentation_in_percent,
                      SUM(x.page_count) AS page_count
                 FROM sys.dm_db_index_physical_stats(DB_ID(${quoteConstant(db)}), i.object_id, i.index_id, NULL, 'LIMITED') x
                WHERE x.alloc_unit_type_desc = 'IN_ROW_DATA') f`
      : ''
  }
 WHERE o.is_ms_shipped = 0 AND (@p0 IS NULL OR c.name = @p0)
 ORDER BY c.name, o.name, i.index_id`
}

export function createMssqlMaintenancePort(): MssqlMaintenancePort {
  async function prepared(
    session: Session,
    ref: ObjectRef,
    id: string,
    options?: Readonly<Record<string, Cell>>,
  ) {
    const s = ms(session)
    const op = (await operationsOf(s, ref)).find((o) => o.id === id)
    if (op === undefined)
      throw new MssqlEngineError('other', `This object has no maintenance operation "${id}"`)
    return { s, op, text: inDatabase(s, target(ref).db, op.build(readOptions(op.options, options)), op) }
  }

  return {
    async operations(s, ref) {
      return (await operationsOf(s, ref)).map(
        ({ id, label, options }): MaintenanceOperation => ({ id, label, options }),
      )
    },

    async *run(session, ref, id, options) {
      let p: Awaited<ReturnType<typeof prepared>>
      try {
        p = await prepared(session, ref, id, options)
      } catch (e) {
        if (!(e instanceof MssqlEngineError)) throw e
        yield { kind: 'error', error: e.engineError }
        return
      }
      if (p.op.standalone === true && p.s.conn.inTransaction) {
        yield {
          kind: 'error',
          error: new MssqlEngineError('other', `${p.op.label} cannot run inside a transaction`, {
            statement: p.text,
          }).engineError,
        }
        return
      }
      yield* p.s.execute({ language: MSSQL_TSQL, text: p.text }, { label: 'maintenance' })
    },

    statement(session, ref, id, options) {
      // the operations of a table depend on its indexes and the edition: the statement is built
      // from what the shape alone gives, and `run` checks the rest
      const s = ms(session)
      const t = target(ref)
      const ops =
        t.schema === null
          ? databaseOperations(t.db)
          : t.table === null
            ? []
            : tableOperations(
                t.schema,
                t.table,
                typeof options?.index === 'string' ? [options.index] : [],
                true,
              )
      const op = ops.find((o) => o.id === id)
      if (op === undefined)
        throw new MssqlEngineError('other', `This object has no maintenance operation "${id}"`)
      return {
        language: MSSQL_TSQL,
        text: inDatabase(s, t.db, op.build(readOptions(op.options, options)), op),
      }
    },

    async overview(session, scope) {
      const s = ms(session)
      const t = target(scope)
      const state = await mssqlRecords(
        s,
        `SELECT CONVERT(nvarchar(1), ISNULL(HAS_PERMS_BY_NAME(@p0, 'DATABASE', 'VIEW DATABASE STATE'), 0)) AS ok`,
        [t.db],
        'maintenance',
      )
      return mssqlAdminTable(s, overviewSql(t.db, state[0]?.ok === '1'), [t.schema], 'maintenance')
    },
  }
}
