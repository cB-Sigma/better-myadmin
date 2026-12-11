import type { DefinitionPartsSpec } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import {
  type ConstraintParts,
  type RoutineParts,
  blankOf,
  choicesOf,
  constraintFilled,
  indexKeyFilled,
  indexKeySent,
  partsCell,
  partsIn,
  routineFilled,
} from './parts.ts'

// what an engine says of the parts of a field; the words are its own
const spec: DefinitionPartsSpec = {
  shape: 'constraint',
  choices: {
    type: [
      { value: 'primary', label: 'Primary key' },
      { value: 'other', label: 'Other kind' },
    ],
  },
  blank: {
    primary: { type: 'primary', columns: [], include: [], deferrable: '' },
    check: { type: 'check', expression: '', noInherit: false, notValid: false },
  },
}

describe('the parts of a definition in a form', () => {
  it('start as the engine says, each form with a copy of its own', () => {
    const a = blankOf<ConstraintParts>(spec, 'primary')
    expect(a).toEqual(spec.blank.primary)
    expect(a).not.toBe(spec.blank.primary)
    // a variant the engine does not describe starts as the first it does
    expect(blankOf<ConstraintParts>(spec, 'nothing')).toEqual(spec.blank.primary)
  })
  it('are labelled in the words of the page where it has them, else in the engine’s', () => {
    expect(choicesOf(spec, 'type', (v) => (v === 'primary' ? 'Clé primaire' : null))).toEqual([
      { value: 'primary', label: 'Clé primaire' },
      { value: 'other', label: 'Other kind' },
    ])
    expect(choicesOf(spec, 'nothing')).toEqual([])
  })
  it('are a definition once they have what one needs', () => {
    expect(constraintFilled(blankOf<ConstraintParts>(spec, 'primary'))).toBe(false)
    expect(constraintFilled({ type: 'primary', columns: ['id'], include: [], deferrable: '' })).toBe(true)
    expect(constraintFilled({ type: 'check', expression: ' ', noInherit: false, notValid: false })).toBe(
      false,
    )
    const fk = {
      type: 'foreign' as const,
      columns: ['a', 'b'],
      refSchema: '',
      refTable: 't',
      refColumns: ['x'],
      matchFull: false,
      onUpdate: 'none',
      onDelete: 'none',
      deferrable: '',
      notValid: false,
    }
    expect(constraintFilled(fk)).toBe(false)
    expect(constraintFilled({ ...fk, refColumns: ['x', 'y'] })).toBe(true)
    expect(indexKeyFilled({ columns: [{ expression: ' ', descending: false, nulls: '' }] })).toBe(false)
    const routine: RoutineParts = {
      variety: 'function',
      name: '',
      args: [{ mode: '', name: 'a', type: 'integer', default: '' }],
      returns: '',
      language: 'plain',
      volatility: '',
      parallel: '',
      leakproof: false,
      strict: false,
      securityDefiner: false,
      cost: '',
      other: '',
      tag: '',
      body: '',
    }
    expect(routineFilled(routine, false)).toBe(false)
    expect(routineFilled(routine, true)).toBe(true)
    expect(routineFilled({ ...routine, returns: 'integer' }, false)).toBe(true)
    expect(
      routineFilled({ ...routine, args: [{ mode: 'out', name: 'a', type: 'integer', default: '' }] }, false),
    ).toBe(true)
    expect(
      routineFilled(
        { ...routine, returns: 'integer', args: [{ mode: '', name: 'a', type: '', default: '' }] },
        false,
      ),
    ).toBe(false)
  })
  it('travel as the value of their field, and come back as they were', () => {
    const parts = { type: 'check', expression: 'true', noInherit: false, notValid: true, list: ['true', 1] }
    const cell = partsCell(parts)
    expect(cell).toEqual({
      map: {
        type: 'check',
        expression: 'true',
        noInherit: 'false',
        notValid: 'true',
        list: { list: ['true', '1'] },
      },
    })
    expect(partsIn(cell)).toBe(parts)
    // text, and a value some other form made, hold no parts
    expect(partsIn('CHECK (true)')).toBeNull()
    expect(partsIn({ map: {} })).toBeNull()
    expect(partsIn(undefined)).toBeNull()
  })
  it('send a row of an index key that names a column as the column', () => {
    const key = {
      columns: [
        { expression: ' Order ', descending: true, nulls: '' },
        { expression: 'lower(name)', descending: false, nulls: 'last' },
      ],
    }
    const sent = indexKeySent(key, ['id', 'Order', 'name'])
    expect(sent).toEqual({
      columns: [
        { expression: '', column: 'Order', descending: true, nulls: '' },
        { expression: 'lower(name)', descending: false, nulls: 'last' },
      ],
    })
    // the form keeps what was typed
    expect(partsIn(partsCell(key, sent))).toBe(key)
  })
})
