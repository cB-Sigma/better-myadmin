import type { ObjectRef } from '@bettermyadmin/engine-api'

/**
 * The engine's own facts about a record container (`ContainerDescription.native`) made readable
 * without knowing the engine (docs/architecture/18-multi-engine.md#the-postgresql-pages-second-slice):
 * the bag's keys are the engine's words, so they are shown as words, and a value is formatted by
 * what it is — a byte count by the key's ending, a reference by its shape.
 */

export type NativeFact =
  | { key: string; label: string; type: 'text'; text: string }
  | { key: string; label: string; type: 'bool'; value: boolean }
  | { key: string; label: string; type: 'ref'; ref: ObjectRef }
  | { key: string; label: string; type: 'code'; text: string }

/** `accessMethod` → `Access method`; a byte count is a size: `totalBytes` → `Total size`. */
export function factLabel(key: string): string {
  const words = key
    .replace(/Bytes$/, 'Size')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

const UNITS = ['B', 'kB', 'MB', 'GB', 'TB', 'PB'] as const

/** 172032 → `168 kB` (binary steps, as database servers print sizes). */
export function sizeText(n: number): string {
  if (!Number.isFinite(n) || n < 0) return String(n)
  let value = n
  let unit = 0
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024
    unit++
  }
  const text =
    unit === 0 || value >= 100 ? Math.round(value).toString() : value.toFixed(1).replace(/\.0$/, '')
  return `${text} ${UNITS[unit]}`
}

const isRef = (v: unknown): v is ObjectRef =>
  v !== null &&
  typeof v === 'object' &&
  typeof (v as ObjectRef).server === 'number' &&
  Array.isArray((v as ObjectRef).path) &&
  (v as ObjectRef).path.every((s) => typeof s?.kind === 'string' && typeof s?.name === 'string')

/**
 * The facts worth a line: nothing empty; a map of switches (privileges) as the names that are on.
 * `skip` leaves out what the page shows elsewhere.
 */
export function nativeFacts(
  native: Readonly<Record<string, unknown>>,
  skip: readonly string[] = [],
): NativeFact[] {
  const out: NativeFact[] = []
  for (const [key, v] of Object.entries(native)) {
    if (skip.includes(key) || v === null || v === undefined || v === '') continue
    const label = factLabel(key)
    if (typeof v === 'boolean') out.push({ key, label, type: 'bool', value: v })
    else if (isRef(v)) out.push({ key, label, type: 'ref', ref: v })
    else if (Array.isArray(v)) {
      if (v.length > 0) out.push({ key, label, type: 'text', text: v.map(String).join(', ') })
    } else if (typeof v === 'object') {
      const on = Object.entries(v as Record<string, unknown>)
        .filter(([, x]) => x === true)
        .map(([k]) => k)
      if (on.length > 0) out.push({ key, label, type: 'text', text: on.join(', ') })
    } else if (/Bytes$/.test(key) && /^\d+$/.test(String(v)))
      out.push({ key, label, type: 'text', text: sizeText(Number(v)) })
    else if (typeof v === 'string' && v.includes('\n')) out.push({ key, label, type: 'code', text: v })
    else out.push({ key, label, type: 'text', text: String(v) })
  }
  return out
}
