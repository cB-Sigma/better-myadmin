import type { Representation, TypeGroup, TypeInfo } from '@bettermyadmin/engine-api'
import type { TypeCatalog } from '@bettermyadmin/engine-api/server'

type Operator = TypeInfo['operators'][number]
const o = (op: string, label: string, operands: Operator['operands']): Operator => ({ op, label, operands })

const NULLS = [
  o('isNull', 'is null or absent', 0),
  o('isNotNull', 'is not null', 0),
  o('exists', 'exists', 0),
  o('notExists', 'does not exist', 0),
]
const EQUAL = [o('eq', '=', 1), o('ne', '!=', 1), o('in', 'in', 'list'), o('notIn', 'not in', 'list')]
const ORDER = [
  o('lt', '<', 1),
  o('le', '<=', 1),
  o('gt', '>', 1),
  o('ge', '>=', 1),
  o('between', 'between', 2),
]
const TEXT = [
  o('contains', 'contains', 1),
  o('startsWith', 'starts with', 1),
  o('endsWith', 'ends with', 1),
  o('regex', 'matches', 1),
]

interface Spec {
  rep: Representation
  editor: TypeInfo['editor']
  operators: readonly Operator[]
  functions?: TypeInfo['functions']
  alignRight?: boolean
  description: string
}

export const TYPES: Readonly<Record<string, Spec>> = {
  int: {
    rep: 'integer',
    editor: 'number',
    operators: [...EQUAL, ...ORDER, ...NULLS],
    alignRight: true,
    description: '32-bit integer',
  },
  long: {
    rep: 'integer',
    editor: 'number',
    operators: [...EQUAL, ...ORDER, ...NULLS],
    alignRight: true,
    description: '64-bit integer',
  },
  double: {
    rep: 'float',
    editor: 'number',
    operators: [...EQUAL, ...ORDER, ...NULLS],
    alignRight: true,
    description: '64-bit floating point',
  },
  decimal: {
    rep: 'decimal',
    editor: 'number',
    operators: [...EQUAL, ...ORDER, ...NULLS],
    alignRight: true,
    description: '128-bit decimal',
  },
  string: {
    rep: 'text',
    editor: 'text',
    operators: [...EQUAL, ...ORDER, ...TEXT, ...NULLS],
    description: 'UTF-8 text',
  },
  bool: {
    rep: 'boolean',
    editor: 'checkbox',
    operators: [o('eq', '=', 1), o('ne', '!=', 1), ...NULLS],
    description: 'true or false',
  },
  date: {
    rep: 'timestamp',
    editor: 'datetime',
    operators: [...EQUAL, ...ORDER, ...NULLS],
    functions: [{ name: 'now()', takesValue: false }],
    description: 'UTC date and time, milliseconds',
  },
  timestamp: {
    rep: 'opaque',
    editor: 'text',
    operators: [...EQUAL, ...ORDER, ...NULLS],
    description: 'Internal timestamp (seconds:increment)',
  },
  objectId: {
    rep: 'opaque',
    editor: 'text',
    operators: [...EQUAL, ...ORDER, ...NULLS],
    functions: [{ name: 'new ObjectId()', takesValue: false }],
    description: '12-byte object id',
  },
  uuid: {
    rep: 'opaque',
    editor: 'text',
    operators: [...EQUAL, ...NULLS],
    functions: [{ name: 'new UUID()', takesValue: false }],
    description: 'UUID (binary subtype 4)',
  },
  binData: {
    rep: 'bytes',
    editor: 'binary',
    operators: [o('eq', '=', 1), o('ne', '!=', 1), ...NULLS],
    description: 'Binary data',
  },
  object: {
    rep: 'record',
    editor: 'json',
    operators: [o('eq', '=', 1), o('ne', '!=', 1), o('hasField', 'has the field', 1), ...NULLS],
    description: 'Embedded document',
  },
  array: {
    rep: 'array',
    editor: 'json',
    operators: [
      o('eq', '=', 1),
      o('ne', '!=', 1),
      o('has', 'has the element', 1),
      o('sizeIs', 'has length', 1),
      ...NULLS,
    ],
    description: 'Array',
  },
  regex: {
    rep: 'opaque',
    editor: 'text',
    operators: [o('eq', '=', 1), ...NULLS],
    description: 'Regular expression (/pattern/options)',
  },
  javascript: {
    rep: 'opaque',
    editor: 'textarea',
    operators: [o('eq', '=', 1), ...NULLS],
    description: 'JavaScript code',
  },
  null: { rep: 'opaque', editor: 'text', operators: NULLS, description: 'Null' },
  minKey: {
    rep: 'opaque',
    editor: 'text',
    operators: [o('eq', '=', 1), ...NULLS],
    description: 'Lowest value of the sort order',
  },
  maxKey: {
    rep: 'opaque',
    editor: 'text',
    operators: [o('eq', '=', 1), ...NULLS],
    description: 'Highest value of the sort order',
  },
}

const GROUPS: readonly [string, readonly string[]][] = [
  ['Numbers', ['int', 'long', 'double', 'decimal']],
  ['Text', ['string', 'regex', 'javascript']],
  ['Date and time', ['date', 'timestamp']],
  ['Identifiers', ['objectId', 'uuid']],
  ['Structure', ['object', 'array']],
  ['Other', ['bool', 'binData', 'null', 'minKey', 'maxKey']],
]

/** A field whose documents disagree about its type: every operator that takes a tagged operand. */
const MIXED: Spec = {
  rep: 'opaque',
  editor: 'text',
  operators: [...EQUAL, ...ORDER, ...NULLS],
  description: 'Values of several types',
}

export function typeInfo(nativeType: string): TypeInfo {
  const spec = nativeType === 'mixed' ? MIXED : TYPES[nativeType]
  if (spec === undefined) {
    return {
      nativeType,
      rep: 'opaque',
      editor: 'text',
      operators: [...EQUAL, ...NULLS],
      functions: [],
      alignRight: false,
    }
  }
  return {
    nativeType,
    rep: spec.rep,
    editor: spec.editor,
    operators: spec.operators,
    functions: spec.functions ?? [],
    alignRight: spec.alignRight ?? false,
  }
}

export const repOf = (nativeType: string): Representation => typeInfo(nativeType).rep

export function createTypeCatalog(): TypeCatalog {
  return {
    async list(): Promise<TypeGroup[]> {
      return GROUPS.map(([label, types]) => ({
        label,
        types: types.map((t) => ({ nativeType: t, description: (TYPES[t] as Spec).description })),
      }))
    },
    // synchronous in truth: the types of a document database are fixed; the port asks for a promise
    async describe(_s, _scope, nativeType) {
      return typeInfo(nativeType)
    },
  }
}
