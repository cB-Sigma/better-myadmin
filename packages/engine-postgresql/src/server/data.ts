import type {
  ApplyOptions,
  ApplyResult,
  BrowsePage,
  BrowseRequest,
  Cell,
  Change,
  ChangeSet,
  ColumnMeta,
  Count,
  CountMode,
  EngineError,
  FieldPath,
  FieldValue,
  InsertForm,
  NativeQuery,
  ObjectRef,
  RecordData,
  RecordId,
} from '@bettermyadmin/engine-api'
import { isBinaryCell, refKey } from '@bettermyadmin/engine-api'
import type { DataPort, Session } from '@bettermyadmin/engine-api/server'
import { quoteIdentAlways, quoteQualifiedAlways } from '@bettermyadmin/pg-sql'
import { PG_SQL } from '../descriptor/index.ts'
import { type RelationId, relation } from './catalog.ts'
import { PgEngineError, normalisePgError, textParams } from './errors.ts'
import {
  type FilterColumn,
  PgParams,
  ROW,
  columnExpr,
  columnOf,
  compileFilter,
  compileSort,
  paramText,
} from './filter.ts'
import { type DecodedId, type IdentityPlan, decodeId, keyId, rowId } from './identity.ts'
import { replacePreview, replaceText } from './replace.ts'
import { type PgSession, RELKIND_KIND, type TextRow, byteaCell, pg } from './session.ts'
import {
  UNARY_FUNCTIONS,
  VALUE_FUNCTIONS,
  baseOf,
  hasEquality,
  hasOrdering,
  infoOfOid,
  qualifiedTypeName,
  readOnlyMember,
  repOf,
  typeRefMember,
} from './types.ts'

/** A column of a relation as the data port uses it. */
export interface DataColumn extends FilterColumn {
  attnum: number
  typeOid: number
  typmod: number
  /** `format_type` with the modifier: what the grid shows. */
  nativeType: string
  notNull: boolean
  /** '' none, 'a' GENERATED ALWAYS AS IDENTITY, 'd' BY DEFAULT. */
  identity: string
  /** '' none, 's' stored, 'v' virtual. */
  generated: string
  hasDefault: boolean
  /** Long values of this type can be cut for the grid: 'text' by characters, 'bytes' by bytes. */
  cut: 'text' | 'bytes' | null
  /** The role may read the column (SELECT on the relation or on the column). */
  readable: boolean
  meta: ColumnMeta
}

export interface RelationPlan {
  rel: RelationId
  /** `"schema"."name"` */
  qualified: string
  columns: DataColumn[]
  byName: Map<string, DataColumn>
  identity: IdentityPlan
}

/** Types whose text form is the same through a cast to text as through their output function, and can be long. */
const CUT_TEXT = new Set(['text', 'varchar', 'json', 'jsonb', 'xml', 'citext'])

/** `auto` counts exactly when the planner expects no more than this many rows, unless the request says how many. */
export const EXACT_COUNT_LIMIT = 50_000

const bad = (message: string) => new PgEngineError('other', message)

/** Columns and record identity of a relation, read from the catalogue for each request. */
export async function planRelation(s: PgSession, container: ObjectRef): Promise<RelationPlan> {
  const rel = await relation(s, container)
  if (!'rpvmf'.includes(rel.relkind)) throw bad('Only tables and views hold records')
  const rows = await s.rows(
    `SELECT a.attname, a.attnum, a.atttypid, a.atttypmod, pg_catalog.format_type(a.atttypid, a.atttypmod),
            tn.nspname, ty.typname, a.attnotnull, a.attidentity, a.attgenerated, a.atthasdef,
            en.nspname, el.typname,
            pg_catalog.has_column_privilege(a.attrelid, a.attnum, 'SELECT')
       FROM pg_catalog.pg_attribute a
       JOIN pg_catalog.pg_type ty ON ty.oid = a.atttypid
       JOIN pg_catalog.pg_namespace tn ON tn.oid = ty.typnamespace
       LEFT JOIN pg_catalog.pg_type el ON el.oid = ty.typelem AND ty.typcategory = 'A'
       LEFT JOIN pg_catalog.pg_namespace en ON en.oid = el.typnamespace
      WHERE a.attrelid = $1::pg_catalog.oid AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum`,
    [rel.oid],
    'data columns',
  )
  let types = await s.types()
  if (rows.some((r) => !types.byOid.has(Number(r[2])) && r[5] !== 'pg_catalog')) types = await s.types(true)
  const containerRef: ObjectRef = { server: container.server, path: container.path.slice(0, 3) }
  const columns: DataColumn[] = rows.map((r) => {
    const name = r[0] as string
    const typeOid = Number(r[2])
    const t = types.byOid.get(typeOid)
    const base = t === undefined ? undefined : baseOf(types, t)
    const typname = base?.typname ?? ''
    const isArray = base !== undefined && base.category === 'A' && base.elem !== 0
    const rep = t === undefined ? 'opaque' : repOf(types, t)
    const nativeType = qualifiedTypeName(s, types, typeOid, r[4] as string)
    return {
      name,
      attnum: Number(r[1]),
      typeOid,
      typmod: Number(r[3]),
      nativeType,
      cast: quoteQualifiedAlways(r[5] as string, r[6] as string),
      equality: t !== undefined && hasEquality(types, t),
      ordering: t !== undefined && hasOrdering(types, t),
      textual: base !== undefined && base.category === 'S' && !isArray,
      elementCast: r[11] != null && r[12] != null ? quoteQualifiedAlways(r[11], r[12]) : null,
      bytea: typname === 'bytea' && base?.schema === 'pg_catalog',
      operators: new Set(infoOfOid(types, typeOid, nativeType).operators.map((o) => o.op)),
      notNull: r[7] === 't',
      identity: r[8] ?? '',
      generated: r[9] ?? '',
      hasDefault: r[10] === 't',
      readable: r[13] !== 'f',
      cut:
        typname === 'bytea' && base?.schema === 'pg_catalog'
          ? 'bytes'
          : isArray || (CUT_TEXT.has(typname) && (base?.schema === 'pg_catalog' || typname === 'citext'))
            ? 'text'
            : null,
      meta: {
        name,
        nativeType,
        rep,
        ...typeRefMember(s, types, typeOid),
        ...readOnlyMember(types, typeOid),
        nullable: r[7] !== 't',
        source: { container: containerRef, field: name },
        native: { typeOid, typmod: Number(r[3]), tableOid: Number(rel.oid), attnum: Number(r[1]) },
      },
    }
  })
  const byName = new Map(columns.map((c) => [c.name, c]))

  let identity: IdentityPlan = { kind: 'none' }
  if (rel.relkind !== 'v') {
    const key = await s.row(
      `SELECT i.indisprimary,
              (SELECT pg_catalog.to_json(pg_catalog.array_agg(a.attname ORDER BY k.n))
                 FROM pg_catalog.unnest(i.indkey::pg_catalog.int2[]) WITH ORDINALITY AS k(attnum, n)
                 JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
                WHERE k.n <= i.indnkeyatts)
         FROM pg_catalog.pg_index i
        WHERE i.indrelid = $1::pg_catalog.oid AND i.indisunique AND i.indisvalid AND i.indimmediate
          AND i.indpred IS NULL AND i.indexprs IS NULL
          AND NOT EXISTS (
                SELECT 1 FROM pg_catalog.unnest(i.indkey::pg_catalog.int2[]) WITH ORDINALITY AS k(attnum, n)
                  JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
                 WHERE k.n <= i.indnkeyatts AND NOT a.attnotnull)
        ORDER BY i.indisprimary DESC, i.indnkeyatts, i.indexrelid
        LIMIT 1`,
      [rel.oid],
      'record identity',
    )
    if (key !== null && key[1] != null) {
      identity = { kind: 'key', columns: JSON.parse(key[1]) as string[], primary: key[0] === 't' }
    } else if (rel.relkind === 'r' || rel.relkind === 'p' || rel.relkind === 'm') {
      identity = { kind: 'row' }
    }
  }
  return { rel, qualified: quoteQualifiedAlways(rel.schema, rel.name), columns, byName, identity }
}

const text = (expr: string) => `${expr}::pg_catalog.text`
/** A digest of the row as read; compared again by every statement that addresses the row by its place. */
const DIGEST = `pg_catalog.md5((${ROW}.*)::pg_catalog.text)`

/** The select-list items that carry a record's identity, after the visible columns. */
function identityItems(plan: RelationPlan): string[] {
  if (plan.identity.kind === 'key') return plan.identity.columns.map((c) => text(columnExpr(c)))
  if (plan.identity.kind === 'row') {
    return [text(`${ROW}.tableoid::pg_catalog.oid`), text(`${ROW}.ctid`), DIGEST]
  }
  return []
}

function idOfRow(plan: RelationPlan, tail: readonly (string | null)[]): RecordId | null {
  if (plan.identity.kind === 'key') return keyId(tail as string[])
  if (plan.identity.kind === 'row') return rowId(tail[0] as string, tail[1] as string, tail[2] as string)
  return null
}

/** The WHERE condition that addresses one record. */
function whereId(plan: RelationPlan, id: RecordId, params: PgParams): string {
  const d: DecodedId = decodeId(id)
  if (plan.identity.kind === 'key' && d.kind === 'key') {
    const cols = plan.identity.columns
    if (d.values.length !== cols.length) throw bad('The record identity does not fit the key of the table')
    return cols
      .map((name, i) => {
        const col = plan.byName.get(name) as DataColumn
        return `${columnExpr(name)} = ${params.add(d.values[i] as string)}::${col.cast}`
      })
      .join(' AND ')
  }
  if (plan.identity.kind === 'row' && d.kind === 'row') {
    return (
      `${ROW}.tableoid = ${params.add(d.tableoid)}::pg_catalog.oid AND ${ROW}.ctid = ${params.add(d.ctid)}::pg_catalog.tid` +
      ` AND ${DIGEST} = ${params.add(d.digest)}`
    )
  }
  throw new PgEngineError(
    'conflict',
    'The record identity no longer fits the table: its keys have changed. Reload the page.',
  )
}

const query = (sql: string, params: PgParams): NativeQuery => ({
  language: PG_SQL,
  text: sql,
  ...(params.values.length > 0 ? { params: params.values } : {}),
})

function selectItem(col: DataColumn, truncate: number | undefined): string {
  const x = columnExpr(col.name)
  if (truncate === undefined || col.cut === null) return x
  // one more than asked for, so a cut value can be told from one of exactly that length
  return col.cut === 'bytes'
    ? `pg_catalog.substring(${x}, 1, ${truncate + 1})`
    : `pg_catalog.left(${text(x)}, ${truncate + 1})`
}

function toCell(col: DataColumn, value: string | null): Cell {
  return value !== null && col.bytea ? byteaCell(value) : value
}

const rawOptions = (s: PgSession) => ({
  allowRaw: true,
  standardConformingStrings: s.standardConformingStrings,
})

/**
 * A page of a relation. With `truncate`, a cut cell holds the first `truncate` characters (bytes
 * for binary) and its record names the field in `truncated`; the whole value comes from `get`.
 */
async function browse(s: PgSession, req: BrowseRequest): Promise<BrowsePage> {
  const plan = await planRelation(s, req.container)
  if (!('offset' in req.page)) throw bad('PostgreSQL pages by offset')
  const { offset, limit } = req.page
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 0) {
    throw bad('The page offset and limit must be whole numbers')
  }
  const shown =
    req.projection === undefined ? plan.columns : req.projection.map((f) => columnOf(plan.byName, f))
  if (shown.length === 0) throw bad('The relation has no columns to show')
  // without a way to fetch the whole value again, nothing is cut
  const truncate =
    req.truncate !== undefined && req.truncate > 0 && plan.identity.kind !== 'none'
      ? Math.floor(req.truncate)
      : undefined
  const params = new PgParams()
  const where = compileFilter(req.filter, plan.byName, params, rawOptions(s))
  const order = compileSort(req.sort, plan.byName)
  // a tie-break, so pages do not overlap: the key when there is one (index order is cheap), the row's place otherwise
  if (plan.identity.kind === 'key') {
    const sorted = new Set(req.sort.map((x) => x.field[0]))
    for (const c of plan.identity.columns) if (!sorted.has(c)) order.push(`${columnExpr(c)} ASC`)
  } else if (plan.identity.kind === 'row' && order.length > 0) {
    order.push(`${ROW}.tableoid ASC`, `${ROW}.ctid ASC`)
  }
  const sql =
    `SELECT ${[...shown.map((c) => selectItem(c, truncate)), ...identityItems(plan)].join(', ')}` +
    ` FROM ${plan.qualified} AS ${ROW}` +
    (where !== null ? ` WHERE ${where}` : '') +
    (order.length > 0 ? ` ORDER BY ${order.join(', ')}` : '') +
    ` LIMIT ${params.add(String(limit))}::pg_catalog.int8 OFFSET ${params.add(String(offset))}::pg_catalog.int8`
  const res = await s.q(sql, params.values, 'browse', true)
  const records: RecordData[] = res.rows.map((row: TextRow) => {
    const cut: FieldPath[] = []
    const values = shown.map((col, i) => {
      let v = row[i] ?? null
      if (truncate !== undefined && v !== null && col.cut === 'text' && v.length > truncate) {
        const chars = Array.from(v)
        if (chars.length > truncate) {
          v = chars.slice(0, truncate).join('')
          cut.push([col.name])
        }
      } else if (truncate !== undefined && v !== null && col.cut === 'bytes' && v.length > 2 + truncate * 2) {
        v = v.slice(0, 2 + truncate * 2)
        cut.push([col.name])
      }
      return toCell(col, v)
    })
    return {
      id: idOfRow(plan, row.slice(shown.length)),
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

/** The planner's row estimate for a query (the top node of EXPLAIN). */
async function plannedRows(s: PgSession, sql: string, params: PgParams): Promise<number | null> {
  const out = await s.value(`EXPLAIN (FORMAT JSON) ${sql}`, params.values, 'count estimate')
  if (out === null) return null
  const rows = (JSON.parse(out) as [{ Plan?: { 'Plan Rows'?: number } }])[0]?.Plan?.['Plan Rows']
  return typeof rows === 'number' ? Math.round(rows) : null
}

/**
 * The number of records a filter accepts. `auto` asks the planner first (the stored row estimate
 * of the table when there is no filter) and counts exactly only when that is cheap; a count over a
 * large table reads every row, and under row-level security it counts what the role may see.
 */
async function count(
  s: PgSession,
  req: Pick<BrowseRequest, 'container' | 'filter'> & { mode?: CountMode; exactLimit?: number },
): Promise<Count> {
  const limit = req.exactLimit ?? EXACT_COUNT_LIMIT
  const plan = await planRelation(s, req.container)
  const mode = req.mode ?? 'auto'
  const exact = async (): Promise<Count> => {
    const params = new PgParams()
    const where = compileFilter(req.filter, plan.byName, params, rawOptions(s))
    const sql = `SELECT pg_catalog.count(*) FROM ${plan.qualified} AS ${ROW}${where !== null ? ` WHERE ${where}` : ''}`
    return {
      value: Number((await s.q(sql, params.values, 'count', true)).rows[0]?.[0] ?? 0),
      quality: 'exact',
    }
  }
  if (mode === 'exact') return exact()
  let estimate: number | null = null
  if (req.filter === null && 'rm'.includes(plan.rel.relkind)) {
    // reltuples is -1 until the table has been vacuumed or analysed
    const stored = Number(
      await s.value(
        'SELECT c.reltuples FROM pg_catalog.pg_class c WHERE c.oid = $1::pg_catalog.oid',
        [plan.rel.oid],
        'count estimate',
      ),
    )
    if (stored >= 0) estimate = Math.round(stored)
  }
  if (estimate === null) {
    const params = new PgParams()
    const where = compileFilter(req.filter, plan.byName, params, rawOptions(s))
    try {
      estimate = await plannedRows(
        s,
        `SELECT 1 FROM ${plan.qualified} AS ${ROW}${where !== null ? ` WHERE ${where}` : ''}`,
        params,
      )
    } catch (e) {
      // a filter the server rejects must be reported, by the exact count below
      if (normalisePgError(e) === null) throw e
    }
  }
  if (mode === 'estimate') {
    return estimate === null ? { value: 0, quality: 'unknown' } : { value: estimate, quality: 'estimated' }
  }
  if (estimate === null || estimate <= limit) return exact()
  return { value: estimate, quality: 'estimated' }
}

async function get(s: PgSession, container: ObjectRef, id: RecordId): Promise<RecordData | null> {
  const plan = await planRelation(s, container)
  if (plan.identity.kind === 'none') return null
  const params = new PgParams()
  const where = whereId(plan, id, params)
  const sql =
    `SELECT ${[...plan.columns.map((c) => columnExpr(c.name)), ...identityItems(plan)].join(', ')}` +
    ` FROM ${plan.qualified} AS ${ROW} WHERE ${where}`
  const rows = (await s.q(sql, params.values, 'record', true)).rows
  if (rows.length !== 1) return null
  const row = rows[0] as TextRow
  return {
    id: idOfRow(plan, row.slice(plan.columns.length)),
    values: plan.columns.map((c, i) => toCell(c, row[i] ?? null)),
  }
}

/** The expression a field is set to. */
function valueExpr(plan: RelationPlan, fv: FieldValue, params: PgParams): { col: DataColumn; expr: string } {
  const col = columnOf(plan.byName, fv.field)
  if (col.generated !== '') throw bad(`"${col.name}" is a generated column: its value cannot be set`)
  if (fv.useDefault === true) return { col, expr: 'DEFAULT' }
  if (fv.fn !== undefined) {
    const fn = Object.hasOwn(VALUE_FUNCTIONS, fv.fn) ? VALUE_FUNCTIONS[fv.fn] : undefined
    if (fn === undefined) throw bad(`Unknown function "${fv.fn}"`)
    if (!UNARY_FUNCTIONS.has(fv.fn)) return { col, expr: fn('') }
    const arg = paramText(fv.value, col)
    if (arg === null) return { col, expr: 'NULL' }
    return { col, expr: fn(`${params.add(arg)}::pg_catalog.text`) }
  }
  const value = paramText(fv.value, col)
  return { col, expr: value === null ? 'NULL' : `${params.add(value)}::${col.cast}` }
}

/**
 * What each change returns: the identity the record has afterwards, after every column as stored
 * when the caller asked for the record (`ApplyOptions.returning`). A column the role may not read
 * (column privileges) is returned as NULL in its place: naming it would refuse the whole change.
 */
function returning(plan: RelationPlan, record: boolean): string {
  const items = [
    ...(record ? plan.columns.map((c) => (c.readable ? columnExpr(c.name) : 'NULL')) : []),
    ...identityItems(plan),
  ]
  return items.length > 0 ? ` RETURNING ${items.join(', ')}` : ''
}

/** One change as one statement. Nothing is run. */
export function compileChange(plan: RelationPlan, change: Change, opts: ApplyOptions = {}): NativeQuery {
  const params = new PgParams()
  const back = returning(plan, opts.returning === true)
  const target = `${plan.qualified} AS ${ROW}`
  switch (change.op) {
    case 'insert': {
      if (change.values.length === 0) return query(`INSERT INTO ${target} DEFAULT VALUES${back}`, params)
      const set = change.values.map((fv) => valueExpr(plan, fv, params))
      return query(
        `INSERT INTO ${target} (${set.map((x) => quoteIdentAlways(x.col.name)).join(', ')})` +
          ` VALUES (${set.map((x) => x.expr).join(', ')})${back}`,
        params,
      )
    }
    case 'update': {
      const set = change.set.map((fv) => valueExpr(plan, fv, params))
      for (const field of change.unset ?? []) {
        const col = columnOf(plan.byName, field)
        if (col.generated !== '') throw bad(`"${col.name}" is a generated column: its value cannot be set`)
        // a column has no "absent": it goes back to NULL, or to its default when it cannot be NULL
        set.push({ col, expr: col.notNull ? 'DEFAULT' : 'NULL' })
      }
      if (set.length === 0) throw bad('The update changes nothing')
      const assignments = set.map((x) => `${quoteIdentAlways(x.col.name)} = ${x.expr}`).join(', ')
      return query(
        `UPDATE ${target} SET ${assignments} WHERE ${whereId(plan, change.id, params)}${back}`,
        params,
      )
    }
    case 'delete':
      return query(`DELETE FROM ${target} WHERE ${whereId(plan, change.id, params)}`, params)
    case 'replace':
      throw bad('A table row is not replaced as a whole: update its columns')
    default:
      throw bad('Unknown change')
  }
}

function compileAll(plan: RelationPlan, change: ChangeSet, opts: ApplyOptions = {}): NativeQuery[] {
  const needsId = change.changes.some((c) => c.op !== 'insert')
  if (needsId && plan.identity.kind === 'none') {
    throw bad(
      `The records of this ${RELKIND_KIND[plan.rel.relkind] ?? 'relation'} cannot be addressed: it has no key`,
    )
  }
  return change.changes.map((c) => compileChange(plan, c, opts))
}

/**
 * Applies a change set in one transaction. Each update and delete must affect exactly one row;
 * anything else (the row was changed or removed since it was read, or a rule rewrote the statement)
 * rolls everything back. The identities returned are those the records have after the change; with
 * `returning`, each insert and update also returns the row as stored.
 */
async function apply(s: PgSession, change: ChangeSet, opts: ApplyOptions = {}): Promise<ApplyResult> {
  const plan = await planRelation(s, change.container)
  const statements = compileAll(plan, change, opts)
  const whole = opts.returning === true ? plan.columns.length : 0
  if (s.txStatus !== 'I') {
    throw new PgEngineError('conflict', 'The session has an open transaction: commit or roll it back first')
  }
  const results: ApplyResult['results'] = change.changes.map(() => ({ affected: 0, id: null }))
  if (statements.length === 0) return { atomicity: 'all', results, executed: [] }
  const done: ApplyResult['results'] = []
  let failed: { index: number; error: EngineError } | null = null
  await s.q('BEGIN', [], 'apply')
  try {
    for (const [i, st] of statements.entries()) {
      const op = (change.changes[i] as Change).op
      let res: Awaited<ReturnType<PgSession['q']>>
      try {
        res = await s.q(st.text, textParams(st.params), `apply ${op}`, true)
      } catch (e) {
        const error = normalisePgError(e, st.text)
        if (error === null) throw e
        failed = { index: i, error }
        break
      }
      const affected = res.rowCount ?? 0
      if (affected !== 1) {
        failed = {
          index: i,
          error: new PgEngineError(
            'conflict',
            affected === 0
              ? op === 'insert'
                ? 'The row was not inserted: a rule or trigger of the table discarded it'
                : 'The row was changed or removed after it was read: nothing was changed'
              : `The change would affect ${affected} rows instead of one: nothing was changed`,
            { statement: st.text },
          ).engineError,
        }
        break
      }
      const row = res.rows[0]
      if (op === 'delete' || row === undefined) done.push({ affected: 1, id: null })
      else {
        const id = idOfRow(plan, row.slice(whole))
        done.push({
          affected: 1,
          id,
          ...(whole > 0
            ? { record: { id, values: plan.columns.map((col, n) => toCell(col, row[n] ?? null)) } }
            : {}),
        })
      }
    }
    if (failed === null) await s.q('COMMIT', [], 'apply')
  } catch (e) {
    await s.q('ROLLBACK', [], 'apply').catch(() => {})
    throw e
  }
  if (failed !== null) {
    await s.q('ROLLBACK', [], 'apply')
    ;(results[failed.index] as ApplyResult['results'][number]).error = failed.error
    return { atomicity: 'all', results, executed: statements.slice(0, failed.index + 1) }
  }
  return { atomicity: 'all', results: done, executed: statements }
}

/** The insert form of a relation: one entry per column, in column order. */
export async function insertForm(session: Session, container: ObjectRef): Promise<InsertForm> {
  const s = pg(session)
  const plan = await planRelation(s, container)
  const defaults = new Map(
    (
      await s.rows(
        `SELECT d.adnum, pg_catalog.pg_get_expr(d.adbin, d.adrelid)
           FROM pg_catalog.pg_attrdef d WHERE d.adrelid = $1::pg_catalog.oid`,
        [plan.rel.oid],
        'insert defaults',
      )
    ).map((r) => [Number(r[0]), r[1] ?? null] as const),
  )
  const fields = plan.columns.map((c): InsertForm['fields'][number] => {
    const generated = c.generated === 's' ? 'stored' : c.generated === 'v' ? 'virtual' : null
    const identity = c.identity === 'a' ? 'always' : c.identity === 'd' ? 'by-default' : null
    // a generated column's expression is not a default
    const expr = generated === null ? (defaults.get(c.attnum) ?? null) : null
    const supplied = expr !== null || identity !== null || generated !== null
    return {
      path: [c.name],
      nativeType: c.nativeType,
      nullable: !c.notNull,
      default: expr,
      identity,
      generated: generated !== null,
      initial: supplied ? 'default' : c.notNull ? 'value' : 'null',
      // a raster or topology element is made by functions, not typed
      editable: generated === null && identity !== 'always' && c.meta.readOnly === undefined,
      ...(c.meta.typeRef != null ? { typeRef: c.meta.typeRef } : {}),
      native: { generatedKind: generated },
    }
  })
  return { container, fields }
}

export function createDataPort(): DataPort {
  return {
    browse: (session, req) => browse(pg(session), req),
    count: (session, req) => count(pg(session), req),
    get: (session, container, id) => get(pg(session), container, id),
    async preview(session, change) {
      return compileAll(await planRelation(pg(session), change.container), change)
    },
    apply: (session, change, opts) => apply(pg(session), change, opts),
    insertForm,
    identify: identifyRows,
    replacePreview,
    replaceText,
  }
}

const keyText = (cell: Cell | undefined): string | null => {
  if (cell === undefined || cell === null) return null
  if (typeof cell === 'string') return cell
  // a bytea key: the hex form the server reads back
  if (isBinaryCell(cell)) return `\\x${Buffer.from(cell.b64, 'base64').toString('hex')}`
  return null
}

/**
 * The identity of each row of a query result as a record of `container`, when the columns of the
 * container's addressing key are all among the result's columns; null for a row (or for all of
 * them) that cannot be addressed that way. A keyless table's rows are addressed by their place and
 * a digest of the whole row, which a query result does not carry: they are not identified.
 */
export async function identifyRows(
  session: Session,
  container: ObjectRef,
  columns: readonly ColumnMeta[],
  rows: readonly (readonly Cell[])[],
): Promise<(RecordId | null)[]> {
  const none = rows.map(() => null)
  const plan = await planRelation(pg(session), container)
  if (plan.identity.kind !== 'key') return none
  const want = refKey(container)
  const at = plan.identity.columns.map((name) =>
    columns.findIndex(
      (c) => c.source !== null && c.source.field === name && refKey(c.source.container) === want,
    ),
  )
  if (at.some((i) => i < 0)) return none
  return rows.map((row) => {
    const values = at.map((i) => keyText(row[i]))
    return values.every((v) => v !== null) ? keyId(values as string[]) : null
  })
}
