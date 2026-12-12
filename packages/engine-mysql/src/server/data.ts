import {
  type ApplyOptions,
  type ApplyResult,
  type BrowsePage,
  type BrowseRequest,
  type Cell,
  type Change,
  type ChangeSet,
  type ColumnMeta,
  type Count,
  type CountMode,
  type EngineError,
  type FieldPath,
  type FieldValue,
  type InsertForm,
  type NativeQuery,
  type ObjectRef,
  type RecordData,
  type RecordId,
  isBinaryCell,
  ref,
} from '@bettermyadmin/engine-api'
import type { DataPort } from '@bettermyadmin/engine-api/server'
import { MYSQL_SQL } from '../descriptor/index.ts'
import { MysqlEngineError } from '../language/engine-error.ts'
import { columnSql, compileMysqlFilter, compileMysqlSort, mysqlColumnOf } from '../language/filter.ts'
import { MYSQL_UNARY_FUNCTIONS, MYSQL_VALUE_FUNCTIONS, mysqlLiteral } from '../language/types.ts'
import { type QueryResult, type RawRow, hostOf } from './connection/connection.ts'
import { isRawBytes, toCell } from './connection/field-meta.ts'
import { mysqlErrorOf } from './connection/session.ts'
import { normaliseMysqlError } from './errors.ts'
import { type IdValue, type MysqlIdentityPlan, decodeMysqlId, mysqlKeyId, mysqlRowId } from './identity.ts'
import {
  type My,
  type TableColumn,
  type TableFacts,
  ident,
  identityIndex,
  loadColumns,
  loadIndexes,
  loadTable,
  my,
  tableAddress,
  tableColumnMeta,
} from './table.ts'

/** A column of a table as the data port uses it. */
export interface MysqlDataColumn extends TableColumn {
  meta: ColumnMeta
}

export interface MysqlTablePlan {
  facts: TableFacts
  container: ObjectRef
  /** `` `database`.`table` `` */
  qualified: string
  columns: MysqlDataColumn[]
  byName: Map<string, MysqlDataColumn>
  identity: MysqlIdentityPlan
  /** A change set is one transaction: the storage engine of the table has transactions. */
  transactional: boolean
}

/** `auto` counts exactly when the server expects no more than this many rows. */
export const MYSQL_EXACT_COUNT_LIMIT = 50_000

const bad = (message: string) => new MysqlEngineError('other', message)

/** Columns and record identity of a table or view, read from the catalogue for each request. */
export async function planMysqlTable(m: My, container: ObjectRef): Promise<MysqlTablePlan> {
  const a = tableAddress(m, container)
  const facts = await loadTable(m, a)
  if (facts.tableType === 'SEQUENCE') throw bad('Only tables and views hold records')
  const containerRef = ref(m.server, ['database', a.db], [facts.isView ? 'view' : 'table', a.name])
  const columns: MysqlDataColumn[] = (await loadColumns(m, a)).map((c) => ({
    ...c,
    meta: tableColumnMeta(containerRef, c),
  }))
  let identity: MysqlIdentityPlan = { kind: 'none' }
  let transactional = false
  if (facts.isView) {
    const v = (
      await m.conn.rows(
        `SELECT TABLE_NAME AS t, IS_UPDATABLE AS updatable FROM information_schema.VIEWS
          WHERE TABLE_SCHEMA = ${m.quote(a.db)} AND TABLE_NAME = ${m.quote(a.name)}`,
        'engine.view',
      )
    ).find((x) => x.t === a.name)
    if (v?.updatable === 'YES') identity = { kind: 'row' }
  } else {
    const key = identityIndex(await loadIndexes(m, a))
    identity =
      key === null
        ? { kind: 'row' }
        : { kind: 'key', columns: key.parts.map((p) => p.column as string), primary: key.primary }
    if (facts.engine !== null) {
      const engines = await m.conn.rows(
        `SELECT ENGINE AS engine, TRANSACTIONS AS transactions FROM information_schema.ENGINES
          WHERE ENGINE = ${m.quote(facts.engine)}`,
        'engine.storage-engine',
      )
      transactional = engines.some((e) => e.transactions === 'YES')
    }
  }
  return {
    facts,
    container: containerRef,
    qualified: `${ident(a.db)}.${ident(a.name)}`,
    columns,
    byName: new Map(columns.map((c) => [c.name, c])),
    identity,
    transactional,
  }
}

// ── Record identity ────────────────────────────────────────────────────────────────────────────

/** Values that are compared as they are; everything else in a row identity is compared by its MD5. */
const COMPARED_AS_VALUE: ReadonlySet<string> = new Set([
  'int',
  'decimal',
  'float',
  'year',
  'bit',
  'date',
  'time',
  'datetime',
])
const digested = (c: MysqlDataColumn) => !COMPARED_AS_VALUE.has(c.type.kind)

/** The select-list items that carry a record's identity, after the visible columns. */
function identityItems(plan: MysqlTablePlan): string[] {
  if (plan.identity.kind === 'key') return plan.identity.columns.map(columnSql)
  if (plan.identity.kind === 'row') {
    return plan.columns.map((c) => (digested(c) ? `MD5(${columnSql(c.name)})` : columnSql(c.name)))
  }
  return []
}

function idValueOf(
  value: Buffer | null,
  field: QueryResult['resultSets'][number]['fields'][number],
): IdValue {
  if (value === null) return null
  return isRawBytes(field) ? ['x', value.toString('hex')] : ['s', value.toString('utf8')]
}

function idOfRow(
  plan: MysqlTablePlan,
  tail: RawRow,
  fields: QueryResult['resultSets'][number]['fields'],
): RecordId | null {
  if (plan.identity.kind === 'key') {
    const values = tail.map((v, i) => idValueOf(v, fields[i] as (typeof fields)[number]))
    // a key column that reads as NULL is not one (an outer row of a view): the record has no address
    return values.some((v) => v === null) ? null : mysqlKeyId(values)
  }
  if (plan.identity.kind === 'row') {
    return mysqlRowId(
      tail.map((v, i) => {
        if (v === null) return null
        const col = plan.columns[i] as MysqlDataColumn
        return digested(col) ? ['m', v.toString('utf8')] : idValueOf(v, fields[i] as (typeof fields)[number])
      }),
    )
  }
  return null
}

/** One column compared with one value of an identity. */
function idCondition(m: My, col: MysqlDataColumn, v: IdValue): string {
  const x = columnSql(col.name)
  if (v === null) return `${x} IS NULL`
  const [tag, text] = v
  if (tag === 'm') return `MD5(${x}) = '${text}'`
  if (col.type.kind === 'bit') {
    if (tag === 'x') return `${x} = ${text === '' ? '0' : BigInt(`0x${text}`).toString(10)}`
    return `${x} = ${mysqlLiteral(text, col.type, m.quote)}`
  }
  if (tag === 'x') return `${x} = ${text === '' ? "''" : `0x${text}`}`
  // a FLOAT is not equal to the number its text reads as; its text is
  if (col.type.kind === 'float') return `CONCAT(${x}) = ${m.quote(text)}`
  return `${x} = ${mysqlLiteral(text, col.type, m.quote)}`
}

const stale = () =>
  new MysqlEngineError(
    'conflict',
    'The record identity no longer fits the table: its columns or keys have changed. Reload the page.',
  )

/** The conditions that address one record, one per column of the identity. */
function idConditions(m: My, plan: MysqlTablePlan, id: RecordId): Map<string, string> {
  const d = decodeMysqlId(id)
  const out = new Map<string, string>()
  if (plan.identity.kind === 'key' && d.kind === 'key') {
    const cols = plan.identity.columns
    if (d.values.length !== cols.length) throw stale()
    cols.forEach((name, i) => {
      out.set(name, idCondition(m, plan.byName.get(name) as MysqlDataColumn, d.values[i] as IdValue))
    })
    return out
  }
  if (plan.identity.kind === 'row' && d.kind === 'row') {
    if (d.values.length !== plan.columns.length) throw stale()
    plan.columns.forEach((col, i) => {
      const v = d.values[i] as IdValue
      if (v !== null && (v[0] === 'm') !== digested(col)) throw stale()
      out.set(col.name, idCondition(m, col, v))
    })
    return out
  }
  if (plan.identity.kind === 'none') {
    throw bad(`The records of this ${plan.facts.isView ? 'view' : 'table'} cannot be addressed`)
  }
  throw stale()
}

const whereId = (m: My, plan: MysqlTablePlan, id: RecordId): string =>
  [...idConditions(m, plan, id).values()].join(' AND ')

// ── Reading ────────────────────────────────────────────────────────────────────────────────────

const query = (text: string): NativeQuery => ({ language: MYSQL_SQL, text })

function selectItem(col: MysqlDataColumn, truncate: number | undefined): string {
  const x = columnSql(col.name)
  if (truncate === undefined || (col.long !== 'text' && col.long !== 'bytes')) return x
  // one more than asked for, so a cut value can be told from one of exactly that length
  return `LEFT(${x}, ${truncate + 1})`
}

const filterOptions = (m: My) => ({
  quote: m.quote,
  allowRaw: true,
  noBackslashEscapes: m.noBackslashEscapes,
  ...(m.context !== undefined ? { context: m.context } : {}),
})

type Fields = QueryResult['resultSets'][number]['fields']

/** A query's one result set; a statement that returned none has no rows. */
async function select(m: My, sql: string, label: string): Promise<{ rows: RawRow[]; fields: Fields }> {
  const set = (await m.conn.query(sql, label)).resultSets[0]
  return { rows: set?.rows ?? [], fields: set?.fields ?? [] }
}

const cell = (value: Buffer | null, field: Fields[number]): Cell => toCell(value, field as never)

/**
 * A page of a table. With `truncate`, a cut cell holds the first `truncate` characters (bytes for
 * binary) and its record names the field in `truncated`; the whole value comes from `get`.
 */
async function browse(m: My, req: BrowseRequest): Promise<BrowsePage> {
  const plan = await planMysqlTable(m, req.container)
  if (!('offset' in req.page)) throw bad('MySQL pages by offset')
  const { offset, limit } = req.page
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 0) {
    throw bad('The page offset and limit must be whole numbers')
  }
  const shown =
    req.projection === undefined ? plan.columns : req.projection.map((f) => mysqlColumnOf(plan.byName, f))
  if (shown.length === 0) throw bad('The table has no columns to show')
  // without a way to fetch the whole value again, nothing is cut
  const truncate =
    req.truncate !== undefined && req.truncate > 0 && plan.identity.kind !== 'none'
      ? Math.floor(req.truncate)
      : undefined
  const where = compileMysqlFilter(req.filter, plan.byName, filterOptions(m))
  const order = compileMysqlSort(req.sort, plan.byName)
  // a tie-break, so pages do not overlap: the key when there is one; without a key and with a sort,
  // every column that is compared as a value
  const sorted = new Set(req.sort.map((x) => x.field[0]))
  if (plan.identity.kind === 'key') {
    for (const c of plan.identity.columns) if (!sorted.has(c)) order.push(`${columnSql(c)} ASC`)
  } else if (order.length > 0) {
    for (const c of plan.columns) {
      if (!sorted.has(c.name) && !digested(c)) order.push(`${columnSql(c.name)} ASC`)
    }
  }
  const sql =
    `SELECT ${[...shown.map((c) => selectItem(c, truncate)), ...identityItems(plan)].join(', ')}` +
    ` FROM ${plan.qualified}` +
    (where !== null ? ` WHERE ${where}` : '') +
    (order.length > 0 ? ` ORDER BY ${order.join(', ')}` : '') +
    ` LIMIT ${offset}, ${limit}`
  const res = await select(m, sql, 'engine.browse')
  const tailFields = res.fields.slice(shown.length)
  const records: RecordData[] = res.rows.map((row) => {
    const cut: FieldPath[] = []
    const values = shown.map((col, i) => {
      let v = row[i] ?? null
      const field = res.fields[i] as Fields[number]
      if (truncate !== undefined && v !== null && col.long === 'bytes' && v.length > truncate) {
        v = v.subarray(0, truncate)
        cut.push([col.name])
      } else if (truncate !== undefined && v !== null && col.long === 'text') {
        const chars = Array.from(v.toString('utf8'))
        if (chars.length > truncate) {
          v = Buffer.from(chars.slice(0, truncate).join(''), 'utf8')
          cut.push([col.name])
        }
      }
      return cell(v, field)
    })
    return {
      id: idOfRow(plan, row.slice(shown.length), tailFields),
      values,
      ...(cut.length > 0 ? { truncated: cut } : {}),
    }
  })
  // a page that is not full ends the result: the total is known without counting
  const known = records.length < limit && (records.length > 0 || offset === 0)
  return {
    columns: shown.map((c) => c.meta),
    records,
    next: null,
    count: known ? { value: offset + records.length, quality: 'exact' } : null,
    // no sort was asked for and there is no key to fall back on: the server's order, which it does not promise
    ...(order.length === 0 ? { unstableOrder: true } : {}),
  }
}

/** The optimizer's row estimate for a query: rows examined times the share the conditions keep. */
async function plannedRows(m: My, sql: string): Promise<number | null> {
  const rows = await m.conn.rows(`EXPLAIN ${sql}`, 'engine.count-estimate')
  if (rows.length === 0) return null
  let estimate = 1
  for (const r of rows) {
    const n = Number(r.rows)
    if (r.rows == null || !Number.isFinite(n)) return null
    const filtered = r.filtered == null ? 100 : Number(r.filtered)
    estimate *= n * (Number.isFinite(filtered) ? filtered / 100 : 1)
  }
  return Math.round(estimate)
}

/**
 * The number of records a filter accepts. `auto` asks for an estimate first (the stored row count
 * of the table when there is no filter, the optimizer's otherwise) and counts exactly only when
 * that is cheap: a count over a large InnoDB table reads every row.
 */
async function count(
  m: My,
  req: Pick<BrowseRequest, 'container' | 'filter'> & { mode?: CountMode },
): Promise<Count> {
  const plan = await planMysqlTable(m, req.container)
  const mode = req.mode ?? 'auto'
  const where = compileMysqlFilter(req.filter, plan.byName, filterOptions(m))
  const from = `FROM ${plan.qualified}${where !== null ? ` WHERE ${where}` : ''}`
  const exact = async (): Promise<Count> => {
    const res = await select(m, `SELECT COUNT(*) ${from}`, 'engine.count')
    return { value: Number(res.rows[0]?.[0]?.toString('utf8') ?? 0), quality: 'exact' }
  }
  if (mode === 'exact') return exact()
  let estimate: number | null = null
  if (req.filter === null && !plan.facts.isView && plan.facts.rows !== null) {
    if (/^\d+$/.test(plan.facts.rows)) estimate = Number(plan.facts.rows)
  }
  if (estimate === null) {
    try {
      estimate = await plannedRows(m, `SELECT 1 ${from}`)
    } catch (e) {
      // a filter the server rejects must be reported, by the exact count below
      if (errorOf(m, e) === null) throw e
    }
  }
  if (mode === 'estimate') {
    return estimate === null ? { value: 0, quality: 'unknown' } : { value: estimate, quality: 'estimated' }
  }
  if (estimate === null || estimate <= MYSQL_EXACT_COUNT_LIMIT) return exact()
  return { value: estimate, quality: 'estimated' }
}

function recordOf(plan: MysqlTablePlan, row: RawRow, fields: Fields): RecordData {
  const n = plan.columns.length
  return {
    id: idOfRow(plan, row.slice(n), fields.slice(n)),
    values: plan.columns.map((_c, i) => cell(row[i] ?? null, fields[i] as Fields[number])),
  }
}

/** One record with all its columns, addressed by a condition. */
async function fetchRecord(m: My, plan: MysqlTablePlan, where: string): Promise<RecordData | null> {
  const sql =
    `SELECT ${[...plan.columns.map((c) => columnSql(c.name)), ...identityItems(plan)].join(', ')}` +
    ` FROM ${plan.qualified} WHERE ${where} LIMIT 1`
  const res = await select(m, sql, 'engine.record')
  const row = res.rows[0]
  return row === undefined ? null : recordOf(plan, row, res.fields)
}

async function get(m: My, container: ObjectRef, id: RecordId): Promise<RecordData | null> {
  const plan = await planMysqlTable(m, container)
  if (plan.identity.kind === 'none') return null
  return fetchRecord(m, plan, whereId(m, plan, id))
}

// ── Changes ────────────────────────────────────────────────────────────────────────────────────

/** The expression a field is set to; `plain` when it is a literal of the value itself. */
function valueExpr(
  m: My,
  plan: MysqlTablePlan,
  fv: FieldValue,
): { col: MysqlDataColumn; expr: string; plain: boolean } {
  const col = mysqlColumnOf(plan.byName, fv.field)
  if (col.generated !== '') throw bad(`"${col.name}" is a generated column: its value cannot be set`)
  if (fv.useDefault === true) return { col, expr: 'DEFAULT', plain: false }
  if (fv.fn !== undefined) {
    const fn = Object.hasOwn(MYSQL_VALUE_FUNCTIONS, fv.fn) ? MYSQL_VALUE_FUNCTIONS[fv.fn] : undefined
    if (fn === undefined) throw bad(`Unknown function "${fv.fn}"`)
    if (!MYSQL_UNARY_FUNCTIONS.has(fv.fn)) return { col, expr: fn(''), plain: false }
    if (fv.value === null) return { col, expr: 'NULL', plain: false }
    if (typeof fv.value !== 'string' && !isBinaryCell(fv.value)) {
      throw bad(`The value of "${col.name}" must be text or binary data`)
    }
    // the argument is the entered value as it is, not a value of the column's type
    const arg =
      typeof fv.value === 'string'
        ? m.quote(fv.value)
        : fv.value.bytes === 0
          ? "''"
          : `0x${Buffer.from(fv.value.b64, 'base64').toString('hex')}`
    return { col, expr: fn(arg), plain: false }
  }
  return { col, expr: mysqlLiteral(fv.value, col.type, m.quote), plain: true }
}

interface Compiled {
  statement: NativeQuery
  /**
   * How the record is found after the change, when that can be said: a condition, or the columns
   * of the key the server numbers (AUTO_INCREMENT), whose value comes with the statement's reply.
   */
  after: { conditions: Map<string, string>; autoIncrement: string | null } | null
}

/** A condition that finds a column by the value it was just set to. */
const setCondition = (col: MysqlDataColumn, literal: string): string | null => {
  if (col.type.kind === 'float' || col.type.kind === 'geometry') return null
  return `${columnSql(col.name)} <=> ${literal}`
}

function compileOne(m: My, plan: MysqlTablePlan, change: Change): Compiled {
  // a keyless row is addressed by its values: of rows equal in every column, one is changed
  const one = plan.identity.kind === 'row' ? ' LIMIT 1' : ''
  switch (change.op) {
    case 'insert': {
      const set = change.values.map((fv) => valueExpr(m, plan, fv))
      const statement = query(
        `INSERT INTO ${plan.qualified} (${set.map((x) => columnSql(x.col.name)).join(', ')})` +
          ` VALUES (${set.map((x) => x.expr).join(', ')})`,
      )
      if (plan.identity.kind !== 'key') {
        // a row without a key is found again only when every column was given
        const given = new Map(set.map((x) => [x.col.name, x]))
        const conditions = new Map<string, string>()
        for (const col of plan.columns) {
          const x = given.get(col.name)
          const cond = x?.plain ? setCondition(col, x.expr) : null
          if (cond === null) return { statement, after: null }
          conditions.set(col.name, cond)
        }
        return { statement, after: plan.identity.kind === 'row' ? { conditions, autoIncrement: null } : null }
      }
      const conditions = new Map<string, string>()
      let autoIncrement: string | null = null
      for (const name of plan.identity.columns) {
        const col = plan.byName.get(name) as MysqlDataColumn
        const x = set.find((v) => v.col.name === name)
        if (x?.plain && x.expr !== 'NULL') {
          const cond = setCondition(col, x.expr)
          if (cond === null) return { statement, after: null }
          conditions.set(name, cond)
        } else if (col.autoIncrement && (x === undefined || x.expr === 'NULL' || x.expr === 'DEFAULT')) {
          autoIncrement = name
        } else return { statement, after: null }
      }
      return { statement, after: { conditions, autoIncrement } }
    }
    case 'update': {
      const set = change.set.map((fv) => valueExpr(m, plan, fv))
      for (const field of change.unset ?? []) {
        const col = mysqlColumnOf(plan.byName, field)
        if (col.generated !== '') throw bad(`"${col.name}" is a generated column: its value cannot be set`)
        // a column has no "absent": it goes back to NULL, or to its default when it cannot be NULL
        set.push({ col, expr: col.nullable ? 'NULL' : 'DEFAULT', plain: col.nullable })
      }
      if (set.length === 0) throw bad('The update changes nothing')
      const before = idConditions(m, plan, change.id)
      const statement = query(
        `UPDATE ${plan.qualified} SET ${set.map((x) => `${columnSql(x.col.name)} = ${x.expr}`).join(', ')}` +
          ` WHERE ${[...before.values()].join(' AND ')}${one}`,
      )
      const conditions = new Map(before)
      for (const x of set) {
        if (!conditions.has(x.col.name)) continue
        const cond = x.plain ? setCondition(x.col, x.expr) : null
        if (cond !== null) conditions.set(x.col.name, cond)
        else if (plan.identity.kind === 'key') return { statement, after: null }
        else conditions.delete(x.col.name)
      }
      return { statement, after: { conditions, autoIncrement: null } }
    }
    case 'delete':
      return {
        statement: query(`DELETE FROM ${plan.qualified} WHERE ${whereId(m, plan, change.id)}${one}`),
        after: null,
      }
    case 'replace':
      throw bad('A table row is not replaced as a whole: update its columns')
    default:
      throw bad('Unknown change')
  }
}

function compileAll(m: My, plan: MysqlTablePlan, change: ChangeSet): Compiled[] {
  const needsId = change.changes.some((c) => c.op !== 'insert')
  if (needsId && plan.identity.kind === 'none') {
    throw bad(`The records of this ${plan.facts.isView ? 'view' : 'table'} cannot be addressed`)
  }
  return change.changes.map((c) => compileOne(m, plan, c))
}

/** One change as one statement. Nothing is run. */
export function compileMysqlChange(m: My, plan: MysqlTablePlan, change: Change): NativeQuery {
  return compileOne(m, plan, change).statement
}

/** The neutral form of what a statement threw; null when it is not a database error. */
function errorOf(m: My, e: unknown, statement?: string): EngineError | null {
  if (e instanceof MysqlEngineError) return e.engineError
  if (hostOf(m.conn).isMysqlError(e)) return mysqlErrorOf(e)
  return normaliseMysqlError(e, statement ?? null)
}

/** The rows an UPDATE found: the reply counts the rows it changed, its text the rows it matched. */
function matchedRows(header: QueryResult['header']): number {
  const matched = /Rows matched:\s*(\d+)/i.exec(header?.info ?? '')
  return matched !== null ? Number(matched[1]) : (header?.affectedRows ?? 0)
}

type ResultEntry = ApplyResult['results'][number]

/**
 * Applies a change set: in one transaction when the table's storage engine has transactions
 * (`atomicity: 'all'`), change by change otherwise (`'each'`: what ran before a failure stays).
 * Each update and delete must find exactly one row; a row that was changed or removed since it was
 * read is a conflict. The identities returned are those the records have after the change, read
 * back from the table; with `returning` the row as stored comes with them.
 *
 * `START TRANSACTION` commits a transaction the session had open: a pooled session of this engine
 * is not handed out with one.
 */
async function apply(m: My, change: ChangeSet, opts: ApplyOptions = {}): Promise<ApplyResult> {
  const plan = await planMysqlTable(m, change.container)
  const compiled = compileAll(m, plan, change)
  const statements = compiled.map((c) => c.statement)
  const atomicity = plan.transactional ? 'all' : 'each'
  const results: ResultEntry[] = change.changes.map(() => ({ affected: 0, id: null }))
  if (compiled.length === 0) return { atomicity, results, executed: [] }
  let failed: { index: number; error: EngineError } | null = null
  if (plan.transactional) await m.conn.query('START TRANSACTION', 'engine.apply')
  try {
    for (const [i, c] of compiled.entries()) {
      const op = (change.changes[i] as Change).op
      let res: QueryResult
      try {
        res = await m.conn.query(c.statement.text, `engine.apply.${op}`)
      } catch (e) {
        const error = errorOf(m, e, c.statement.text)
        if (error === null) throw e
        failed = { index: i, error }
        break
      }
      const found = op === 'update' ? matchedRows(res.header) : (res.header?.affectedRows ?? 0)
      if (found !== 1) {
        failed = {
          index: i,
          error: new MysqlEngineError(
            'conflict',
            found === 0
              ? op === 'insert'
                ? 'The row was not inserted'
                : 'The row was changed or removed after it was read: nothing was changed'
              : `The change affected ${found} rows instead of one`,
            { statement: c.statement.text },
          ).engineError,
        }
        break
      }
      let record: RecordData | null = null
      if (op !== 'delete' && c.after !== null) {
        const conditions = new Map(c.after.conditions)
        const auto = c.after.autoIncrement
        const insertId = res.header?.insertId ?? '0'
        if (auto !== null && /^\d+$/.test(insertId) && insertId !== '0') {
          conditions.set(auto, `${columnSql(auto)} = ${insertId}`)
        }
        if (conditions.size > 0 && (auto === null || conditions.has(auto))) {
          record = await fetchRecord(m, plan, [...conditions.values()].join(' AND '))
        }
      }
      results[i] = {
        affected: 1,
        id: record?.id ?? null,
        ...(opts.returning === true && record !== null ? { record } : {}),
      }
    }
    if (plan.transactional && failed === null) await m.conn.query('COMMIT', 'engine.apply')
  } catch (e) {
    if (plan.transactional) await m.conn.query('ROLLBACK', 'engine.apply').catch(() => {})
    throw e
  }
  if (failed === null) return { atomicity, results, executed: statements }
  if (plan.transactional) {
    await m.conn.query('ROLLBACK', 'engine.apply')
    // nothing took effect: only the failure is reported
    const none: ResultEntry[] = change.changes.map(() => ({ affected: 0, id: null }))
    ;(none[failed.index] as ResultEntry).error = failed.error
    return { atomicity, results: none, executed: statements.slice(0, failed.index + 1) }
  }
  ;(results[failed.index] as ResultEntry).error = failed.error
  return { atomicity, results, executed: statements.slice(0, failed.index + 1) }
}

/** The insert form of a table: one entry per column, in column order. */
async function insertForm(m: My, container: ObjectRef): Promise<InsertForm> {
  const plan = await planMysqlTable(m, container)
  const fields = plan.columns.map((c): InsertForm['fields'][number] => {
    const generated = c.generated !== ''
    const supplied = c.default !== null || c.autoIncrement || generated
    return {
      path: [c.name],
      nativeType: c.nativeType,
      nullable: c.nullable,
      default: c.default,
      // AUTO_INCREMENT numbers the column unless a value is given
      identity: c.autoIncrement ? 'by-default' : null,
      generated,
      initial: supplied ? 'default' : c.nullable ? 'null' : 'value',
      editable: !generated,
      native: { generatedKind: generated ? c.generated : null, extra: c.extra },
    }
  })
  return { container: plan.container, fields }
}

// ── Query results ──────────────────────────────────────────────────────────────────────────────

const HEX = '0123456789abcdef'

/** A value of a result as a value of an identity, by the rule `idValueOf` reads a protocol value with. */
function idValueOfCell(c: Cell | undefined): IdValue {
  if (typeof c === 'string') return ['s', c]
  if (c === null || c === undefined || !isBinaryCell(c)) return null
  let hex = ''
  for (const byte of Buffer.from(c.b64, 'base64')) hex += `${HEX[byte >> 4]}${HEX[byte & 15]}`
  return ['x', hex]
}

/**
 * The rows of a query result as records of the table they come from: addressed when the table has a
 * key and each of its columns is among the result's. A table without a key is addressed by the whole
 * row as the server compares it, which a result of chosen columns does not hold: its rows are not
 * records here.
 */
async function identify(
  m: My,
  container: ObjectRef,
  columns: readonly ColumnMeta[],
  rows: readonly (readonly Cell[])[],
): Promise<(RecordId | null)[]> {
  const plan = await planMysqlTable(m, container)
  const none = () => rows.map(() => null)
  if (plan.identity.kind !== 'key') return none()
  const a = tableAddress(m, container)
  const ofTable = (c: ColumnMeta, name: string): boolean => {
    if (c.source === null || c.source.path !== undefined || c.source.field !== name) return false
    const [db, table] = c.source.container.path
    return c.source.container.server === m.server && db?.name === a.db && table?.name === a.name
  }
  const at = plan.identity.columns.map((name) => columns.findIndex((c) => ofTable(c, name)))
  if (at.some((i) => i < 0)) return none()
  return rows.map((row) => {
    const values = at.map((i) => idValueOfCell(row[i]))
    return values.some((v) => v === null) ? null : mysqlKeyId(values)
  })
}

export function createMysqlDataPort(): DataPort {
  return {
    browse: (s, req) => browse(my(s), req),
    count: (s, req) => count(my(s), req),
    get: (s, container, id) => get(my(s), container, id),
    async preview(s, change) {
      const m = my(s)
      return compileAll(m, await planMysqlTable(m, change.container), change).map((c) => c.statement)
    },
    apply: (s, change, opts) => apply(my(s), change, opts),
    insertForm: (s, container) => insertForm(my(s), container),
    identify: (s, container, columns, rows) => identify(my(s), container, columns, rows),
  }
}
