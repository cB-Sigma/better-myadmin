import { describe, expect, it } from 'vitest'
import type { DesignerSnapshot } from '../../database/designer/backend'
import { LAYOUT, type LayoutBox, autoLayout } from './layout'
import { snapshotBounds, snapshotSvg } from './svg'

const box = (key: string, width = 150, height = 100): LayoutBox => ({ key, width, height })

function overlaps(boxes: readonly LayoutBox[], at: Map<string, { x: number; y: number }>): boolean {
  for (const a of boxes)
    for (const b of boxes) {
      if (a.key >= b.key) continue
      const p = at.get(a.key)
      const q = at.get(b.key)
      if (p === undefined || q === undefined) return true
      if (p.x < q.x + b.width && q.x < p.x + a.width && p.y < q.y + b.height && q.y < p.y + a.height)
        return true
    }
  return false
}

describe('autoLayout', () => {
  it('places every table and none over another', () => {
    const boxes = Array.from({ length: 40 }, (_, i) => box(`s.t${i}`, 100 + (i % 5) * 40, 60 + (i % 7) * 50))
    const relations = boxes.slice(1).map((b, i) => [b.key, boxes[Math.floor(i / 3)]?.key ?? ''] as const)
    const at = autoLayout(boxes, relations)
    expect(at.size).toBe(40)
    expect(overlaps(boxes, at)).toBe(false)
  })

  it('puts a referencing table right of what it refers to', () => {
    const boxes = [box('a.orders'), box('a.customers'), box('a.items'), box('a.alone')]
    const at = autoLayout(boxes, [
      ['a.orders', 'a.customers'],
      ['a.items', 'a.orders'],
    ])
    const x = (k: string) => at.get(k)?.x ?? -1
    expect(x('a.customers')).toBeLessThan(x('a.orders'))
    expect(x('a.orders')).toBeLessThan(x('a.items'))
    expect(x('a.items')).toBeLessThan(x('a.alone'))
  })

  it('ends on cycles, self references and unknown tables', () => {
    const boxes = [box('a'), box('b'), box('c')]
    const at = autoLayout(boxes, [
      ['a', 'b'],
      ['b', 'c'],
      ['c', 'a'],
      ['a', 'a'],
      ['a', 'gone'],
    ])
    expect(at.size).toBe(3)
    expect(overlaps(boxes, at)).toBe(false)
  })

  it('keeps within the width given, wrapping onto rows below', () => {
    // a chain of six tables and twelve without relations: one row would be far wider than 800
    const boxes = Array.from({ length: 18 }, (_, i) => box(`s.t${String(i).padStart(2, '0')}`, 200, 80))
    const relations = [1, 2, 3, 4, 5].map((i) => [`s.t0${i}`, `s.t0${i - 1}`] as const)
    const at = autoLayout(boxes, relations, 800)
    expect(overlaps(boxes, at)).toBe(false)
    for (const b of boxes) expect((at.get(b.key)?.x ?? 0) + b.width).toBeLessThanOrEqual(LAYOUT.left + 800)
    expect(new Set([...at.values()].map((p) => p.y)).size).toBeGreaterThan(1)
  })

  it('keeps a group of related tables together, ahead of the tables without relations', () => {
    const boxes = [box('a.x'), box('a.y'), box('b.p'), box('b.q'), box('b.r'), box('c.lone')]
    const at = autoLayout(
      boxes,
      [
        ['a.y', 'a.x'],
        ['b.q', 'b.p'],
        ['b.r', 'b.q'],
      ],
      3000,
    )
    const x = (k: string) => at.get(k)?.x ?? -1
    // the larger group first, in order of reference; then the smaller; then the lone table
    expect(x('b.p')).toBeLessThan(x('b.q'))
    expect(x('b.q')).toBeLessThan(x('b.r'))
    expect(x('b.r')).toBeLessThan(x('a.x'))
    expect(x('a.x')).toBeLessThan(x('a.y'))
    expect(x('a.y')).toBeLessThan(x('c.lone'))
  })

  it('wraps a group wider than the width into bands, its order kept', () => {
    const boxes = Array.from({ length: 8 }, (_, i) => box(`s.c${i}`, 250, 60))
    const relations = boxes.slice(1).map((b, i) => [b.key, boxes[i]?.key ?? ''] as const)
    const at = autoLayout(boxes, relations, 700)
    expect(overlaps(boxes, at)).toBe(false)
    for (const b of boxes) expect((at.get(b.key)?.x ?? 0) + b.width).toBeLessThanOrEqual(LAYOUT.left + 700)
    const y = (k: string) => at.get(k)?.y ?? -1
    expect(y('s.c0')).toBe(y('s.c1'))
    expect(y('s.c7')).toBeGreaterThan(y('s.c0'))
  })

  it('gives a table wider than the width a row of its own', () => {
    const boxes = [box('w', 2000, 50), box('n', 100, 50)]
    const at = autoLayout(boxes, [], 500)
    expect(overlaps(boxes, at)).toBe(false)
    expect(at.get('n')?.y).not.toBe(at.get('w')?.y)
  })

  it('is the same for the same input', () => {
    const boxes = [box('b'), box('a'), box('c')]
    expect([...autoLayout(boxes, [['a', 'b']])]).toEqual([...autoLayout([...boxes].reverse(), [['a', 'b']])])
  })
})

const snapshot: DesignerSnapshot = {
  width: 2000,
  height: 1000,
  tables: [
    {
      key: 'public.a<b',
      owner: 'public',
      name: 'a<b',
      x: 100,
      y: 50,
      width: 120,
      height: 70,
      head: 20,
      collapsed: false,
      rows: [
        { name: 'id', type: 'integer', key: true, top: 20, height: 18 },
        { name: 'note "x"', type: 'text', key: null, top: 38, height: 18 },
      ],
    },
    {
      key: 'public.c',
      owner: '',
      name: 'c',
      x: 400,
      y: 200,
      width: 100,
      height: 40,
      head: 20,
      collapsed: true,
      rows: [],
    },
  ],
  lines: [
    {
      color: 'red',
      segments: [
        [220, 60, 300, 60],
        [300, 60, 400, 210],
      ],
      from: [220, 60],
      to: [400, 210],
    },
  ],
  relations: [['public.c', 'public.a<b']],
}

describe('snapshotSvg', () => {
  it('bounds what is drawn, not the canvas', () => {
    expect(snapshotBounds(snapshot)).toEqual({ x: 80, y: 30, width: 440, height: 230 })
    expect(snapshotBounds({ ...snapshot, tables: [], lines: [] }).width).toBe(200)
  })

  it('draws tables, columns and lines with names escaped', () => {
    const svg = snapshotSvg(snapshot)
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true)
    expect(svg).toContain('viewBox="80 30 440 230"')
    expect(svg).toContain('>public.a&lt;b</text>')
    expect(svg).toContain('>c</text>')
    expect(svg).toContain('note &quot;x&quot;')
    expect(svg).toContain(' : integer</tspan>')
    expect(svg).toContain('M220 60L300 60M300 60L400 210')
    expect(svg.match(/<g class="table"/g)?.length).toBe(2)
    expect(svg).not.toContain('a<b')
  })
})
