import { describe, expect, it } from 'vitest'
import {
  blankConstraint,
  composeConstraint,
  constraintComplete,
  parseConstraint,
} from '../src/server/objects/parts/constraint.ts'
import {
  definitionText,
  partsSpec,
  putTogether,
  shapeOf,
  takeApart,
} from '../src/server/objects/parts/index.ts'
import { composeIndexColumns, parseIndexColumns } from '../src/server/objects/parts/indexColumns.ts'
import {
  blankRoutine,
  composeRoutine,
  identityArguments,
  parseRoutine,
  routineComplete,
  routineIdentity,
  routineKey,
} from '../src/server/objects/parts/routine.ts'
import {
  canon,
  closing,
  lossless,
  plainName,
  splitTop,
  sqlName,
} from '../src/server/objects/parts/sqltext.ts'
import fixtures from './fixtures/definitions.json' with { type: 'json' }

// definitions as PostgreSQL 19 prints them for the objects of its own regression database

describe('reading SQL text', () => {
  it('finds the bracket that closes one, past quotes and dollar-quoted text', () => {
    expect(closing("(a, ')', b) rest", 0)).toBe(11)
    expect(closing('(x $$ ) $$ y) z', 0)).toBe(13)
    expect(closing('("a)b") z', 0)).toBe(7)
    expect(closing('(never', 0)).toBe(-1)
  })
  it('splits a list at its own commas only', () => {
    expect(splitTop('a, lower(b, \'x,y\'), "c,d"')).toEqual(['a', "lower(b, 'x,y')", '"c,d"'])
    expect(splitTop('')).toEqual([])
  })
  it('quotes a name only when it has to', () => {
    expect(sqlName('customer_id')).toBe('customer_id')
    expect(sqlName('Order')).toBe('"Order"')
    expect(sqlName('user')).toBe('"user"')
    expect(sqlName('a"b')).toBe('"a""b"')
    expect(plainName('"a""b"')).toBe('a"b')
    expect(plainName('plain')).toBe('plain')
  })
  it('compares text without its layout', () => {
    expect(canon('FOREIGN KEY (a)  REFERENCES t (id);')).toBe('FOREIGN KEY(a)REFERENCES t(id)')
    expect(lossless('UNIQUE (a, b)', 'UNIQUE(a,b)')).toBe(true)
    expect(lossless('UNIQUE (a, b)', 'UNIQUE (a)')).toBe(false)
  })
})

describe('a constraint as parts', () => {
  it('reads and writes a foreign key with all its clauses', () => {
    const def =
      'FOREIGN KEY (customer_id, "Region") REFERENCES shop.customers(id, region) MATCH FULL ON UPDATE CASCADE ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED NOT VALID'
    const p = parseConstraint(def)
    expect(p).toEqual({
      type: 'foreign',
      columns: ['customer_id', 'Region'],
      refSchema: 'shop',
      refTable: 'customers',
      refColumns: ['id', 'region'],
      matchFull: true,
      onUpdate: 'cascade',
      onDelete: 'null',
      deferrable: 'deferred',
      notValid: true,
    })
    expect(composeConstraint(p as never)).toBe(def)
  })
  it('reads keys and checks', () => {
    expect(parseConstraint('PRIMARY KEY (id)')).toEqual({
      type: 'primary',
      columns: ['id'],
      include: [],
      deferrable: '',
    })
    expect(parseConstraint('PRIMARY KEY (a) DEFERRABLE')).toMatchObject({ deferrable: 'deferrable' })
    expect(parseConstraint('UNIQUE NULLS NOT DISTINCT (a, b) INCLUDE (c)')).toEqual({
      type: 'unique',
      columns: ['a', 'b'],
      include: ['c'],
      nullsNotDistinct: true,
      deferrable: '',
    })
    expect(parseConstraint('CHECK ((qty > 0)) NO INHERIT')).toEqual({
      type: 'check',
      expression: '(qty > 0)',
      noInherit: true,
      notValid: false,
    })
  })
  it('keeps the clauses of newer servers where a definition has them', () => {
    const key = 'PRIMARY KEY (id, valid_at WITHOUT OVERLAPS)'
    expect(parseConstraint(key)).toEqual({
      type: 'primary',
      columns: ['id', 'valid_at'],
      include: [],
      deferrable: '',
      overlaps: true,
    })
    const fk = 'FOREIGN KEY (parent_id, PERIOD valid_at) REFERENCES temporal_rng(id, PERIOD valid_at)'
    expect(parseConstraint(fk)).toMatchObject({ columns: ['parent_id', 'valid_at'], period: true })
    expect(parseConstraint('CHECK ((x > 3)) NOT ENFORCED')).toMatchObject({
      notEnforced: true,
      notValid: false,
    })
    for (const def of [
      key,
      fk,
      'CHECK ((x > 3)) NOT ENFORCED',
      'FOREIGN KEY (a) REFERENCES t(id) NOT ENFORCED',
    ]) {
      const parts = takeApart('constraint', def)
      expect(parts).not.toBeNull()
      expect(putTogether('constraint', JSON.parse(JSON.stringify(parts)))).toBe(def)
    }
    expect(blankConstraint('primary')).not.toHaveProperty('overlaps')
  })
  it('leaves as text what it could not write back the same', () => {
    expect(parseConstraint('EXCLUDE USING gist (room WITH =, during WITH &&)')).toBeNull()
    expect(parseConstraint('FOREIGN KEY (a) REFERENCES t(id) ON DELETE SET NULL (a)')).toBeNull()
    expect(parseConstraint('primary key (id)')).toBeNull()
  })
  it('knows when the parts are enough', () => {
    expect(constraintComplete(blankConstraint('primary'))).toBe(false)
    expect(constraintComplete({ ...blankConstraint('check'), expression: 'a > 0' } as never)).toBe(true)
    const fk = { ...blankConstraint('foreign'), columns: ['a'], refTable: 't' }
    expect(constraintComplete(fk as never)).toBe(false)
    expect(constraintComplete({ ...fk, refColumns: ['id'] } as never)).toBe(true)
  })
  it('writes back every definition of the server it takes apart, and takes most apart', () => {
    let read = 0
    for (const def of fixtures.constraints) {
      const p = parseConstraint(def)
      if (p === null) continue
      read++
      expect(lossless(def, composeConstraint(p))).toBe(true)
      expect(parseConstraint(composeConstraint(p))).toEqual(p)
    }
    expect(read / fixtures.constraints.length).toBeGreaterThan(0.8)
  })
})

describe('the key of an index as rows', () => {
  it('reads order and the place of NULLs, and keeps expressions whole', () => {
    const text = 'lower(email) text_pattern_ops DESC NULLS LAST, name COLLATE "C", id DESC'
    const rows = parseIndexColumns(text)
    expect(rows).toEqual([
      { expression: 'lower(email) text_pattern_ops', descending: true, nulls: 'last' },
      { expression: 'name COLLATE "C"', descending: false, nulls: '' },
      { expression: 'id', descending: true, nulls: '' },
    ])
    expect(composeIndexColumns(rows as never)).toBe(text)
    expect(parseIndexColumns('')).toEqual([])
  })
  it('leaves out a row nothing was typed into', () => {
    expect(
      composeIndexColumns([
        { expression: 'a', descending: false, nulls: 'first' },
        { expression: ' ', descending: true, nulls: '' },
      ]),
    ).toBe('a NULLS FIRST')
  })
  it('writes back every key of the server', () => {
    for (const def of fixtures.indexes) {
      const head = / USING (\w+) \(/.exec(def)
      if (head === null) continue
      const open = head.index + head[0].length - 1
      const key = def.slice(open + 1, closing(def, open) - 1)
      const rows = parseIndexColumns(key)
      expect(rows).not.toBeNull()
      expect(lossless(key, composeIndexColumns(rows as never))).toBe(true)
    }
  })
})

describe('a routine as parts', () => {
  const def =
    "CREATE OR REPLACE FUNCTION shop.add(a integer, INOUT b numeric DEFAULT 0, VARIADIC rest integer[])\n RETURNS numeric\n LANGUAGE plpgsql\n STABLE PARALLEL SAFE STRICT SECURITY DEFINER COST 5\n SET search_path TO 'shop'\nAS $function$\nBEGIN\n  RETURN a + b;\nEND\n$function$\n"
  it('reads and writes a statement as the server prints it', () => {
    const p = parseRoutine(def)
    expect(p).toMatchObject({
      variety: 'function',
      name: 'shop.add',
      returns: 'numeric',
      language: 'plpgsql',
      volatility: 'stable',
      parallel: 'safe',
      strict: true,
      securityDefiner: true,
      cost: 'COST 5',
      other: "SET search_path TO 'shop'",
      tag: '$function$',
    })
    expect(p?.args).toEqual([
      { mode: '', name: 'a', type: 'integer', default: '' },
      { mode: 'inout', name: 'b', type: 'numeric', default: '0' },
      { mode: 'variadic', name: 'rest', type: 'integer[]', default: '' },
    ])
    expect(composeRoutine(p as never)).toBe(def)
    expect(routineIdentity(p as never)).toBe('a integer, INOUT b numeric, VARIADIC rest integer[]')
  })
  it('reads arguments without names and a procedure', () => {
    const p = parseRoutine(
      'CREATE OR REPLACE PROCEDURE public.tidy(IN days integer)\n LANGUAGE sql\nBEGIN ATOMIC\n DELETE FROM t;\nEND\n',
    )
    expect(p?.variety).toBe('procedure')
    expect(p?.tag).toBe('')
    expect(p?.body).toBe('BEGIN ATOMIC\n DELETE FROM t;\nEND')
    expect(
      parseRoutine(
        'CREATE OR REPLACE FUNCTION f(integer, text)\n RETURNS integer\n LANGUAGE sql\nAS $function$select 1$function$\n',
      )?.args,
    ).toEqual([
      { mode: '', name: '', type: 'integer', default: '' },
      { mode: '', name: '', type: 'text', default: '' },
    ])
  })
  it('leaves as text what it could not write back the same', () => {
    expect(parseRoutine('CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $$ select 1 $$')).toBeNull()
    expect(
      parseRoutine(
        'CREATE OR REPLACE FUNCTION f(integer)\n RETURNS integer\n TRANSFORM FOR TYPE integer\n LANGUAGE sql\nAS $function$select $1$function$\n',
      ),
    ).toBeNull()
  })
  it('a new routine is complete once it has what the statement needs', () => {
    const p = blankRoutine('s.f')
    expect(routineComplete(p)).toBe(true)
    expect(parseRoutine(composeRoutine(p))).toEqual(p)
    expect(routineComplete({ ...p, returns: '' })).toBe(false)
    expect(routineComplete({ ...p, args: [{ mode: '', name: 'a', type: '', default: '' }] })).toBe(false)
    expect(routineComplete(blankRoutine('s.p', 'procedure'))).toBe(true)
  })
  it('writes back every statement of the server it takes apart, and takes most apart', () => {
    let read = 0
    for (const f of fixtures.functions) {
      const p = parseRoutine(f)
      if (p === null) continue
      read++
      expect(composeRoutine(p)).toBe(f)
    }
    expect(read / fixtures.functions.length).toBeGreaterThan(0.9)
  })
})

describe('the parts a page sends and gets', () => {
  it('knows which fields have parts, and says what their form offers', () => {
    expect(shapeOf('constraint', 'definition')).toBe('constraint')
    expect(shapeOf('index', 'columns')).toBe('index-key')
    expect(shapeOf('function', 'definition')).toBe('routine')
    expect(shapeOf('table', 'name')).toBeUndefined()
    const spec = partsSpec('constraint')
    expect(spec.shape).toBe('constraint')
    expect(Object.keys(spec.blank).sort()).toEqual(['check', 'foreign', 'primary', 'unique'])
    expect(spec.choices.onDelete?.map((c) => c.value)).toEqual([
      'none',
      'restrict',
      'cascade',
      'null',
      'default',
    ])
  })
  it('takes a definition apart only when the parts write it back', () => {
    expect(takeApart('constraint', 'UNIQUE (a, b)')).toMatchObject({ type: 'unique', columns: ['a', 'b'] })
    expect(takeApart('constraint', 'EXCLUDE USING gist (room WITH =)')).toBeNull()
    expect(takeApart('index-key', 'a DESC, lower(b)')).toEqual({
      columns: [
        { expression: 'a', descending: true, nulls: '' },
        { expression: 'lower(b)', descending: false, nulls: '' },
      ],
    })
  })
  it('puts parts together, quoting the names it is given plain', () => {
    const parts = {
      type: 'foreign',
      columns: ['Customer'],
      refSchema: 'shop',
      refTable: 'Order',
      refColumns: ['id'],
      matchFull: false,
      onUpdate: 'none',
      onDelete: 'default',
      deferrable: '',
      notValid: false,
    }
    const text = 'FOREIGN KEY ("Customer") REFERENCES shop."Order"(id) ON DELETE SET DEFAULT'
    expect(putTogether('constraint', parts)).toBe(text)
    expect(takeApart('constraint', text)).toEqual(parts)
    expect(() => putTogether('constraint', { ...parts, refColumns: [] })).toThrow()
    expect(() => putTogether('constraint', { type: 'nothing' })).toThrow()
    expect(() => putTogether('constraint', { ...parts, onDelete: 'SET NULL' })).toThrow()
  })
  it('reads the parts out of the value of a field, and leaves text alone', () => {
    expect(definitionText('constraint', 'CHECK ((a > 0))')).toBe('CHECK ((a > 0))')
    expect(
      definitionText('constraint', {
        map: { type: 'check', expression: 'a > 0', noInherit: 'false', notValid: 'true' },
      }),
    ).toBe('CHECK (a > 0) NOT VALID')
    expect(
      definitionText('index-key', {
        map: { columns: { list: [{ map: { expression: 'a', descending: 'true', nulls: 'last' } }] } },
      }),
    ).toBe('a DESC NULLS LAST')
    // a row that names a column is quoted here; an expression is taken as written
    expect(
      putTogether('index-key', {
        columns: [
          { column: 'Order', descending: true },
          { expression: 'lower("Order")' },
          { expression: ' ' },
        ],
      }),
    ).toBe('"Order" DESC, lower("Order")')
  })
  it('names a routine as it is told to, whatever the parts say', () => {
    const parts = { ...blankRoutine('x.y'), args: [{ mode: 'in', name: 'n', type: 'integer', default: '1' }] }
    const text = putTogether('routine', parts, { routineName: 'shop."Add"' })
    expect(text.startsWith('CREATE OR REPLACE FUNCTION shop."Add"(IN n integer DEFAULT 1)')).toBe(true)
    expect(identityArguments(text)).toBe('n integer')
    expect(identityArguments('CREATE FUNCTION f(a int = 1, OUT b text, VARIADIC c int[])')).toBe(
      'a int, OUT b text, VARIADIC c int[]',
    )
    expect(routineKey('add(IN n integer)')).toBe(routineKey('add(n integer)'))
    expect(routineKey('add(OUT n integer)')).not.toBe(routineKey('add(n integer)'))
  })
})
