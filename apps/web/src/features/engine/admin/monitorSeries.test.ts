import { describe, expect, it } from 'vitest'
import { KEEP, type Reading, addReading, seriesOfChart, formatUnit, pointOf } from './monitorSeries.ts'

const r = (at: number, values: Record<string, string>): Reading => ({ at, values })

describe('the points of the monitor', () => {
  const readings = [
    r(0, { c: '100', h: '900', m: '100', v: '3' }),
    r(2000, { c: '110', h: '990', m: '110', v: '4' }),
    r(4000, { c: '5', h: '990', m: '110' }),
  ]
  it('reads a value as it is, a counter as its change per second, a ratio as a percentage', () => {
    expect(pointOf({ key: 'v', label: '', kind: 'value' }, readings, 0)).toBe(3)
    expect(pointOf({ key: 'v', label: '', kind: 'value' }, readings, 2)).toBeNull()
    expect(pointOf({ key: 'c', label: '', kind: 'rate' }, readings, 0)).toBeNull()
    expect(pointOf({ key: 'c', label: '', kind: 'rate' }, readings, 1)).toBe(5)
    // a counter that went back (a reset) gives no point
    expect(pointOf({ key: 'c', label: '', kind: 'rate' }, readings, 2)).toBeNull()
    expect(pointOf({ key: 'h', of: 'm', label: '', kind: 'ratio' }, readings, 1)).toBe(90)
    // nothing changed: no ratio
    expect(pointOf({ key: 'h', of: 'm', label: '', kind: 'ratio' }, readings, 2)).toBeNull()
  })

  it('gives chart.js the points of each series and keeps the last readings', () => {
    const data = seriesOfChart(
      { id: 'x', label: 'X', unit: 'count', series: [{ key: 'c', label: 'C', kind: 'rate' }] },
      readings,
    )
    expect(data).toEqual([{ label: 'C', data: [{ x: 2000, y: 5 }] }])
    let list: Reading[] = []
    for (let i = 0; i < KEEP + 5; i++) list = addReading(list, r(i, {}))
    expect(list).toHaveLength(KEEP)
    expect(list[0]?.at).toBe(5)
    expect(addReading(list, r(KEEP + 4, {}))).toHaveLength(KEEP)
  })

  it('prints values in their unit', () => {
    expect(formatUnit('percent', 99.456)).toBe('99.5 %')
    expect(formatUnit('bytes', 3 * 1024 * 1024)).toBe('3.0 MiB')
    expect(formatUnit('seconds', 42)).toBe('42 s')
    expect(formatUnit('count', 7)).toBe('7')
  })
})
