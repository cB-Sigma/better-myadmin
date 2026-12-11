import { REPRESENTATIONS } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import { deriveCapabilities } from '../src/server/capabilities.ts'
import {
  OPERATORS,
  UNARY_FUNCTIONS,
  VALUE_FUNCTIONS,
  createTypeCatalog,
  describeStatic,
  readOnlyReason,
  stripTypeModifier,
} from '../src/server/types.ts'

describe('stripTypeModifier', () => {
  it('removes modifiers and array brackets', () => {
    expect(stripTypeModifier('numeric(10,2)')).toEqual({ base: 'numeric', array: false })
    expect(stripTypeModifier('numeric(10,2)[]')).toEqual({ base: 'numeric', array: true })
    expect(stripTypeModifier('timestamp(3) with time zone')).toEqual({
      base: 'timestamp with time zone',
      array: false,
    })
    expect(stripTypeModifier('character varying(20)[][]')).toEqual({ base: 'character varying', array: true })
    expect(stripTypeModifier('  integer ')).toEqual({ base: 'integer', array: false })
    expect(stripTypeModifier('bit varying(8)')).toEqual({ base: 'bit varying', array: false })
  })
  it('leaves parentheses inside a quoted name alone', () => {
    expect(stripTypeModifier('"odd (name)"')).toEqual({ base: '"odd (name)"', array: false })
    expect(stripTypeModifier('public."my type"(3)')).toEqual({ base: 'public."my type"', array: false })
  })
})

describe('describeStatic', () => {
  it('knows the built-in types by the name format_type prints', () => {
    expect(describeStatic('integer')).toMatchObject({ rep: 'integer', editor: 'number', alignRight: true })
    expect(describeStatic('character varying(20)')).toMatchObject({
      nativeType: 'character varying(20)',
      rep: 'text',
      editor: 'text',
    })
    expect(describeStatic('text')).toMatchObject({ rep: 'text', editor: 'textarea', alignRight: false })
    expect(describeStatic('timestamp(6) with time zone')).toMatchObject({
      rep: 'timestamp',
      editor: 'datetime',
    })
    expect(describeStatic('bytea')).toMatchObject({ rep: 'bytes', editor: 'binary' })
    expect(describeStatic('boolean')).toMatchObject({ rep: 'boolean', editor: 'checkbox' })
    expect(describeStatic('jsonb')).toMatchObject({ rep: 'json', editor: 'json' })
    expect(describeStatic('integer[]')).toMatchObject({ rep: 'array' })
  })

  it('never fails', () => {
    for (const native of ['', 'no such type', 'a(b', ')))', '"', 'x'.repeat(5000), '[]']) {
      const info = describeStatic(native)
      expect(info.nativeType).toBe(native)
      expect(REPRESENTATIONS).toContain(info.rep)
    }
    expect(describeStatic('mystery')).toMatchObject({ rep: 'opaque', editor: 'text', alignRight: false })
  })

  it('offers only operators and functions the engine compiles', () => {
    for (const native of [
      'integer',
      'text',
      'boolean',
      'json',
      'bytea',
      'integer[]',
      'date',
      'interval',
      'mystery',
      'uuid',
      'money',
    ]) {
      const info = describeStatic(native)
      for (const op of info.operators) expect(OPERATORS.has(op.op), `${native}: ${op.op}`).toBe(true)
      for (const fn of info.functions) {
        expect(Object.hasOwn(VALUE_FUNCTIONS, fn.name), `${native}: ${fn.name}`).toBe(true)
        expect(fn.takesValue, fn.name).toBe(UNARY_FUNCTIONS.has(fn.name))
      }
      expect(new Set(info.operators.map((o) => o.op)).size).toBe(info.operators.length)
    }
    expect(describeStatic('json').operators.map((o) => o.op)).not.toContain('lt')
  })
})

describe('value functions', () => {
  it('are schema-qualified calls or SQL keywords, and nothing else', () => {
    for (const [name, build] of Object.entries(VALUE_FUNCTIONS)) {
      const sql = build('$1::pg_catalog.text')
      if (UNARY_FUNCTIONS.has(name)) expect(sql).toBe(`pg_catalog.${name}($1::pg_catalog.text)`)
      else expect(sql).toMatch(/^(pg_catalog\.[a-z_]+\(\)|[A-Z_]+)$/)
    }
  })
})

describe('deriveCapabilities', () => {
  const facts = {
    versionNum: 170000,
    flavor: 'postgresql',
    role: 'r',
    superuser: false,
    createRole: false,
    createDb: false,
    replication: false,
    bypassRls: false,
    monitor: false,
    readAllStats: false,
    readAllSettings: false,
    signalBackend: false,
    createInDatabase: false,
    extensions: {},
    statStatements: false,
    inRecovery: false,
    readOnly: false,
  }
  it('is the static set when no feature port exists', () => {
    expect(deriveCapabilities(facts, new Set()).sort()).toEqual(
      deriveCapabilities({ ...facts, superuser: true }, new Set()).sort(),
    )
    expect(deriveCapabilities(facts, new Set())).not.toContain('activity')
  })
  it("adds a port's keys by what the role may do", () => {
    expect(deriveCapabilities(facts, new Set(['settings']))).toContain('settings')
    expect(deriveCapabilities(facts, new Set(['settings']))).not.toContain('settings.write')
    expect(deriveCapabilities({ ...facts, superuser: true }, new Set(['settings']))).toContain(
      'settings.write',
    )
    expect(deriveCapabilities({ ...facts, createRole: true }, new Set(['provisioning']))).toContain(
      'signon.provision',
    )
    expect(deriveCapabilities(facts, new Set(['provisioning']))).not.toContain('signon.provision')
    expect(deriveCapabilities({ ...facts, createRole: true }, new Set(['accounts']))).not.toContain(
      'signon.provision',
    )
    expect(deriveCapabilities({ ...facts, readAllStats: true }, new Set(['status']))).toContain(
      'status.advisor',
    )
    expect(deriveCapabilities(facts, new Set(['status']))).not.toContain('status.statements')
    expect(deriveCapabilities({ ...facts, statStatements: true }, new Set(['status']))).toContain(
      'status.statements',
    )
    expect(deriveCapabilities({ ...facts, statStatements: true }, new Set())).not.toContain(
      'status.statements',
    )
    expect(deriveCapabilities(facts, new Set(['nativeDump']))).toEqual(
      expect.arrayContaining(['import.bulk', 'export.bulk']),
    )
  })
  it('takes editing away from a connection that cannot write', () => {
    const editing = ['edit.rows', 'edit.keyless', 'edit.unset', 'edit.returning'] as const
    expect(deriveCapabilities(facts, new Set())).toEqual(expect.arrayContaining([...editing]))
    for (const cannot of [{ inRecovery: true }, { readOnly: true }]) {
      const keys = deriveCapabilities({ ...facts, ...cannot }, new Set())
      for (const k of editing) expect(keys).not.toContain(k)
      expect(keys).toEqual(expect.arrayContaining(['query.sql', 'count.exact', 'query.transactionStatus']))
    }
  })
})

describe('readOnlyReason', () => {
  it('names the PostGIS types whose values are made by functions', () => {
    expect(readOnlyReason('raster', 'opaque')).toMatch(/raster/)
    expect(readOnlyReason('topogeometry', 'record')).toMatch(/topology/)
    // a type of the same name that is not the extension's is typed as usual
    expect(readOnlyReason('raster', 'text')).toBeNull()
    expect(readOnlyReason('geometry', 'geometry')).toBeNull()
    expect(readOnlyReason('constructor', 'opaque')).toBeNull()
  })
})
