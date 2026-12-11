import {
  type Cell,
  type Filter,
  type FilterTest,
  isFilterAnd,
  isFilterNot,
  isFilterOr,
  isFilterRaw,
} from '@bettermyadmin/engine-api'
import { MONGO_JSON } from './descriptor.ts'
import { type Ejson, canonical, fromCell } from './ejson.ts'
import { DocumentEngineError } from './errors.ts'
import { type CollectionSchema, checkField, dotted, typeAt } from './schema.ts'
import { typeInfo } from './types.ts'

/** A query document that matches nothing, and one that matches everything. */
const NOTHING: Ejson = { $nor: [{}] }
const ALL: Ejson = {}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')

/** Operators that run JavaScript on the server: never taken from a raw filter. */
const FORBIDDEN = new Set(['$where', '$function', '$accumulator'])

function refuseJavascript(v: Ejson): void {
  if (Array.isArray(v)) {
    for (const x of v) refuseJavascript(x)
    return
  }
  if (v !== null && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (FORBIDDEN.has(k)) throw new DocumentEngineError('permission', `A raw filter cannot use ${k}`)
      refuseJavascript(x)
    }
  }
}

function test(f: FilterTest, schema: CollectionSchema): Ejson {
  checkField(schema, f.field)
  const key = dotted(f.field)
  const declared = typeAt(schema, f.field)
  // a field no schema describes takes any operator: what it holds is not known until it is read
  if (declared !== undefined && !typeInfo(declared).operators.some((x) => x.op === f.op)) {
    throw new DocumentEngineError(
      'other',
      `No operator "${f.op}" for the field "${key}" (${declared ?? 'no declared type'})`,
    )
  }
  const value = (cell: Cell | undefined): Ejson => {
    if (cell === undefined) throw new DocumentEngineError('other', `The operator "${f.op}" needs a value`)
    return fromCell(cell, declared)
  }
  const text = (cell: Cell | undefined): string => {
    if (typeof cell !== 'string') throw new DocumentEngineError('other', `The operator "${f.op}" takes text`)
    return cell
  }
  const list = (n?: number): Ejson[] => {
    if (f.values === undefined || f.values.length === 0 || (n !== undefined && f.values.length !== n)) {
      throw new DocumentEngineError('other', `The operator "${f.op}" needs ${n ?? 'at least one'} value(s)`)
    }
    return f.values.map((c) => fromCell(c, declared))
  }
  switch (f.op) {
    case 'eq':
      return { [key]: { $eq: value(f.value) } }
    case 'ne':
      return { [key]: { $ne: value(f.value) } }
    case 'lt':
      return { [key]: { $lt: value(f.value) } }
    case 'le':
      return { [key]: { $lte: value(f.value) } }
    case 'gt':
      return { [key]: { $gt: value(f.value) } }
    case 'ge':
      return { [key]: { $gte: value(f.value) } }
    case 'in':
      return { [key]: { $in: list() } }
    case 'notIn':
      return { [key]: { $nin: list() } }
    case 'between': {
      const [low, high] = list(2) as [Ejson, Ejson]
      return { [key]: { $gte: low, $lte: high } }
    }
    case 'isNull':
      return { [key]: { $eq: null } }
    case 'isNotNull':
      return { [key]: { $ne: null } }
    case 'exists':
      return { [key]: { $exists: true } }
    case 'notExists':
      return { [key]: { $exists: false } }
    case 'contains':
      return { [key]: { $regex: escapeRegex(text(f.value)) } }
    case 'startsWith':
      return { [key]: { $regex: `^${escapeRegex(text(f.value))}` } }
    case 'endsWith':
      return { [key]: { $regex: `${escapeRegex(text(f.value))}$` } }
    case 'regex':
      return { [key]: { $regex: text(f.value) } }
    case 'hasField':
      return { [`${key}.${dotted([text(f.value)])}`]: { $exists: true } }
    case 'has':
      if (f.value === undefined) throw new DocumentEngineError('other', 'The operator "has" needs a value')
      return { [key]: { $elemMatch: { $eq: fromCell(f.value) } } }
    case 'sizeIs': {
      const n = text(f.value)
      if (!/^\d+$/.test(n)) throw new DocumentEngineError('other', 'A length is a whole number')
      return { [key]: { $size: { $numberInt: n } } }
    }
    default:
      throw new DocumentEngineError('other', `No operator "${f.op}"`)
  }
}

/** A filter tree as a query document. Values never pass through text: they go in as typed values. */
export function compileFilter(filter: Filter | null, schema: CollectionSchema): Ejson {
  if (filter === null) return ALL
  if (isFilterAnd(filter))
    return filter.and.length === 0 ? ALL : { $and: filter.and.map((f) => compileFilter(f, schema)) }
  if (isFilterOr(filter))
    return filter.or.length === 0 ? NOTHING : { $or: filter.or.map((f) => compileFilter(f, schema)) }
  if (isFilterNot(filter)) return { $nor: [compileFilter(filter.not, schema)] }
  if (isFilterRaw(filter)) {
    if (filter.raw.language !== MONGO_JSON) {
      throw new DocumentEngineError('other', `No query language "${filter.raw.language}"`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(filter.raw.text)
    } catch (e) {
      throw new DocumentEngineError(
        'syntax',
        `Not a query document: ${(e as Error).message}`,
        filter.raw.text,
      )
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new DocumentEngineError('syntax', 'A raw filter is one query document', filter.raw.text)
    }
    const doc = canonical(parsed as Ejson)
    refuseJavascript(doc)
    return doc
  }
  return test(filter, schema)
}
