import { describe, expect, it } from 'vitest'
import { blankConstraint, composeConstraint, constraintComplete, parseConstraint } from './constraint.ts'
import fixtures from './fixtures.json' with { type: 'json' }
import { composeIndexColumns, parseIndexColumns } from './indexColumns.ts'
import { blankRoutine, composeRoutine, parseRoutine, routineComplete, routineIdentity } from './routine.ts'
import { canon, closing, lossless, plainName, splitTop, sqlName } from './sqltext.ts'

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
      table: 'shop.customers',
      refColumns: ['id', 'region'],
      matchFull: true,
      onUpdate: 'CASCADE',
      onDelete: 'SET NULL',
      deferrable: 'DEFERRABLE INITIALLY DEFERRED',
      notValid: true,
    })
    expect(composeConstraint(p as never)).toBe(def)
  })
  it('reads keys and checks', () => {
    expect(parseConstraint('PRIMARY KEY (id)')).toEqual({ type: 'primary', columns: ['id'], include: [] })
    expect(parseConstraint('UNIQUE NULLS NOT DISTINCT (a, b) INCLUDE (c)')).toEqual({
      type: 'unique',
      columns: ['a', 'b'],
      include: ['c'],
      nullsNotDistinct: true,
    })
    expect(parseConstraint('CHECK ((qty > 0)) NO INHERIT')).toEqual({
      type: 'check',
      expression: '(qty > 0)',
      noInherit: true,
      notValid: false,
    })
  })
  it('leaves as text what it could not write back the same', () => {
    expect(parseConstraint('EXCLUDE USING gist (room WITH =, during WITH &&)')).toBeNull()
    expect(parseConstraint('PRIMARY KEY (a) DEFERRABLE')).toBeNull()
    expect(parseConstraint('FOREIGN KEY (a) REFERENCES t(id) ON DELETE SET NULL (a)')).toBeNull()
    expect(parseConstraint('CHECK ((x > 3)) NOT ENFORCED')).toBeNull()
    expect(parseConstraint('primary key (id)')).toBeNull()
  })
  it('knows when the parts are enough', () => {
    expect(constraintComplete(blankConstraint('primary'))).toBe(false)
    expect(constraintComplete({ ...blankConstraint('check'), expression: 'a > 0' } as never)).toBe(true)
    const fk = { ...blankConstraint('foreign'), columns: ['a'], table: 't' }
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
      { expression: 'lower(email) text_pattern_ops', descending: true, nulls: 'LAST' },
      { expression: 'name COLLATE "C"', descending: false, nulls: '' },
      { expression: 'id', descending: true, nulls: '' },
    ])
    expect(composeIndexColumns(rows as never)).toBe(text)
    expect(parseIndexColumns('')).toEqual([])
  })
  it('leaves out a row nothing was typed into', () => {
    expect(
      composeIndexColumns([
        { expression: 'a', descending: false, nulls: 'FIRST' },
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
      variety: 'FUNCTION',
      name: 'shop.add',
      returns: 'numeric',
      language: 'plpgsql',
      volatility: 'STABLE',
      parallel: 'SAFE',
      strict: true,
      securityDefiner: true,
      cost: 'COST 5',
      other: "SET search_path TO 'shop'",
      tag: '$function$',
    })
    expect(p?.args).toEqual([
      { mode: '', name: 'a', type: 'integer', default: '' },
      { mode: 'INOUT', name: 'b', type: 'numeric', default: '0' },
      { mode: 'VARIADIC', name: 'rest', type: 'integer[]', default: '' },
    ])
    expect(composeRoutine(p as never)).toBe(def)
    expect(routineIdentity(p as never)).toBe('a integer, INOUT b numeric, VARIADIC rest integer[]')
  })
  it('reads arguments without names and a procedure', () => {
    const p = parseRoutine(
      'CREATE OR REPLACE PROCEDURE public.tidy(IN days integer)\n LANGUAGE sql\nBEGIN ATOMIC\n DELETE FROM t;\nEND\n',
    )
    expect(p?.variety).toBe('PROCEDURE')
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
    expect(routineComplete(blankRoutine('s.p', 'PROCEDURE'))).toBe(true)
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
