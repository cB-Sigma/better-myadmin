import { REPRESENTATIONS, TYPE_EDITORS, ref } from '@bettermyadmin/engine-api'
import type { Session } from '@bettermyadmin/engine-api/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresqlEngine } from '../../src/server/index.ts'
import {
  OPERATORS,
  UNARY_FUNCTIONS,
  VALUE_FUNCTIONS,
  describeStatic,
  describeType,
} from '../../src/server/types.ts'
import { PLAIN, admin, dbScope, dropDatabase, freshDatabase, named, request } from './support.ts'

const DB = named('types')
const engine = createPostgresqlEngine()
let s: Session
const scope = ref(1, ['database', DB], ['schema', 'public'])

beforeAll(async () => {
  await freshDatabase(DB)
  await admin(
    DB,
    `CREATE SCHEMA "Odd Types";
     CREATE TYPE public.mood AS ENUM ('sad', 'ok', 'happy');
     CREATE DOMAIN public.posint AS integer CHECK (VALUE > 0);
     CREATE DOMAIN public.feeling AS public.mood;
     CREATE DOMAIN public.code AS varchar(8);
     CREATE TYPE public.pair AS (a int, b text);
     CREATE TYPE "Odd Types"."My ""Enum""" AS ENUM ('x', 'y');
     CREATE TYPE public.floatrange AS RANGE (subtype = float8);
     CREATE EXTENSION citext; CREATE EXTENSION hstore;
     CREATE TABLE public.t (a int);`,
  )
  s = await engine.connector.open(request(dbScope(DB), { creds: PLAIN }))
})
afterAll(async () => {
  s.release()
  await engine.connector.closeAll()
  await dropDatabase(DB)
})

describe('type list', () => {
  it('groups the built-in types and adds those of the database', async () => {
    const groups = await engine.types.list(s, ref(1, ['database', DB]))
    const by = Object.fromEntries(groups.map((g) => [g.label, g.types.map((t) => t.nativeType)]))
    expect(by.Numeric).toEqual(expect.arrayContaining(['integer', 'bigint', 'numeric', 'serial']))
    expect(by['Date and time']).toContain('timestamp with time zone')
    expect(by.Enumerated).toEqual(['"Odd Types"."My ""Enum"""', 'mood'])
    expect(by.Domains).toEqual(['code', 'feeling', 'posint'])
    expect(by.Composite).toEqual(['pair'])
    expect(by['Extension and other types']).toEqual(
      expect.arrayContaining(['citext', 'hstore', 'floatrange']),
    )
    // row types of tables and array types are not offered as such
    const all = groups.flatMap((g) => g.types.map((t) => t.nativeType))
    expect(all).not.toContain('t')
    expect(all.some((n) => n.endsWith('[]'))).toBe(false)
    expect(new Set(all).size).toBe(all.length)
  })
})

describe('type description', () => {
  it('maps every built-in type to a representation, an editor, operators and functions', async () => {
    const cases: [string, string, string][] = [
      ['smallint', 'integer', 'number'],
      ['bigint', 'integer', 'number'],
      ['numeric(10,2)', 'decimal', 'number'],
      ['double precision', 'float', 'number'],
      ['boolean', 'boolean', 'checkbox'],
      ['character varying(20)', 'text', 'text'],
      ['character(3)', 'text', 'text'],
      ['text', 'text', 'textarea'],
      ['uuid', 'text', 'text'],
      ['bytea', 'bytes', 'binary'],
      ['date', 'date', 'date'],
      ['time with time zone', 'time', 'time'],
      ['timestamp(3) without time zone', 'timestamp', 'datetime'],
      ['timestamp with time zone', 'timestamp', 'datetime'],
      ['interval', 'interval', 'text'],
      ['json', 'json', 'json'],
      ['jsonb', 'json', 'json'],
      ['integer[]', 'array', 'text'],
      ['numeric(10,2)[]', 'array', 'text'],
      ['inet', 'opaque', 'text'],
      ['int4range', 'opaque', 'text'],
      ['point', 'opaque', 'text'],
      ['tsvector', 'opaque', 'text'],
    ]
    for (const [native, rep, editor] of cases) {
      for (const info of [await engine.types.describe(s, scope, native), await describeType(s, native)]) {
        expect([info.nativeType, info.rep, info.editor], native).toEqual([native, rep, editor])
        expect(REPRESENTATIONS).toContain(info.rep)
        expect(TYPE_EDITORS).toContain(info.editor)
        expect(info.operators.length).toBeGreaterThan(0)
        for (const op of info.operators) expect(OPERATORS.get(op.op)).toEqual(op)
        for (const fn of info.functions) {
          expect(VALUE_FUNCTIONS).toHaveProperty([fn.name])
          expect(fn.takesValue, fn.name).toBe(UNARY_FUNCTIONS.has(fn.name))
        }
      }
    }
  })

  it('offers operators by what the type supports', async () => {
    const ops = async (t: string) => (await describeType(s, t)).operators.map((o) => o.op)
    expect(await ops('integer')).toEqual(expect.arrayContaining(['eq', 'lt', 'between', 'in', 'isNull']))
    expect(await ops('integer')).not.toContain('like')
    expect(await ops('text')).toEqual(
      expect.arrayContaining(['like', 'ilike', 'contains', 'regex', 'eq', 'lt']),
    )
    expect(await ops('boolean')).toEqual(['isTrue', 'isFalse', 'isNull', 'isNotNull'])
    expect(await ops('integer[]')).toEqual(
      expect.arrayContaining(['arrayContains', 'arrayOverlaps', 'anyEq']),
    )
    // json and point have no ordering; they are still filtered, as text
    expect(await ops('json')).not.toContain('lt')
    expect(await ops('point')).not.toContain('lt')
    expect(await ops('point')).toContain('eq')
    expect(await ops('jsonb')).toContain('contains')
  })

  it('aligns numbers right and offers functions that fit', async () => {
    expect((await describeType(s, 'numeric')).alignRight).toBe(true)
    expect((await describeType(s, 'money')).alignRight).toBe(true)
    expect((await describeType(s, 'text')).alignRight).toBe(false)
    expect((await describeType(s, 'uuid')).functions).toEqual([
      { name: 'gen_random_uuid()', takesValue: false },
    ])
    expect((await describeType(s, 'timestamp with time zone')).functions).toContainEqual({
      name: 'now()',
      takesValue: false,
    })
    expect((await describeType(s, 'date')).functions).toEqual([{ name: 'current_date', takesValue: false }])
    expect((await describeType(s, 'text')).functions).toContainEqual({ name: 'md5', takesValue: true })
  })

  it('resolves enums, domains, composites and extension types of the database', async () => {
    expect(await describeType(s, 'mood')).toMatchObject({
      rep: 'enum',
      editor: 'select',
      enumValues: ['sad', 'ok', 'happy'],
    })
    expect(await describeType(s, 'public.mood')).toMatchObject({ rep: 'enum' })
    expect(await describeType(s, '"Odd Types"."My ""Enum"""')).toMatchObject({
      rep: 'enum',
      enumValues: ['x', 'y'],
    })
    expect(await describeType(s, 'posint')).toMatchObject({
      rep: 'integer',
      editor: 'number',
      alignRight: true,
    })
    expect(await describeType(s, 'feeling')).toMatchObject({
      rep: 'enum',
      enumValues: ['sad', 'ok', 'happy'],
    })
    expect(await describeType(s, 'code')).toMatchObject({ rep: 'text' })
    expect(await describeType(s, 'pair')).toMatchObject({ rep: 'record', editor: 'text' })
    expect(await describeType(s, 'citext')).toMatchObject({ rep: 'text', editor: 'textarea' })
    expect(await describeType(s, 'hstore')).toMatchObject({ rep: 'opaque', editor: 'text' })
    expect(await describeType(s, 'mood[]')).toMatchObject({ rep: 'array' })
    expect(await describeType(s, 'floatrange')).toMatchObject({ rep: 'opaque' })
  })

  it('never fails: an unknown type is opaque and edits as text', async () => {
    for (const native of ['no_such_type', '', 'weird type (with, stuff)[]', '"', 't']) {
      const a = await engine.types.describe(s, scope, native)
      const b = await describeType(s, native)
      for (const info of native.endsWith('[]') ? [] : [a, b]) {
        expect(info).toMatchObject({ nativeType: native, rep: 'opaque', editor: 'text' })
        expect(info.operators.map((o) => o.op)).toEqual(expect.arrayContaining(['eq', 'isNull']))
      }
    }
    // the catalogue of the connection knows the types of its database; the static table does not
    expect((await engine.types.describe(s, scope, 'mood')).rep).toBe('enum')
    expect((await engine.types.describe(s, scope, 'mood')).enumValues).toEqual(['sad', 'ok', 'happy'])
    expect(describeStatic('mood').rep).toBe('opaque')
  })
})
