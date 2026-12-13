import { describe, expect, it } from 'vitest'
import { axisKind, axisLabel, axisValue, instantOf, zoomPoints } from './zoomData.ts'

describe('zoom search data', () => {
  it('plots numbers, dates, timestamps and times, and nothing else', () => {
    expect(
      ['integer', 'decimal', 'float', 'date', 'timestamp', 'time'].map((r) => axisKind(r as never)),
    ).toEqual(['number', 'number', 'number', 'time', 'time', 'clock'])
    expect(axisKind('text')).toBeNull()
    expect(axisKind('interval')).toBeNull()
  })

  it('reads instants as the engines print them, with or without a zone', () => {
    expect(instantOf('2026-03-04')).toBe(Date.UTC(2026, 2, 4))
    expect(instantOf('2026-03-04 13:45:10')).toBe(Date.UTC(2026, 2, 4, 13, 45, 10))
    expect(instantOf('2026-03-04 13:45:10.25+02')).toBe(Date.UTC(2026, 2, 4, 11, 45, 10, 250))
    expect(instantOf('2026-03-04T13:45:10+05:30')).toBe(Date.UTC(2026, 2, 4, 8, 15, 10))
    expect(instantOf('infinity')).toBeNull()
    expect(instantOf('2026-03-04 BC')).toBeNull()
  })

  it('places a value on its axis, and leaves out what has no place', () => {
    expect(axisValue('12.5', 'number')).toBe(12.5)
    expect(axisValue({ t: 'integer', v: '9' }, 'number')).toBe(9)
    expect(axisValue('NaN', 'number')).toBeNull()
    expect(axisValue(null, 'number')).toBeNull()
    expect(axisValue('', 'number')).toBeNull()
    expect(axisValue('01:02:03', 'clock')).toBe(3723)
    expect(axisLabel(3723, 'clock')).toBe('01:02:03')
    expect(axisLabel(Date.UTC(2026, 2, 4), 'time')).toBe('2026-03-04')
    expect(axisLabel(Date.UTC(2026, 2, 4, 1, 2, 3), 'time')).toBe('2026-03-04 01:02:03')
  })

  it('makes a point of each record with a place on both axes', () => {
    const columns = [
      { name: 'id', rep: 'integer' as const },
      { name: 'price', rep: 'decimal' as const },
      { name: 'day', rep: 'date' as const },
      { name: 'name', rep: 'text' as const },
    ]
    const records = [
      { values: ['1', '9.5', '2026-01-01', 'a'] },
      { values: ['2', null, '2026-01-02', 'b'] },
      { values: ['3', '3', '2026-01-03', null] },
    ]
    expect(zoomPoints(columns, records, 'day', 'price', 'name')).toEqual([
      { x: Date.UTC(2026, 0, 1), y: 9.5, index: 0, label: 'a' },
      { x: Date.UTC(2026, 0, 3), y: 3, index: 2, label: '' },
    ])
    expect(zoomPoints(columns, records, 'name', 'price', null)).toEqual([])
  })
})
