import type {
  ApplyResult,
  BrowsePage,
  Cell,
  CellMap,
  Change,
  ColumnMeta,
  Count,
  EngineError,
  FieldPath,
  FieldValue,
  InsertForm,
  NativeQuery,
  ObjectRef,
  RecordData,
} from '@bettermyadmin/engine-api'
import { changeSetIssues } from '@bettermyadmin/engine-api'
import type { DataPort, Session } from '@bettermyadmin/engine-api/server'
import { address } from './catalog.ts'
import { type DocumentSession, own } from './connector.ts'
import { MONGO_JSON } from './descriptor.ts'
import { type Ejson, fromCell, fromCellMap, numberOf, toCell, toCellMap } from './ejson.ts'
import { DocumentEngineError, normaliseError, writeError } from './errors.ts'
import { compileFilter } from './filter.ts'
import { newObjectId, newUuid, parseRecordId, recordId } from './identity.ts'
import {
  type CollectionSchema,
  type SchemaOptions,
  checkField,
  collectionSchema,
  dotted,
  typeAt,
} from './schema.ts'
import { repOf, typeInfo } from './types.ts'

export interface DataOptions extends SchemaOptions {
  /**
   * 'table': a page has columns (the fields of the description) and each record a list of cells.
   * 'documents': a page has no columns and each record is its document, every value self-describing.
   * The port has no way for a request to choose (see the findings), so the engine is built with one.
   */
  shape: 'table' | 'documents'
}

type Doc = Record<string, Ejson>

const isObject = (v: unknown): v is Doc => v !== null && typeof v === 'object' && !Array.isArray(v)

/** The value at a path inside a document; undefined when the document has no such field. */
function at(doc: Doc, path: FieldPath): Ejson | undefined {
  let v: Ejson | undefined = doc
  for (const part of path) {
    if (!isObject(v) || !Object.hasOwn(v, part)) return undefined
    v = v[part]
  }
  return v
}

/** Cuts text longer than `max` characters, anywhere in a cell; records the paths that were cut. */
function cut(cell: Cell, max: number, path: string[], cutPaths: FieldPath[]): Cell {
  if (typeof cell === 'string') {
    const chars = Array.from(cell)
    if (chars.length <= max) return cell
    cutPaths.push(path)
    return chars.slice(0, max).join('')
  }
  if (cell !== null && 'map' in cell) {
    const out: Record<string, Cell> = {}
    for (const [k, v] of Object.entries(cell.map)) out[k] = cut(v, max, [...path, k], cutPaths)
    return { map: out }
  }
  if (cell !== null && 'list' in cell)
    return { list: cell.list.map((v, i) => cut(v, max, [...path, String(i)], cutPaths)) }
  return cell
}

interface Columns {
  meta: ColumnMeta[]
  paths: FieldPath[]
  types: (string | undefined)[]
}

function columnsOf(
  container: ObjectRef,
  schema: CollectionSchema,
  projection: readonly FieldPath[] | undefined,
): Columns {
  const paths = projection ?? schema.fields.filter((f) => f.path.length === 1).map((f) => f.path)
  const types = paths.map((p) => typeAt(schema, p))
  return {
    paths: [...paths],
    types,
    meta: paths.map((p, i) => {
      const field = schema.fields.find((f) => JSON.stringify(f.path) === JSON.stringify(p))
      return {
        name: p.join('.'),
        nativeType: types[i] ?? 'mixed',
        rep: repOf(types[i] ?? 'mixed'),
        nullable: field?.nullable ?? null,
        // `source.field` is one name: a nested field has nowhere to say its path (see the findings)
        source: { container, field: p.join('.') },
      }
    }),
  }
}

function record(
  doc: Doc,
  shape: DataOptions['shape'],
  columns: Columns,
  truncate: number | undefined,
): RecordData {
  const id = Object.hasOwn(doc, '_id') ? recordId(doc._id as Ejson) : null
  const cutPaths: FieldPath[] = []
  let values: Cell[] | CellMap
  if (shape === 'table') {
    values = columns.paths.map((p, i) => {
      const v = at(doc, p)
      // a field the document does not have reads as null: a list of cells has no "absent"
      const cell = v === undefined ? null : toCell(v, columns.types[i])
      return truncate === undefined ? cell : cut(cell, truncate, [...p], cutPaths)
    })
  } else {
    const map = toCellMap(doc)
    values = truncate === undefined ? map : (cut({ map }, truncate, [], cutPaths) as { map: CellMap }).map
  }
  return { id, values, ...(cutPaths.length > 0 ? { truncated: cutPaths } : {}) }
}

/** The functions of the type catalogue, by the name `FieldValue.fn` takes. */
const FUNCTIONS: Readonly<Record<string, () => Ejson>> = {
  'new ObjectId()': newObjectId,
  'new UUID()': newUuid,
  'now()': () => ({ $date: { $numberLong: String(Date.now()) } }),
}

function storedValue(fv: FieldValue, schema: CollectionSchema): Ejson {
  if (fv.fn !== undefined) {
    const fn = Object.hasOwn(FUNCTIONS, fv.fn) ? FUNCTIONS[fv.fn] : undefined
    const type = typeAt(schema, fv.field)
    const offered = type === undefined || typeInfo(type).functions.some((f) => f.name === fv.fn)
    if (fn === undefined || !offered)
      throw new DocumentEngineError('other', `No function "${fv.fn}" for this field`)
    return fn()
  }
  return fromCell(fv.value, typeAt(schema, fv.field))
}

function setAt(doc: Doc, path: FieldPath, value: Ejson): void {
  let target = doc
  for (const part of path.slice(0, -1)) {
    if (!isObject(target[part])) target[part] = {}
    target = target[part] as Doc
  }
  target[path[path.length - 1] as string] = value
}

interface Compiled {
  command: Doc
  /** The identity the record has once the command has run; null for a delete. */
  id: string | null
  /** The command must find its record: none found is a conflict. */
  mustMatch: boolean
}

function compile(change: Change, coll: string, schema: CollectionSchema): Compiled {
  switch (change.op) {
    case 'insert': {
      const doc: Doc = {}
      for (const fv of change.values) {
        checkField(schema, fv.field)
        if (fv.useDefault === true) continue
        setAt(doc, fv.field, storedValue(fv, schema))
      }
      const withId: Doc = Object.hasOwn(doc, '_id') ? doc : { _id: newObjectId(), ...doc }
      return {
        command: { insert: coll, documents: [withId] },
        id: recordId(withId._id as Ejson),
        mustMatch: false,
      }
    }
    case 'update': {
      const _id = parseRecordId(change.id)
      const $set: Doc = {}
      const $unset: Doc = {}
      for (const fv of change.set) {
        checkField(schema, fv.field)
        if (fv.useDefault === true)
          throw new DocumentEngineError('other', 'A field of a document has no default to go back to')
        $set[dotted(fv.field)] = storedValue(fv, schema)
      }
      for (const path of change.unset ?? []) {
        checkField(schema, path)
        $unset[dotted(path)] = ''
      }
      const u: Doc = {
        ...(Object.keys($set).length > 0 ? { $set } : {}),
        ...(Object.keys($unset).length > 0 ? { $unset } : {}),
      }
      return { command: { update: coll, updates: [{ q: { _id }, u }] }, id: change.id, mustMatch: true }
    }
    case 'replace': {
      const _id = parseRecordId(change.id)
      for (const name of Object.keys(change.record)) checkField(schema, [name])
      const { _id: _dropped, ...rest } = fromCellMap(change.record)
      return {
        command: { update: coll, updates: [{ q: { _id }, u: { _id, ...rest } }] },
        id: change.id,
        mustMatch: true,
      }
    }
    case 'delete': {
      const _id = parseRecordId(change.id)
      return {
        command: { delete: coll, deletes: [{ q: { _id }, limit: { $numberInt: '1' } }] },
        id: null,
        mustMatch: true,
      }
    }
  }
}

const shown = (command: Doc): NativeQuery => ({ language: MONGO_JSON, text: JSON.stringify(command) })

export function createDataPort(opts: DataOptions): DataPort {
  async function open(s: Session, container: ObjectRef) {
    const { db, coll } = address(container)
    const session = own(s)
    return { db, coll, session, schema: await collectionSchema(session, db, coll, opts) }
  }

  async function fetchOne(
    session: DocumentSession,
    db: string,
    coll: string,
    _id: Ejson,
  ): Promise<Doc | null> {
    const res = await session.call<{ docs: Doc[] }>(
      'find',
      { db, coll, filter: { _id }, limit: 1 },
      { find: coll, filter: { _id }, limit: 1 },
    )
    return res.docs[0] ?? null
  }

  const port: DataPort = {
    async browse(s, req): Promise<BrowsePage> {
      const { db, coll, session, schema } = await open(s, req.container)
      if (!('offset' in req.page)) throw new DocumentEngineError('other', 'This engine pages by offset')
      const filter = compileFilter(req.filter, schema)
      for (const p of [...req.sort.map((x) => x.field), ...(req.projection ?? [])]) checkField(schema, p)
      const sort: [string, 1 | -1][] = req.sort.map((x) => [dotted(x.field), x.dir === 'asc' ? 1 : -1])
      // a sort that leaves ties would let two pages disagree about their order
      if (sort.length > 0 && !sort.some(([f]) => f === '_id')) sort.push(['_id', 1])
      const columns = columnsOf(req.container, schema, req.projection)
      const projection =
        opts.shape === 'table'
          ? Object.fromEntries([['_id', 1], ...columns.paths.map((p) => [dotted(p), 1])])
          : req.projection === undefined
            ? undefined
            : Object.fromEntries([['_id', 1], ...req.projection.map((p) => [dotted(p), 1])])
      const { offset, limit } = req.page
      const params = { db, coll, filter, sort, skip: offset, limit, ...(projection ? { projection } : {}) }
      const res = await session.call<{ docs: Doc[] }>('find', params, {
        find: coll,
        filter,
        ...(sort.length > 0 ? { sort: Object.fromEntries(sort) } : {}),
        skip: offset,
        limit,
        ...(projection ? { projection } : {}),
      })
      const records = res.docs.map((d) => record(d, opts.shape, columns, req.truncate))
      const ended = records.length < limit && (records.length > 0 || offset === 0)
      return {
        columns: opts.shape === 'table' ? columns.meta : null,
        records,
        next: null,
        count: ended ? { value: offset + records.length, quality: 'exact' } : null,
      }
    },

    async count(s, req): Promise<Count> {
      const { db, coll, session, schema } = await open(s, req.container)
      const filter = compileFilter(req.filter, schema)
      const mode = req.mode ?? 'auto'
      if (mode !== 'exact' && req.filter === null) {
        const res = await session.call<{ value: number }>(
          'count',
          { db, coll, estimate: true },
          { count: coll },
        )
        return { value: res.value, quality: 'estimated' }
      }
      const res = await session.call<{ value: number }>(
        'count',
        { db, coll, filter },
        { count: coll, query: filter },
      )
      return { value: res.value, quality: 'exact' }
    },

    async get(s, container, id): Promise<RecordData | null> {
      const { db, coll, session, schema } = await open(s, container)
      const doc = await fetchOne(session, db, coll, parseRecordId(id))
      return doc === null ? null : record(doc, opts.shape, columnsOf(container, schema, undefined), undefined)
    },

    async preview(s, change): Promise<NativeQuery[]> {
      const issues = changeSetIssues(change)
      if (issues.length > 0)
        throw new DocumentEngineError('other', `${issues[0]?.path}: ${issues[0]?.message}`)
      const { coll, schema } = await open(s, change.container)
      return change.changes.map((c) => shown(compile(c, coll, schema).command))
    },

    async apply(s, change, applyOpts = {}): Promise<ApplyResult> {
      const issues = changeSetIssues(change)
      if (issues.length > 0)
        throw new DocumentEngineError('other', `${issues[0]?.path}: ${issues[0]?.message}`)
      const { db, coll, session, schema } = await open(s, change.container)
      if (schema.kind === 'view') throw new DocumentEngineError('permission', 'A view cannot be changed')
      // every change is compiled before the first one runs: a change set that cannot be carried out
      // as asked changes nothing
      const compiled = change.changes.map((c) => compile(c, coll, schema))
      const results: ApplyResult['results'] = []
      const executed: NativeQuery[] = []
      let failed = false
      for (const c of compiled) {
        if (failed) {
          results.push({ affected: 0, id: null })
          continue
        }
        const query = shown(c.command)
        let error: EngineError | undefined
        let affected = 0
        try {
          const res = await session.command(db, c.command)
          executed.push(query)
          const result = res.result ?? {}
          const errors = result.writeErrors
          if (Array.isArray(errors) && errors.length > 0) {
            const first = errors[0] as Doc
            error = writeError(numberOf(first.code), String(first.errmsg), query.text)
          } else {
            affected = numberOf(result.n)
            if (c.mustMatch && affected === 0) {
              error = {
                ...writeError(0, 'The record is gone: it was removed after it was read', query.text),
                kind: 'conflict',
                code: null,
              }
            }
          }
        } catch (e) {
          const normal = normaliseError(e)
          if (normal === null) throw e
          error = normal
        }
        if (error !== undefined) {
          failed = true
          results.push({ affected: 0, id: null, error })
          continue
        }
        const entry: ApplyResult['results'][number] = { affected, id: c.id }
        if (applyOpts.returning === true && c.id !== null) {
          const doc = await fetchOne(session, db, coll, parseRecordId(c.id))
          if (doc !== null)
            entry.record = record(doc, opts.shape, columnsOf(change.container, schema, undefined), undefined)
        }
        results.push(entry)
      }
      // without a replica set there are no transactions: each change stands on its own
      return { atomicity: 'each', results, executed }
    },

    async insertForm(s, container): Promise<InsertForm> {
      const { schema } = await open(s, container)
      return {
        container,
        fields: schema.fields
          .filter((f) => f.path.length === 1)
          .map((f) => {
            const key = f.path[0] === '_id'
            return {
              path: f.path,
              nativeType: f.type,
              nullable: f.nullable,
              default: null,
              // the server numbers nothing, but a document without `_id` is given an object id
              identity: key ? ('by-default' as const) : null,
              generated: false,
              initial: key
                ? ('default' as const)
                : f.nullable === false
                  ? ('value' as const)
                  : ('null' as const),
              editable: true,
              native: f.native,
            }
          }),
      }
    },
  }
  return port
}
