import type { PlanNode } from '@bettermyadmin/engine-api/server'
import { describe, expect, it } from 'vitest'
import { filterSettings, settingCategories } from './SettingsPage.tsx'
import { groupStatus, prettyValue } from './StatusPage.tsx'
import { formatMs, misestimate, nodeTarget, planRows } from './plan.ts'

const node = (over: Partial<PlanNode>): PlanNode => ({
  type: 'Seq Scan',
  relation: null,
  alias: null,
  index: null,
  cost: null,
  rows: null,
  actual: null,
  exclusiveMs: null,
  conditions: {},
  details: {},
  children: [],
  ...over,
})

describe('plan rows', () => {
  it('walks the tree top down with depths and shares of the time', () => {
    const root = node({
      type: 'Limit',
      exclusiveMs: 1,
      rows: 5,
      actual: { startupMs: 0, totalMs: 4, rows: 5, loops: 1 },
      children: [
        node({
          type: 'Index Scan',
          relation: 'orders',
          alias: 'o',
          index: 'orders_pkey',
          exclusiveMs: 3,
          rows: 10,
          actual: { startupMs: 0, totalMs: 3, rows: 1000, loops: 1 },
        }),
        node({ type: 'Seq Scan', relation: 't', alias: 't', exclusiveMs: -0.001 }),
      ],
    })
    const rows = planRows(root)
    expect(rows.map((r) => [r.node.type, r.depth, r.key])).toEqual([
      ['Limit', 0, '0'],
      ['Index Scan', 1, '0.0'],
      ['Seq Scan', 1, '0.1'],
    ])
    expect(rows[0]?.share).toBeCloseTo(0.25)
    expect(rows[1]?.share).toBeCloseTo(0.75)
    expect(rows[2]?.share).toBe(0)
    expect(rows[1]?.misestimate).toEqual({ factor: 100, direction: 'under' })
    expect(rows[0]?.misestimate).toEqual({ factor: 1, direction: 'under' })
    expect(rows[2]?.misestimate).toBeNull()
    expect(nodeTarget(root.children[0] as PlanNode)).toBe('orders o [orders_pkey]')
    expect(nodeTarget(root.children[1] as PlanNode)).toBe('t')
  })
  it('has no shares for a plan that did not run', () => {
    expect(planRows(node({ rows: 3 }))[0]).toMatchObject({ share: null, actualRows: null, misestimate: null })
  })
  it('compares estimates both ways and never divides by zero', () => {
    expect(misestimate(100, 0)).toEqual({ factor: 100, direction: 'over' })
    expect(misestimate(0, 0)).toEqual({ factor: 1, direction: 'under' })
  })
  it('prints times', () => {
    expect(formatMs(0.0421)).toBe('0.042 ms')
    expect(formatMs(12.34)).toBe('12.3 ms')
    expect(formatMs(2500)).toBe('2.50 s')
    expect(formatMs(null)).toBe('')
  })
})

describe('status values', () => {
  it('groups by the part before the first dot, in order', () => {
    expect(groupStatus({ 'server.a': '1', 'db.x.y': '2', 'server.b': '3', plain: '4' })).toEqual([
      {
        group: 'server',
        rows: [
          ['a', '1'],
          ['b', '3'],
        ],
      },
      { group: 'db', rows: [['x.y', '2']] },
      { group: '', rows: [['plain', '4']] },
    ])
  })
  it('separates the digits of long integers only', () => {
    expect(prettyValue('1234567')).toBe('1,234,567')
    expect(prettyValue('1234')).toBe('1234')
    expect(prettyValue('19.0 (Debian)')).toBe('19.0 (Debian)')
  })
})

describe('settings filter', () => {
  const rows = [
    {
      name: 'work_mem',
      value: '4MB',
      editable: true,
      description: 'Sets memory',
      category: 'Memory',
      source: 'default',
    },
    {
      name: 'max_connections',
      value: '200',
      editable: true,
      category: 'Connections',
      source: 'configuration file',
      pendingRestart: true,
    },
    { name: 'plain', value: null, editable: false },
  ]
  const none = { text: '', category: '', changed: false, pending: false }
  it('filters by text in name or description, category, source and pending restart', () => {
    expect(filterSettings(rows, none)).toHaveLength(3)
    expect(filterSettings(rows, { ...none, text: 'MEMORY' }).map((r) => r.name)).toEqual(['work_mem'])
    expect(filterSettings(rows, { ...none, text: 'conn' }).map((r) => r.name)).toEqual(['max_connections'])
    expect(filterSettings(rows, { ...none, category: 'Memory' }).map((r) => r.name)).toEqual(['work_mem'])
    expect(filterSettings(rows, { ...none, changed: true }).map((r) => r.name)).toEqual(['max_connections'])
    expect(filterSettings(rows, { ...none, pending: true }).map((r) => r.name)).toEqual(['max_connections'])
  })
  it('lists the categories sorted', () => {
    expect(settingCategories(rows)).toEqual(['Connections', 'Memory'])
  })
})
