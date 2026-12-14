import type {
  ApplyResult,
  BrowsePage,
  Cell,
  Change,
  ChangeSet,
  ColumnMeta,
  Count,
  EngineError,
  FieldValue,
  InsertForm,
  NativeQuery,
  ObjectRef,
  RecordData,
  RecordId,
} from '@bettermyadmin/engine-api'
import { binaryCell, isTaggedCell, taggedCell } from '@bettermyadmin/engine-api'
import type { DataPort, Session } from '@bettermyadmin/engine-api/server'
import { quoteSqliteName } from '@bettermyadmin/sqlite-sql'
import { SQLITE_SQL, SQLITE_VALUE_KINDS } from '../descriptor/index.ts'
import { type Column, type Plan, sqliteTablePlan } from './catalog.ts'
import { SqliteEngineError, normaliseSqliteError } from './errors.ts'
import { SqliteParams, compileSqliteFilter } from './filter.ts'
import type { SqlValue } from './protocol.ts'
import { sqliteReplacePreview, sqliteReplaceText } from './replace.ts'
import { sq } from './session.ts'
import { UNARY_FUNCTIONS, VALUE_FUNCTIONS, sqliteBaseName } from './types.ts'
import { bindOf, cellOf, sqliteRealText } from './values.ts'

// ── Record identities ───────────────────────────────────────────────────────────────────────────

/**
 * The identity of a record (`Identity`, catalog.ts): the rowid where the key is the rowid, the
 * values of the primary key where there is one that is never NULL, and otherwise the rowid with a
 * fingerprint of the record's values. The rowid makes an edit of a record without a key exact (one
 * row, whatever others look like it); the fingerprint makes it safe (the row must still be the
 * record that was read).
 */
type Decoded =
  | { kind: 'alias'; rowid: bigint }
  | { kind: 'row'; rowid: bigint; fingerprint: string }
  /** Each value of the key as SQLite stores it. */
  | { kind: 'key'; values: SqlValue[] }

const encode = (payload: unknown): RecordId =>
  Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
const invalid = () => new SqliteEngineError('other', 'The record identity is not valid')

/** A key value with its storage class before it: 'i', 'f', 't', 'b'. */
const keyPart = (v: SqlValue): string | null =>
  v === null
    ? null
    : typeof v === 'bigint'
      ? `i${v}`
      : typeof v === 'number'
        ? `f${sqliteRealText(v)}`
        : typeof v === 'string'
          ? `t${v}`
          : `b${Buffer.from(v).toString('base64')}`

function keyValue(part: string): SqlValue {
  const body = part.slice(1)
  switch (part[0]) {
    case 'i':
      if (!/^-?\d+$/.test(body)) throw invalid()
      return BigInt(body)
    case 'f':
      return body === 'Inf'
        ? Number.POSITIVE_INFINITY
        : body === '-Inf'
          ? Number.NEGATIVE_INFINITY
          : Number(body)
    case 't':
      return body
    case 'b':
      return new Uint8Array(Buffer.from(body, 'base64'))
    default:
      throw invalid()
  }
}

export function decodeSqliteRecordId(id: RecordId, p: Plan): Decoded {
  let parsed: unknown
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw invalid()
    parsed = JSON.parse(Buffer.from(id, 'base64url').toString('utf8'))
  } catch {
    throw invalid()
  }
  if (!Array.isArray(parsed)) throw invalid()
  const [tag, ...rest] = parsed as unknown[]
  const rowid = (v: unknown): bigint => {
    if (typeof v !== 'string' || !/^-?\d+$/.test(v)) throw invalid()
    return BigInt(v)
  }
  if (tag === 'i' && p.identity.kind === 'alias' && rest.length === 1)
    return { kind: 'alias', rowid: rowid(rest[0]) }
  if (tag === 'r' && p.identity.kind === 'row' && rest.length === 2 && typeof rest[1] === 'string')
    return { kind: 'row', rowid: rowid(rest[0]), fingerprint: rest[1] }
  if (
    tag === 'k' &&
    p.identity.kind === 'key' &&
    rest.length === p.identity.columns.length &&
    rest.every((v) => typeof v === 'string' && v !== '')
  )
    return { kind: 'key', values: (rest as string[]).map(keyValue) }
  throw invalid()
}

/** The expressions that read the identity of a record, after the columns of a selection. */
function idExpressions(p: Plan): string[] {
  switch (p.identity.kind) {
    case 'none':
      return []
    case 'alias':
      return [p.identity.expr]
    case 'row':
      return [p.identity.expr, p.identity.fingerprint]
    default:
      return p.identity.columns.map((c) => quoteSqliteName(c))
  }
}

/** The columns a page is ordered by when nothing else says: the identity without what is no column. */
function idOrder(p: Plan): string[] {
  return p.identity.kind === 'row' ? [p.identity.expr] : idExpressions(p)
}

export function sqliteIdOf(p: Plan, values: readonly SqlValue[]): RecordId | null {
  switch (p.identity.kind) {
    case 'none':
      return null
    case 'alias':
      return typeof values[0] === 'bigint' ? encode(['i', String(values[0])]) : null
    case 'row':
      return typeof values[0] === 'bigint' && typeof values[1] === 'string'
        ? encode(['r', String(values[0]), values[1]])
        : null
    default: {
      const partsOf = values.map(keyPart)
      return partsOf.some((v) => v === null) ? null : encode(['k', ...partsOf])
    }
  }
}

function whereId(p: Plan, d: Decoded, params: SqliteParams): string {
  if (d.kind === 'alias' && p.identity.kind === 'alias') return `${p.identity.expr} = ${params.add(d.rowid)}`
  if (d.kind === 'row' && p.identity.kind === 'row')
    return `${p.identity.expr} = ${params.add(d.rowid)} AND ${p.identity.fingerprint} = ${params.add(d.fingerprint)}`
  if (d.kind === 'key' && p.identity.kind === 'key')
    return p.identity.columns
      .map((c, i) => `${quoteSqliteName(c)} = ${params.add(d.values[i] ?? null)}`)
      .join(' AND ')
  throw invalid()
}

// ── Reading ─────────────────────────────────────────────────────────────────────────────────────

/**
 * Whether a column takes a value of any storage class as it is given: every column of a table
 * that is not STRICT, and a column of type ANY in one that is. A STRICT table holds its other
 * columns to their declared type, a generated column is not written, a view takes nothing, and
 * the column that is the rowid holds integers whatever its table is.
 */
export function takesAnyClass(p: Plan, c: Column): boolean {
  if (p.kind !== 'table' || p.virtual || c.generated !== null) return false
  if (p.identity.kind === 'alias' && p.identity.expr === quoteSqliteName(c.name)) return false
  return !p.strict || sqliteBaseName(c.declared) === 'ANY'
}

function columnOfField(p: Plan, c: Column): ColumnMeta {
  return {
    name: c.name,
    nativeType: c.declared,
    rep: c.spec.rep,
    nullable: c.nullable,
    source: { container: p.ref, field: c.name },
    ...(takesAnyClass(p, c) ? { valueKinds: SQLITE_VALUE_KINDS } : {}),
  }
}

interface Selection {
  sql: string
  shown: Column[]
  cut: Set<string>
}

const fieldColumn = (p: Plan, path: readonly string[]): Column => {
  const c = path.length === 1 ? p.byName.get(path[0] as string) : undefined
  if (c === undefined) throw new SqliteEngineError('not-found', `There is no field ${JSON.stringify(path)}`)
  return c
}

function selection(
  p: Plan,
  projection: readonly (readonly string[])[] | undefined,
  truncate?: number,
): Selection {
  const shown = (projection ?? p.columns.map((c) => [c.name])).map((path) => fieldColumn(p, path))
  const cut = new Set<string>()
  const exprs = shown.map((c) => {
    const name = quoteSqliteName(c.name)
    if (truncate === undefined || c.spec.cut !== true) return name
    cut.add(c.name)
    // substr counts characters of text; one more than asked for says that the value was longer.
    // Any column can hold text, and only text is cut.
    return `CASE WHEN typeof(${name}) = 'text' THEN substr(${name}, 1, ${Math.trunc(truncate) + 1}) ELSE ${name} END`
  })
  return { sql: [...exprs, ...idExpressions(p)].join(', '), shown, cut }
}

function record(p: Plan, sel: Selection, row: readonly SqlValue[], truncate?: number): RecordData {
  const values: Cell[] = sel.shown.map((c, i) => cellOf(row[i] ?? null, c.spec.natural))
  const truncated: string[][] = []
  if (truncate !== undefined) {
    sel.shown.forEach((c, i) => {
      const v = values[i] as Cell
      const whole = typeof v === 'string' ? v : isTaggedCell(v) && v.t === 'text' ? v.v : null
      if (!sel.cut.has(c.name) || whole === null) return
      // by code points: a character outside the BMP is never cut in half
      const chars = Array.from(whole)
      if (chars.length > truncate) {
        const head = chars.slice(0, truncate).join('')
        values[i] = typeof v === 'string' ? head : taggedCell('text', head)
        truncated.push([c.name])
      }
    })
  }
  return {
    id: sqliteIdOf(p, row.slice(sel.shown.length)),
    values,
    ...(truncated.length > 0 ? { truncated } : {}),
  }
}

/** The ORDER BY of a page, and whether it is one SQLite repeats. */
function orderBy(
  p: Plan,
  sort: readonly { field: readonly string[]; dir: 'asc' | 'desc' }[],
): { sql: string; stable: boolean } {
  const terms = sort.map(
    (x) => `${quoteSqliteName(fieldColumn(p, x.field).name)} ${x.dir === 'desc' ? 'DESC' : 'ASC'}`,
  )
  // the identity after the sort: records that sort the same keep their order from page to page
  const tie = idOrder(p).map((e) => `${e} ASC`)
  if (terms.length > 0) return { sql: ` ORDER BY ${[...terms, ...tie].join(', ')}`, stable: true }
  if (tie.length > 0) return { sql: ` ORDER BY ${tie.join(', ')}`, stable: true }
  return { sql: '', stable: false }
}

// ── Writing ─────────────────────────────────────────────────────────────────────────────────────

function valueExpr(c: Column, v: FieldValue, params: SqliteParams): string {
  // SQLite has no DEFAULT keyword in an UPDATE: the column's default is written out
  if (v.useDefault === true) return c.default === null ? 'NULL' : `(${c.default})`
  if (v.fn !== undefined) {
    if ((VALUE_FUNCTIONS[c.spec.rep] ?? []).includes(v.fn)) return v.fn
    if (UNARY_FUNCTIONS.includes(v.fn) && c.spec.rep === 'text')
      return `${v.fn}(${params.add(bindOf(v.value, c.spec))})`
    throw new SqliteEngineError(
      'syntax',
      `The function "${v.fn}" is not offered for ${c.declared || 'this column'}`,
    )
  }
  return params.add(bindOf(v.value, c.spec))
}

function writable(p: Plan, v: { field: readonly string[] }): Column {
  const c = fieldColumn(p, v.field)
  if (c.generated !== null)
    throw new SqliteEngineError('invalid-value', `The field "${c.name}" is computed from other fields`)
  return c
}

interface Statement {
  query: NativeQuery
  params: SqlValue[]
  /** The statement answers the identity of each record it changed; otherwise only how many. */
  returns: boolean
}

const cellOfParam = (v: SqlValue): Cell =>
  v === null
    ? null
    : typeof v === 'bigint'
      ? taggedCell('integer', String(v))
      : typeof v === 'number'
        ? taggedCell('real', sqliteRealText(v))
        : typeof v === 'string'
          ? v
          : binaryCell(v)

const statement = (text: string, params: SqliteParams, returns: boolean): Statement => ({
  query: { language: SQLITE_SQL, text, params: params.values.map(cellOfParam) },
  params: params.values,
  returns,
})

export function compileSqliteChange(p: Plan, change: Change): Statement {
  if (p.kind !== 'table') throw new SqliteEngineError('other', 'The records of a view cannot be changed')
  if (p.virtual)
    throw new SqliteEngineError(
      'other',
      'The records of a virtual table are not changed here: it is browsed only',
    )
  // the session's connection was opened for what the person may do with the file: read-only unless
  // the rule grants them writing; the change is refused here as SQLite would refuse it
  if (p.readOnly) throw new SqliteEngineError('permission', 'This database is read-only for you')
  const params = new SqliteParams()
  const target = p.qualified
  const ids = idExpressions(p)
  // RETURNING gives the identity the record has after the change, also when the change moved it
  const returning = ids.length > 0 ? ` RETURNING ${ids.join(', ')}` : ''
  switch (change.op) {
    case 'insert': {
      const given = change.values.filter((v) => v.useDefault !== true)
      const cols = given.map((v) => writable(p, v))
      const values = given.map((v, i) => valueExpr(cols[i] as Column, v, params))
      const body =
        cols.length === 0
          ? `INSERT INTO ${target} DEFAULT VALUES`
          : `INSERT INTO ${target} (${cols.map((c) => quoteSqliteName(c.name)).join(', ')}) VALUES (${values.join(', ')})`
      return statement(`${body}${returning}`, params, ids.length > 0)
    }
    case 'update': {
      if (change.unset !== undefined && change.unset.length > 0)
        throw new SqliteEngineError('other', 'A column cannot be removed from a row')
      if (change.version !== undefined)
        throw new SqliteEngineError('invalid-value', 'The container keeps no version of its records')
      const d = decodeSqliteRecordId(change.id, p)
      const sets = change.set.map((v) => {
        const c = writable(p, v)
        return `${quoteSqliteName(c.name)} = ${valueExpr(c, v, params)}`
      })
      if (sets.length === 0) throw new SqliteEngineError('other', 'An update sets at least one field')
      return statement(
        `UPDATE ${target} SET ${sets.join(', ')} WHERE ${whereId(p, d, params)}${returning}`,
        params,
        true,
      )
    }
    case 'delete': {
      if (change.version !== undefined)
        throw new SqliteEngineError('invalid-value', 'The container keeps no version of its records')
      const d = decodeSqliteRecordId(change.id, p)
      return statement(`DELETE FROM ${target} WHERE ${whereId(p, d, params)}`, params, false)
    }
    default:
      throw new SqliteEngineError('other', 'A row of a table cannot be replaced as a document')
  }
}

export async function sqliteInsertForm(s: Session, container: ObjectRef): Promise<InsertForm> {
  const p = await sqliteTablePlan(s, container)
  return {
    container,
    fields: p.columns.map((c) => ({
      path: [c.name],
      nativeType: c.declared,
      nullable: c.nullable,
      default: c.default,
      identity: c.rowidAlias ? 'by-default' : null,
      generated: c.generated !== null,
      initial:
        c.generated !== null || c.rowidAlias || c.default !== null
          ? 'default'
          : c.nullable
            ? 'null'
            : 'value',
      editable: c.generated === null,
      ...(takesAnyClass(p, c) ? { valueKinds: SQLITE_VALUE_KINDS } : {}),
    })),
  }
}

export function createSqliteDataPort(): DataPort {
  async function read(s: Session, p: Plan, id: RecordId): Promise<RecordData | null> {
    const d = decodeSqliteRecordId(id, p)
    const sel = selection(p, undefined)
    const params = new SqliteParams()
    const [row] = await sq(s).rows(
      `SELECT ${sel.sql} FROM ${p.qualified} WHERE ${whereId(p, d, params)} LIMIT 1`,
      params.values,
      'get',
    )
    return row === undefined ? null : record(p, sel, row)
  }

  return {
    async browse(s, req) {
      const p = await sqliteTablePlan(s, req.container)
      if (!('offset' in req.page)) throw new SqliteEngineError('other', 'This engine pages by offset')
      const sel = selection(p, req.projection, req.truncate)
      const params = new SqliteParams()
      const where = compileSqliteFilter(req.filter, p.byName, params, true)
      const offset = Math.max(0, Math.trunc(req.page.offset))
      const limit = Math.max(1, Math.trunc(req.page.limit))
      const order = orderBy(p, req.sort)
      const rows = await sq(s).rows(
        `SELECT ${sel.sql} FROM ${p.qualified} WHERE ${where}${order.sql} LIMIT ${limit} OFFSET ${offset}`,
        params.values,
        'browse',
      )
      const page: BrowsePage = {
        columns: sel.shown.map((c) => columnOfField(p, c)),
        records: rows.map((r) => record(p, sel, r, req.truncate)),
        next: null,
        count: null,
        ...(order.stable ? {} : { unstableOrder: true }),
      }
      return page
    },

    // SQLite keeps no statistics of how many rows a table has: every count is a count
    async count(s, req): Promise<Count> {
      const p = await sqliteTablePlan(s, req.container)
      const params = new SqliteParams()
      const where = compileSqliteFilter(req.filter, p.byName, params, true)
      const [r] = await sq(s).rows(
        `SELECT count(*) FROM ${p.qualified} WHERE ${where}`,
        params.values,
        'count',
      )
      return { value: Number(r?.[0] ?? 0), quality: 'exact' }
    },

    async get(s, container, id) {
      return read(s, await sqliteTablePlan(s, container), id)
    },

    async preview(s, change: ChangeSet) {
      const p = await sqliteTablePlan(s, change.container)
      return change.changes.map((c) => compileSqliteChange(p, c).query)
    },

    async apply(s, change: ChangeSet, opts = {}): Promise<ApplyResult> {
      const session = sq(s)
      const p = await sqliteTablePlan(s, change.container)
      // every statement is built before anything runs: a bad identity or field fails the whole set
      const statements = change.changes.map((c) => compileSqliteChange(p, c))
      const results: ApplyResult['results'] = statements.map(() => ({ affected: 0, id: null }))
      const executed: NativeQuery[] = []
      // all or nothing: a savepoint is a transaction of its own outside one and a part of it inside
      await session.rows('SAVEPOINT bma_apply', [], 'apply')
      let failed = false
      for (const [i, st] of statements.entries()) {
        executed.push(st.query)
        let stale = false
        try {
          const out = await session.query(st.query.text, st.params, 'apply')
          const affected = st.returns ? out.rows.length : (out.changes ?? 0)
          if (affected === 0 && (change.changes[i] as Change).op !== 'insert') {
            // the identity matched nothing: the record was changed or removed since it was read
            stale = true
            throw new SqliteEngineError('conflict', 'The record is no longer there as it was read')
          }
          const id = st.returns && out.rows[0] !== undefined ? sqliteIdOf(p, out.rows[0]) : null
          const result: ApplyResult['results'][number] = {
            affected: Math.max(affected, out.changes ?? 0),
            id,
          }
          // read after the statement: triggers have run and generated values are what is stored
          if (opts.returning === true && id !== null) {
            const stored = await read(s, p, id)
            if (stored !== null) result.record = stored
          }
          results[i] = result
        } catch (e) {
          const error: EngineError | null = normaliseSqliteError(e, st.query.text)
          if (error === null) throw e
          results[i] = { affected: 0, id: null, error, ...(stale ? { stale: true as const } : {}) }
          failed = true
          break
        }
      }
      if (!failed) {
        try {
          await session.rows('RELEASE bma_apply', [], 'apply')
        } catch (e) {
          // what is checked when a transaction ends (a deferred foreign key, a lock needed to
          // commit) failed, and the savepoint is still open: nothing of the set stays. SQLite does
          // not say which change it was, so the last one carries the error.
          const error: EngineError | null = normaliseSqliteError(e, 'RELEASE bma_apply')
          const last = results[results.length - 1]
          if (error === null || last === undefined) throw e
          last.error = error
          failed = true
        }
      }
      if (failed) {
        // an error that ended the whole transaction (a full disk) has taken the savepoint with it
        await session.rows('ROLLBACK TO bma_apply', [], 'apply').catch(() => {})
        await session.rows('RELEASE bma_apply', [], 'apply').catch(() => {})
        for (const r of results) {
          if (r.error !== undefined) continue
          r.affected = 0
          r.id = null
          delete r.record
        }
      }
      return { atomicity: 'all', results, executed }
    },

    insertForm: sqliteInsertForm,
    replacePreview: sqliteReplacePreview,
    replaceText: sqliteReplaceText,
  }
}
