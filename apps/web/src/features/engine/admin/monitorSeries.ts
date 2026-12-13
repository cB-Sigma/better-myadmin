import type { StatusChart, StatusSeries } from '@bettermyadmin/engine-api/server'

/** One reading of the status snapshot: when it was taken (ms) and its values. */
export interface Reading {
  at: number
  values: Readonly<Record<string, string>>
}

/** How many readings a chart keeps. */
export const KEEP = 60

const numberOf = (v: string | undefined): number | null => {
  if (v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/**
 * The point of a series at reading `i`: the value as read, its change per second since the reading
 * before (a counter that went back, after a reset, gives no point), or the change of `key` as a
 * percentage of the change of `key` and `of` together. null: no point.
 */
export function pointOf(series: StatusSeries, readings: readonly Reading[], i: number): number | null {
  const now = readings[i]
  if (now === undefined) return null
  const value = numberOf(now.values[series.key])
  if (series.kind === 'value') return value
  const before = readings[i - 1]
  if (before === undefined || value === null) return null
  const was = numberOf(before.values[series.key])
  if (was === null || value < was) return null
  if (series.kind === 'rate') {
    const seconds = (now.at - before.at) / 1000
    return seconds <= 0 ? null : (value - was) / seconds
  }
  const other = numberOf(now.values[series.of ?? ''])
  const otherWas = numberOf(before.values[series.of ?? ''])
  if (other === null || otherWas === null || other < otherWas) return null
  const total = value - was + (other - otherWas)
  return total === 0 ? null : ((value - was) / total) * 100
}

/** The points of every series of a chart, as chart.js takes them. */
export function seriesOfChart(
  chart: StatusChart,
  readings: readonly Reading[],
): { label: string; data: { x: number; y: number }[] }[] {
  return chart.series.map((s) => ({
    label: s.label,
    data: readings.flatMap((r, i) => {
      const y = pointOf(s, readings, i)
      return y === null ? [] : [{ x: r.at, y }]
    }),
  }))
}

/** A value of a chart's unit as a person reads it. */
export function formatUnit(unit: StatusChart['unit'], v: number): string {
  if (unit === 'percent') return `${v.toFixed(1)} %`
  if (unit === 'seconds') return `${v.toFixed(v < 10 ? 1 : 0)} s`
  if (unit === 'bytes') {
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
    let n = v
    let u = 0
    while (Math.abs(n) >= 1024 && u < units.length - 1) {
      n /= 1024
      u++
    }
    return `${n.toFixed(n < 10 && u > 0 ? 1 : 0)} ${units[u]}`
  }
  return Number.isInteger(v) ? String(v) : v.toFixed(v < 10 ? 2 : 1)
}

/** The readings with one more, the oldest dropped beyond `KEEP`. */
export const addReading = (list: readonly Reading[], r: Reading): Reading[] =>
  list.length > 0 && list[list.length - 1]?.at === r.at ? [...list] : [...list, r].slice(-KEEP)
