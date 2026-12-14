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
import { binaryCell, isBinaryCell } from '@bettermyadmin/engine-api'
import type { DataPort, Session } from '@bettermyadmin/engine-api/server'
import { quoteName } from '@bettermyadmin/mssql-sql'
import { MSSQL_TSQL } from '../descriptor/index.ts'
import { type Column, type Plan, fieldOf, tablePlan } from './catalog.ts'
import type { Param } from './conn.ts'
import { MssqlEngineError, normaliseMssqlError } from './errors.ts'
import { MssqlParams, bindAs, compileMssqlFilter, paramOf } from './filter.ts'
import { mssqlReplacePreview as replacePreview, mssqlReplaceText as replaceText } from './replace.ts'
import { ms } from './session.ts'
import { UNARY_FUNCTIONS, VALUE_FUNCTIONS, baseName, specOf } from './types.ts'

/** Up to this many expected rows, `count` in mode 'auto' counts exactly. */
export const EXACT_COUNT_LIMIT = 50_000

// ── Record identities ───────────────────────────────────────────────────────────────────────────

/**
 * A record with a key: the key values as the server's text. A record without one: the values of
 * every comparable column as they were read; a change matches all of them, exactly, and takes one
 * row (`TOP (1)`). Nothing physical: `%%physloc%%` is undocumented and moves with the row.
 */
type Decoded = { kind: 'key'; values: string[] } | { kind: 'row'; values: (string | null)[] }

const encode = (payload: unknown): RecordId =>
  Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
const invalid = () => new MssqlEngineError('other', 'The record identity is not valid')

export function decodeRecordId(id: RecordId, p: Plan): Decoded {
  let parsed: unknown
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw invalid()
    parsed = JSON.parse(Buffer.from(id, 'base64url').toString('utf8'))
  } catch {
    throw invalid()
  }
  if (!Array.isArray(parsed)) throw invalid()
  const [tag, ...rest] = parsed as unknown[]
  const width = p.identity.kind === 'none' ? -1 : p.identity.columns.length
  if (
    tag === 'k' &&
    p.identity.kind === 'key' &&
    rest.length === width &&
    rest.every((v) => typeof v === 'string')
  )
    return { kind: 'key', values: rest as string[] }
  if (
    tag === 'r' &&
    p.identity.kind === 'row' &&
    rest.length === width &&
    rest.every((v) => v === null || typeof v === 'string')
  )
    return { kind: 'row', values: rest as (string | null)[] }
  throw invalid()
}

/** A value of an identity column as text of an id: bytes as base64, so a key of bytes stays addressable. */
const idText = (c: Cell): string | null =>
  c === null
    ? null
    : typeof c === 'string'
      ? `t${c}`
      : isBinaryCell(c)
        ? `b${c.b64}`
        : `t${JSON.stringify(c)}`
const idParam = (v: string): Param => (v.startsWith('b') ? Buffer.from(v.slice(1), 'base64') : v.slice(1))

export function idOf(p: Plan, values: ReadonlyMap<string, Cell>): RecordId | null {
  if (p.identity.kind === 'none') return null
  const vals = p.identity.columns.map((c) => idText(values.get(c) ?? null))
  if (p.identity.kind === 'key') return vals.some((v) => v === null) ? null : encode(['k', ...vals])
  return encode(['r', ...vals])
}

const TEXT_TYPES = new Set(['char', 'varchar', 'nchar', 'nvarchar'])

function whereId(p: Plan, d: Decoded, params: MssqlParams): string {
  if (p.identity.kind === 'none') throw invalid()
  const exact = p.identity.kind === 'row'
  return p.identity.columns
    .map((c, i) => {
      const v = d.values[i] ?? null
      if (v === null) return `${quoteName(c)} IS NULL`
      const base = p.byName.get(c)?.baseType ?? ''
      const param = bindAs(base, params.add(idParam(v)))
      if (exact && TEXT_TYPES.has(baseName(base))) {
        // A key is unique under the server's own equality, so `=` finds its record. A record
        // without a key must be matched exactly: under a case-insensitive collation 'a' = 'A',
        // and every collation ignores trailing spaces. A binary collation compares code points;
        // the length with a character appended counts the trailing spaces as well.
        const t = `CAST(${quoteName(c)} AS nvarchar(max))`
        return `(${t} COLLATE Latin1_General_100_BIN2 = ${param} AND LEN(${t} + N'.') = LEN(${param} + N'.'))`
      }
      return `${quoteName(c)} = ${param}`
    })
    .join(' AND ')
}

// ── Record versions ─────────────────────────────────────────────────────────────────────────────

/** A rowversion value as the version of a record: `0x` and sixteen hexadecimal digits. */
function versionOf(cell: Cell | undefined): string | undefined {
  if (cell == null || !isBinaryCell(cell)) return undefined
  return `0x${Buffer.from(cell.b64, 'base64').toString('hex').toUpperCase()}`
}

function whereVersion(p: Plan, version: string | undefined, params: MssqlParams): string {
  if (version === undefined) return ''
  if (p.rowversion === null)
    throw new MssqlEngineError('invalid-value', 'The container keeps no version of its records')
  if (!/^0x[0-9A-Fa-f]{16}$/.test(version))
    throw new MssqlEngineError('invalid-value', 'The record version is not valid')
  return ` AND ${quoteName(p.rowversion)} = ${params.add(Buffer.from(version.slice(2), 'hex'))}`
}

// ── Reading ─────────────────────────────────────────────────────────────────────────────────────

/** A column as the server's text (types.ts), from the table or from `inserted`. */
const textOf = (c: Column, at = '') => specOf(c.baseType).text(`${at}${quoteName(c.name)}`)

function columnOfField(p: Plan, c: Column): ColumnMeta {
  const spec = specOf(c.baseType)
  return {
    name: c.name,
    nativeType: c.nativeType,
    rep: spec.rep,
    nullable: c.nullable,
    source: { container: p.ref, field: c.name },
    ...(spec.readOnly !== undefined ? { readOnly: spec.readOnly } : {}),
  }
}

interface Selection {
  sql: string
  shown: Column[]
  /** After the shown columns: the identity columns, then the rowversion. */
  hidden: Column[]
  cut: Set<string>
}

const fieldColumn = (p: Plan, path: readonly string[]): Column => {
  const c = path.length === 1 ? p.byName.get(path[0] as string) : undefined
  if (c === undefined) throw new MssqlEngineError('not-found', `There is no field ${JSON.stringify(path)}`)
  return c
}

function selection(
  p: Plan,
  projection: readonly (readonly string[])[] | undefined,
  truncate?: number,
): Selection {
  const shown = (projection ?? p.columns.map((c) => [c.name])).map((path) => fieldColumn(p, path))
  const hidden = (p.identity.kind === 'none' ? [] : p.identity.columns).map((n) => p.byName.get(n) as Column)
  if (p.rowversion !== null) hidden.push(p.byName.get(p.rowversion) as Column)
  const cut = new Set<string>()
  const exprs = shown.map((c) => {
    if (truncate !== undefined && specOf(c.baseType).cut === true) {
      cut.add(c.name)
      // LEFT counts UTF-16 code units unless the collation knows supplementary characters: twice
      // the limit plus two keeps more than `truncate` characters either way, and the cut that
      // counts is made on what arrives, between characters
      return `LEFT(${textOf(c)}, ${2 * Math.trunc(truncate) + 2})`
    }
    return textOf(c)
  })
  // positional names: a key column shown and also read as identity would be named twice
  const sql = [...exprs, ...hidden.map((c) => textOf(c))].map((e, i) => `${e} AS [c${i}]`).join(', ')
  return { sql, shown, hidden, cut }
}

function record(p: Plan, sel: Selection, row: Cell[], truncate?: number): RecordData {
  const values = row.slice(0, sel.shown.length)
  const truncated: string[][] = []
  if (truncate !== undefined) {
    sel.shown.forEach((c, i) => {
      const v = values[i]
      if (!sel.cut.has(c.name) || typeof v !== 'string') return
      // by code points: a character outside the BMP is never cut in half
      const chars = Array.from(v)
      if (chars.length > truncate) {
        values[i] = chars.slice(0, truncate).join('')
        truncated.push([c.name])
      }
    })
  }
  const extra = new Map<string, Cell>()
  sel.hidden.forEach((c, i) => extra.set(c.name, row[sel.shown.length + i] ?? null))
  const version = p.rowversion === null ? undefined : versionOf(extra.get(p.rowversion))
  return {
    id: idOf(p, extra),
    values,
    ...(truncated.length > 0 ? { truncated } : {}),
    ...(version !== undefined ? { version } : {}),
  }
}

/** The ORDER BY of a page, and whether it is one the server repeats. */
function orderBy(
  p: Plan,
  sort: readonly { field: readonly string[]; dir: 'asc' | 'desc' }[],
): { sql: string; stable: boolean } {
  const terms = sort.map(
    (x) => `${quoteName(fieldColumn(p, x.field).name)} ${x.dir === 'desc' ? 'DESC' : 'ASC'}`,
  )
  if (terms.length > 0) return { sql: terms.join(', '), stable: true }
  // OFFSET … FETCH needs an ORDER BY: the key, or the order that says nothing
  if (p.identity.kind === 'key')
    return { sql: p.identity.columns.map((c) => `${quoteName(c)} ASC`).join(', '), stable: true }
  return { sql: '(SELECT NULL)', stable: false }
}

// ── Writing ─────────────────────────────────────────────────────────────────────────────────────

function valueExpr(c: Column, v: FieldValue, params: MssqlParams): string {
  if (v.useDefault === true) return 'DEFAULT'
  if (v.fn !== undefined) {
    if ((VALUE_FUNCTIONS[baseName(c.baseType)] ?? []).includes(v.fn)) return v.fn
    if (UNARY_FUNCTIONS.includes(v.fn) && specOf(c.baseType).rep === 'text')
      return `${v.fn}(${params.add(paramOf(v.value))})`
    throw new MssqlEngineError('syntax', `The function "${v.fn}" is not offered for ${c.nativeType}`)
  }
  return bindAs(c.baseType, params.add(paramOf(v.value)))
}

function writable(p: Plan, v: { field: readonly string[] }, explicitIdentity: boolean): Column {
  const c = fieldColumn(p, v.field)
  if (c.computed || c.rowversion)
    throw new MssqlEngineError('invalid-value', `The field "${c.name}" is computed by the server`)
  if (c.identity && !explicitIdentity)
    throw new MssqlEngineError(
      'invalid-value',
      `The field "${c.name}" is numbered by the server: it takes a value only in an insert that asks for it`,
    )
  return c
}

interface Statement {
  query: NativeQuery
  /** The statement answers the changed record's columns; otherwise the number of rows it took. */
  returns: boolean
}

/**
 * The changed record comes back through a table variable: `OUTPUT inserted.*` straight to the
 * client is refused on a table with enabled triggers (error 334), and `OUTPUT … INTO` works with
 * and without them.
 */
function outputInto(p: Plan): { declare: string; output: string; select: string } {
  // floats keep their own type, so the client prints them (as nvarchar they would keep 6 digits)
  const slot = (c: Column) => {
    const b = baseName(c.baseType)
    if (b === 'float' || b === 'real') return b
    return specOf(c.baseType).rep === 'bytes' ? 'varbinary(max)' : 'nvarchar(max)'
  }
  return {
    declare: `DECLARE @out TABLE (${p.columns.map((c, i) => `c${i} ${slot(c)}`).join(', ')});`,
    output: `OUTPUT ${p.columns.map((c) => textOf(c, 'inserted.')).join(', ')} INTO @out`,
    select: 'SELECT * FROM @out;',
  }
}

const query = (text: string, params: MssqlParams): NativeQuery => ({
  language: MSSQL_TSQL,
  text,
  params: params.values.map((v) => (v instanceof Uint8Array ? binaryCell(v) : v)),
})

export function compileMssqlChange(p: Plan, change: Change): Statement {
  const params = new MssqlParams()
  const target = p.qualified
  const top = p.identity.kind === 'row' ? 'TOP (1) ' : ''
  const out = outputInto(p)
  switch (change.op) {
    case 'insert': {
      const given = change.values.filter((v) => v.useDefault !== true)
      const explicit = change.explicitIdentity === true
      const cols = given.map((v) => writable(p, v, explicit))
      const values = given.map((v, i) => valueExpr(cols[i] as Column, v, params))
      const body =
        cols.length === 0
          ? `INSERT INTO ${target} ${out.output} DEFAULT VALUES;`
          : `INSERT INTO ${target} (${cols.map((c) => quoteName(c.name)).join(', ')}) ${out.output} VALUES (${values.join(', ')});`
      // the switch is the statement's own: set inside sp_executesql, it ends with it
      const numbered = explicit && cols.some((c) => c.identity)
      const text = numbered
        ? `${out.declare}\nSET IDENTITY_INSERT ${target} ON;\n${body}\nSET IDENTITY_INSERT ${target} OFF;\n${out.select}`
        : `${out.declare}\n${body}\n${out.select}`
      return { query: query(text, params), returns: true }
    }
    case 'update': {
      if (change.unset !== undefined && change.unset.length > 0)
        throw new MssqlEngineError('other', 'A column cannot be removed from a row')
      const d = decodeRecordId(change.id, p)
      const sets = change.set.map((v) => {
        const c = writable(p, v, false)
        return `${quoteName(c.name)} = ${valueExpr(c, v, params)}`
      })
      if (sets.length === 0) throw new MssqlEngineError('other', 'An update sets at least one field')
      const where = whereId(p, d, params) + whereVersion(p, change.version, params)
      const body = `UPDATE ${top}${target} SET ${sets.join(', ')} ${out.output} WHERE ${where};`
      return { query: query(`${out.declare}\n${body}\n${out.select}`, params), returns: true }
    }
    case 'delete': {
      const d = decodeRecordId(change.id, p)
      const where = whereId(p, d, params) + whereVersion(p, change.version, params)
      return {
        query: query(
          `DELETE ${top}FROM ${target} WHERE ${where};\nSELECT CONVERT(nvarchar(20), @@ROWCOUNT);`,
          params,
        ),
        returns: false,
      }
    }
    default:
      throw new MssqlEngineError('other', 'A row of a table cannot be replaced as a document')
  }
}

const paramsOf = (q: NativeQuery): Param[] =>
  (q.params ?? []).map((c) =>
    c !== null && isBinaryCell(c) ? Buffer.from(c.b64, 'base64') : (c as string | null),
  )

export async function mssqlInsertForm(s: Session, container: ObjectRef): Promise<InsertForm> {
  const p = await tablePlan(s, container)
  return {
    container,
    fields: p.columns.map((c) => {
      const f = fieldOf(c)
      const server = c.identity || c.computed || c.rowversion
      return {
        path: [c.name],
        nativeType: c.nativeType,
        nullable: c.nullable,
        default: c.default,
        identity: c.identity ? 'on-request' : null,
        generated: f.generated,
        initial: server || c.default !== null ? 'default' : c.nullable ? 'null' : 'value',
        // a numbered field takes a value in an insert that asks for it; a computed one never
        editable: !(c.computed || c.rowversion),
        ...(c.typeRef !== null ? { typeRef: c.typeRef } : {}),
      }
    }),
  }
}

export function createMssqlDataPort(): DataPort {
  return {
    replacePreview,
    replaceText,
    async browse(s, req) {
      const p = await tablePlan(s, req.container)
      if (!('offset' in req.page)) throw new MssqlEngineError('other', 'This engine pages by offset')
      const sel = selection(p, req.projection, req.truncate)
      const params = new MssqlParams()
      const where = compileMssqlFilter(req.filter, p.byName, params, true)
      const offset = Math.max(0, Math.trunc(req.page.offset))
      const limit = Math.max(1, Math.trunc(req.page.limit))
      const order = orderBy(p, req.sort)
      const rows = await ms(s).rows(
        `SELECT ${sel.sql} FROM ${p.qualified} WHERE ${where} ORDER BY ${order.sql}
          OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`,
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

    async count(s, req) {
      const p = await tablePlan(s, req.container)
      const exact = async (): Promise<Count> => {
        const params = new MssqlParams()
        const where = compileMssqlFilter(req.filter, p.byName, params, true)
        const r = await ms(s).row(
          `SELECT CONVERT(nvarchar(20), COUNT_BIG(*)) FROM ${p.qualified} WHERE ${where}`,
          params.values,
          'count',
        )
        return { value: Number(r?.[0] ?? 0), quality: 'exact' }
      }
      const estimate = async (): Promise<Count | null> => {
        const db = quoteName(req.container.path[0]?.name ?? '')
        const r = await ms(s).row(
          `SELECT CONVERT(nvarchar(20), SUM(rows)) FROM ${db}.sys.partitions WHERE object_id = @p0 AND index_id IN (0, 1)`,
          [p.objectId],
          'estimate',
        )
        return r?.[0] == null ? null : { value: Number(r[0]), quality: 'estimated' }
      }
      const mode = req.mode ?? 'auto'
      // statistics know nothing of a filter, and a view has no rows of its own
      if (mode === 'exact' || req.filter !== null || p.kind !== 'table') return exact()
      const e = await estimate()
      if (e === null) return exact()
      if (mode === 'estimate') return e
      return e.value <= (req.exactLimit ?? EXACT_COUNT_LIMIT) ? exact() : e
    },

    async get(s, container, id) {
      const p = await tablePlan(s, container)
      const d = decodeRecordId(id, p)
      const sel = selection(p, undefined)
      const params = new MssqlParams()
      const row = await ms(s).row(
        `SELECT TOP (1) ${sel.sql} FROM ${p.qualified} WHERE ${whereId(p, d, params)}`,
        params.values,
        'get',
      )
      return row === undefined ? null : record(p, sel, row)
    },

    async preview(s, change: ChangeSet) {
      const p = await tablePlan(s, change.container)
      return change.changes.map((c) => compileMssqlChange(p, c).query)
    },

    async apply(s, change: ChangeSet, opts = {}): Promise<ApplyResult> {
      const session = ms(s)
      const p = await tablePlan(s, change.container)
      // every statement is built before anything runs: a bad identity or field fails the whole set
      const statements = change.changes.map((c) => compileMssqlChange(p, c))
      const results: ApplyResult['results'] = statements.map(() => ({ affected: 0, id: null }))
      const executed: NativeQuery[] = []
      // all or nothing: a transaction of its own, or a savepoint inside the session's
      const nested = session.conn.inTransaction
      await session.rows(nested ? 'SAVE TRANSACTION bma_apply' : 'BEGIN TRANSACTION', undefined, 'apply')
      let failed = false
      for (const [i, st] of statements.entries()) {
        executed.push(st.query)
        try {
          const rows = await session.rows(st.query.text, paramsOf(st.query), 'apply')
          let result: ApplyResult['results'][number]
          if (st.returns) {
            const values = new Map<string, Cell>()
            p.columns.forEach((c, j) => values.set(c.name, rows[0]?.[j] ?? null))
            result = { affected: rows.length, id: rows.length > 0 ? idOf(p, values) : null }
            if (opts.returning === true && rows[0] !== undefined) {
              const version = p.rowversion === null ? undefined : versionOf(values.get(p.rowversion))
              result.record = {
                id: result.id,
                values: rows[0],
                ...(version !== undefined ? { version } : {}),
              }
            }
          } else {
            result = { affected: Number(rows[0]?.[0] ?? 0), id: null }
          }
          if (result.affected === 0) {
            const versioned = 'version' in (change.changes[i] as Change)
            throw new MssqlEngineError(
              'conflict',
              versioned
                ? 'The record was changed or removed after it was read'
                : 'The record is no longer there as it was read',
            )
          }
          results[i] = result
        } catch (e) {
          const error: EngineError | null = normaliseMssqlError(e, st.query.text)
          if (error === null) throw e
          results[i] = { affected: 0, id: null, error }
          failed = true
          break
        }
      }
      if (!failed) {
        if (!nested) await session.rows('COMMIT TRANSACTION', undefined, 'apply')
      } else {
        // an error may have ended the transaction already (XACT_ABORT, a severe error)
        await session.rows(
          nested
            ? 'IF XACT_STATE() = 1 ROLLBACK TRANSACTION bma_apply'
            : 'IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION',
          undefined,
          'apply',
        )
        for (const r of results) {
          if (r.error !== undefined) continue
          r.affected = 0
          r.id = null
          delete r.record
        }
      }
      return { atomicity: 'all', results, executed }
    },

    insertForm: mssqlInsertForm,
  }
}
