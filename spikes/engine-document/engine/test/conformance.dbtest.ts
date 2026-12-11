import { type Cell, type ObjectRef, ref } from '@bettermyadmin/engine-api'
import {
  type ConformanceTarget,
  type FixtureDefinition,
  type TypeSample,
  type TypedField,
  engineConformance,
} from '@bettermyadmin/engine-api/conformance'
import { MONGO_JSON, createDocumentEngine } from '../src/index.ts'
import { Admin, named, request } from './support.ts'

/**
 * The engine boundary's conformance suite against the spike. The engine runs in the one
 * configuration the suite can read at all: pages as tables, `_id` carried by the record identity
 * only, collections with a closed `$jsonSchema` validator so their fields are declared. What still
 * fails is listed in VIOLATIONS with the assumption of the suite it fails on.
 */
const DB = named('conformance')
const collection = (name: string): ObjectRef => ref(1, ['database', DB], ['collection', name])

const VIOLATIONS: Record<string, string> = JSON.parse(process.env.BMA_SPIKE_VIOLATIONS ?? 'null') ?? {
  'describes a container: fields in order, representations, keys':
    'every collection has the key `_id`; a field of the fixture can be a unique key but never the primary one',
  'follows a record whose key changes':
    'the identity is the immutable `_id`: it still addresses the record after any field changes',
  'edits records of a container without a key, one record at a time':
    'no collection is keyless and an identity does not change with the values; `edit.keyless` describes neither',
  'runs a native query and yields columns, rows and an end, in order and as plain data':
    'a command yields `documents`, which the suite does not accept in place of `columns` and `rows`',
}

const bytes = (...b: number[]): Cell => ({ b64: Buffer.from(b).toString('base64'), bytes: b.length })
const same = (...values: Cell[]): TypeSample[] => values.map((value) => ({ value }))
const tagged = (t: string, v: string): Cell => ({ t, v })

interface TypedSpec {
  /** The `bsonType` of the validator, when the listed name is not one. */
  bsonType?: string
  samples: TypeSample[]
  operands?: TypedField['operands']
}

const TYPED: Readonly<Record<string, TypedSpec>> = {
  int: { samples: same('-2147483648', '2147483647', '0') },
  long: { samples: same('-9223372036854775808', '9223372036854775807', '9007199254740993') },
  double: {
    samples: [
      ...same('1.5', '-0.25', '0.1', '5e-324', 'NaN', 'Infinity', '-Infinity'),
      { value: '1', stored: '1.0' },
    ],
  },
  decimal: { samples: same('0.1', '1.10', '123456789012345678901234567890.1234', 'NaN') },
  string: {
    samples: same('plain', 'tab\there', 'quo\'te "d" \\ %_', 'ünï ☃ 𝄞', ''),
    operands: { regex: '^pl' },
  },
  bool: { samples: same('true', 'false') },
  date: { samples: same('2024-02-29T23:59:59.123Z', '1969-12-31T23:59:59.999Z', '0001-01-01T00:00:00.000Z') },
  timestamp: { samples: same('1700000000:1') },
  objectId: { samples: same('507f1f77bcf86cd799439011') },
  // `bsonType` has no name for a UUID: the field is binary and the value says what it is
  uuid: { bsonType: 'binData', samples: same(tagged('uuid', '123e4567-e89b-12d3-a456-426614174000')) },
  binData: { samples: same(bytes(0, 1, 2, 255, 254, 39, 92), bytes(), bytes(65, 66, 67)) },
  object: {
    samples: same({
      map: { a: tagged('int', '1'), b: { list: [tagged('bool', 'true'), null, 'ü'] }, c: { map: {} } },
    }),
    operands: { hasField: 'a' },
  },
  array: {
    samples: same({ list: [tagged('int', '1'), tagged('double', '2.5'), 'x', { map: { k: null } }] }),
    operands: { sizeIs: '4', has: tagged('int', '1') },
  },
  regex: { samples: same('/^a.*b$/i') },
  javascript: { samples: same('function () { return 1 }') },
  minKey: { samples: same('MinKey') },
  maxKey: { samples: same('MaxKey') },
}

function target(): ConformanceTarget {
  const { engine } = createDocumentEngine({ shape: 'table', hideSystemKey: true })
  const admin = new Admin()
  const bson = (rep: 'integer' | 'text') => (rep === 'integer' ? 'int' : 'string')

  async function load(fixture: FixtureDefinition) {
    await admin.command(DB, { dropDatabase: 1 })
    for (const c of fixture.containers) {
      const properties: Record<string, unknown> = { _id: {} }
      for (const f of c.fields)
        properties[f.name] = { bsonType: f.nullable ? [bson(f.rep), 'null'] : bson(f.rep) }
      await admin.command(DB, {
        create: c.name,
        validator: {
          $jsonSchema: {
            bsonType: 'object',
            required: ['_id', ...c.fields.filter((f) => !f.nullable).map((f) => f.name)],
            additionalProperties: false,
            properties,
          },
        },
      })
      if (c.key !== null) {
        await admin.command(DB, {
          createIndexes: c.name,
          indexes: [{ key: Object.fromEntries(c.key.map((k) => [k, 1])), name: 'fixture_key', unique: true }],
        })
      }
      // `references` are not loaded: nothing in the server knows one collection refers to another
      const documents = c.records.map((r) =>
        Object.fromEntries(
          c.fields.map((f, i) => {
            const v = r[i] as string | null
            return [f.name, v === null ? null : f.rep === 'integer' ? { $numberInt: v } : v]
          }),
        ),
      )
      if (documents.length > 0) await admin.command(DB, { insert: c.name, documents })
    }
    return {
      namespace: ref(1, ['database', DB]),
      containers: Object.fromEntries(fixture.containers.map((c) => [c.name, collection(c.name)])),
    }
  }

  return {
    engine,
    request: (scope) => request(scope, `conformance-${process.pid}`),
    wrongCredentials: { user: named('nobody'), password: 'not-the-password' },
    load,
    async loadTyped(listed) {
      const fields: TypedField[] = []
      const skipped: { listed: string; reason: string }[] = []
      const properties: Record<string, unknown> = { _id: {}, k: { bsonType: 'int' } }
      for (const type of listed) {
        const spec = TYPED[type]
        if (spec === undefined) {
          skipped.push({
            listed: type,
            reason: type === 'null' ? 'a field of this type holds null and nothing else' : 'no samples',
          })
          continue
        }
        properties[`c_${type}`] = { bsonType: [spec.bsonType ?? type, 'null'] }
        fields.push({
          field: `c_${type}`,
          listed: type,
          samples: spec.samples,
          ...(spec.operands ? { operands: spec.operands } : {}),
        })
      }
      await admin.command(DB, { drop: 'typed' }).catch(() => {})
      await admin.command(DB, {
        create: 'typed',
        validator: {
          $jsonSchema: {
            bsonType: 'object',
            required: ['_id', 'k'],
            additionalProperties: false,
            properties,
          },
        },
      })
      await admin.command(DB, {
        createIndexes: 'typed',
        indexes: [{ key: { k: 1 }, name: 'fixture_key', unique: true }],
      })
      return { container: collection('typed'), key: 'k', fields, skipped }
    },
    async unload() {
      await admin.command(DB, { dropDatabase: 1 })
      await admin.stop()
    },
    native: {
      language: MONGO_JSON,
      selectOne: '{"aggregate": 1, "pipeline": [{"$documents": [{"one": 1}]}], "cursor": {}}',
      syntaxError: '{"find": ',
      slow: '{"find": "items", "filter": {"$where": "sleep(700); return true"}}',
      rawFilter: '{"qty": {"$gt": 250}}',
    },
  }
}

engineConformance('document (spike, MongoDB)', async () => target(), { violations: VIOLATIONS })
