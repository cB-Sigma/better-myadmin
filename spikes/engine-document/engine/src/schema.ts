import type { FieldPath } from '@bettermyadmin/engine-api'
import type { DocumentSession } from './connector.ts'
import { type Ejson, typeOf } from './ejson.ts'
import { DocumentEngineError } from './errors.ts'

/** How many documents a description is inferred from. */
export const SAMPLE_SIZE = 100
/** How deep inside documents fields are listed. */
const MAX_DEPTH = 3

export interface FieldSpec {
  path: FieldPath
  /** A BSON type name, or 'mixed' when the documents disagree or nothing declares one. */
  type: string
  nullable: boolean | null
  comment: string | null
  native: Record<string, unknown>
}

export interface CollectionSchema {
  kind: 'collection' | 'view'
  /** 'declared': a `$jsonSchema` validator lists the fields. 'inferred': sampled documents do. */
  provenance: 'declared' | 'inferred' | 'none'
  /** The validator forbids fields it does not list. */
  closed: boolean
  fields: FieldSpec[]
  /** Every top-level field the validator declares, the key included. */
  declared: ReadonlySet<string>
  validator: Ejson | null
}

export interface SchemaOptions {
  /** Leave `_id` out of the fields: it is carried by the record identity alone. */
  hideSystemKey: boolean
}

const isObject = (v: unknown): v is Record<string, Ejson> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

function declaredFields(
  schema: Record<string, Ejson>,
  prefix: string[],
  depth: number,
  out: FieldSpec[],
): void {
  const properties = schema.properties
  if (!isObject(properties)) return
  const required = Array.isArray(schema.required) ? schema.required.map(String) : []
  for (const [name, spec] of Object.entries(properties)) {
    const s = isObject(spec) ? spec : {}
    const types = (Array.isArray(s.bsonType) ? s.bsonType : s.bsonType === undefined ? [] : [s.bsonType]).map(
      String,
    )
    const real = types.filter((t) => t !== 'null')
    const path = [...prefix, name]
    out.push({
      path,
      type: real.length === 1 ? (real[0] as string) : types.length === 1 ? 'null' : 'mixed',
      nullable: types.includes('null') || !required.includes(name),
      comment: typeof s.description === 'string' ? s.description : null,
      native: { declaredTypes: types, required: required.includes(name) },
    })
    if (depth < MAX_DEPTH && real.length === 1 && real[0] === 'object')
      declaredFields(s, path, depth + 1, out)
  }
}

function inferFields(docs: readonly Record<string, Ejson>[]): FieldSpec[] {
  const seen = new Map<
    string,
    { path: string[]; types: Map<string, number>; count: number; parentCount: number }
  >()
  const visit = (doc: Record<string, Ejson>, prefix: string[], depth: number) => {
    for (const [name, value] of Object.entries(doc)) {
      const path = [...prefix, name]
      const key = JSON.stringify(path)
      let entry = seen.get(key)
      if (entry === undefined) {
        entry = { path, types: new Map(), count: 0, parentCount: 0 }
        seen.set(key, entry)
      }
      const type = typeOf(value).type
      entry.types.set(type, (entry.types.get(type) ?? 0) + 1)
      entry.count++
      if (type === 'object' && depth < MAX_DEPTH) visit(value as Record<string, Ejson>, path, depth + 1)
    }
  }
  for (const doc of docs) visit(doc, [], 1)
  return [...seen.values()].map((e) => {
    const real = [...e.types.keys()].filter((t) => t !== 'null')
    const parent =
      e.path.length === 1 ? docs.length : (seen.get(JSON.stringify(e.path.slice(0, -1)))?.count ?? 0)
    return {
      path: e.path,
      type: real.length === 1 ? (real[0] as string) : real.length === 0 ? 'null' : 'mixed',
      nullable: e.types.has('null') || e.count < parent,
      comment: null,
      native: {
        types: Object.fromEntries(e.types),
        presence: parent === 0 ? 0 : e.count / parent,
        sampled: docs.length,
      },
    }
  })
}

/** What is known about a collection's fields; a not-found error when the collection is not there. */
export async function collectionSchema(
  s: DocumentSession,
  db: string,
  coll: string,
  opts: SchemaOptions,
): Promise<CollectionSchema> {
  const listed = await s.call<{ collections: Record<string, Ejson>[] }>(
    'listCollections',
    { db, name: coll },
    { listCollections: 1, filter: { name: coll } },
  )
  const info = listed.collections[0]
  if (info === undefined) throw new DocumentEngineError('not-found', `No collection "${coll}" in "${db}"`)
  const kind = info.type === 'view' ? 'view' : 'collection'
  const options = isObject(info.options) ? info.options : {}
  const validator = isObject(options.validator) ? options.validator : null
  const jsonSchema = validator !== null && isObject(validator.$jsonSchema) ? validator.$jsonSchema : null
  const visible = (fields: FieldSpec[]) =>
    opts.hideSystemKey ? fields.filter((f) => !(f.path.length === 1 && f.path[0] === '_id')) : fields
  if (jsonSchema !== null && isObject(jsonSchema.properties)) {
    const fields: FieldSpec[] = []
    declaredFields(jsonSchema, [], 1, fields)
    return {
      kind,
      provenance: 'declared',
      closed: jsonSchema.additionalProperties === false,
      fields: visible(fields),
      declared: new Set(Object.keys(jsonSchema.properties)),
      validator,
    }
  }
  const sample = await s.call<{ docs: Record<string, Ejson>[] }>(
    'find',
    { db, coll, limit: SAMPLE_SIZE },
    { find: coll, limit: SAMPLE_SIZE },
  )
  const fields = inferFields(sample.docs)
  return {
    kind,
    provenance: fields.length === 0 ? 'none' : 'inferred',
    closed: false,
    fields: visible(fields),
    declared: new Set(),
    validator,
  }
}

/** The key of a field in a query or update document; refuses a name dot notation cannot address. */
export function dotted(path: FieldPath): string {
  for (const part of path) {
    if (part === '' || part.includes('.') || part.startsWith('$') || part.includes('\u0000')) {
      throw new DocumentEngineError(
        'other',
        `The field name ${JSON.stringify(part)} cannot be addressed in a query`,
      )
    }
  }
  return path.join('.')
}

/** The type a bare text value has for a field, when the schema knows one. */
export function typeAt(schema: CollectionSchema, path: FieldPath): string | undefined {
  if (path.length === 1 && path[0] === '_id') {
    const declared = schema.fields.find((f) => f.path.length === 1 && f.path[0] === '_id')
    return declared?.type
  }
  const key = JSON.stringify(path)
  return schema.fields.find((f) => JSON.stringify(f.path) === key)?.type
}

/** Refuses a field a closed schema does not declare. */
export function checkField(schema: CollectionSchema, path: FieldPath): void {
  dotted(path)
  if (schema.closed && !schema.declared.has(path[0] as string)) {
    throw new DocumentEngineError(
      'other',
      `The collection declares no field "${path[0]}" and allows no others`,
    )
  }
}
