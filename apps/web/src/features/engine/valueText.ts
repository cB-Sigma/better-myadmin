/**
 * Helpers of the value editors of the engine-neutral pages: the text of a date, a time, a
 * timestamp or an interval as a picker gives it, and bytes read from a file or saved to one.
 */

export type Temporal = 'date' | 'time' | 'timestamp' | 'interval'

/** The temporal kind of a column by its representation, or null. */
export const temporalOf = (rep: string | undefined): Temporal | null =>
  rep === 'date' || rep === 'time' || rep === 'timestamp' || rep === 'interval' ? rep : null

/** Whether the native type keeps a time zone (`timestamptz`, `time with time zone`). */
export const zoned = (nativeType: string): boolean => /tz\b|with time zone/i.test(nativeType)

const pad = (n: number, w = 2) => String(Math.trunc(Math.abs(n))).padStart(w, '0')

/** The offset of the browser at a moment, as `+02:00`. */
export function offsetText(at: Date): string {
  const minutes = -at.getTimezoneOffset()
  return `${minutes < 0 ? '-' : '+'}${pad(minutes / 60)}:${pad(minutes % 60)}`
}

/** The `type` of the native input that picks a value of the kind. */
export const inputTypeOf = (kind: Exclude<Temporal, 'interval'>): 'date' | 'time' | 'datetime-local' =>
  kind === 'timestamp' ? 'datetime-local' : kind

/** What a native picker gave, as the server's text for the column. */
export function fromPicker(kind: Exclude<Temporal, 'interval'>, nativeType: string, picked: string): string {
  if (picked === '') return ''
  if (kind === 'date') return picked
  const withSeconds = (t: string) => (/^\d\d:\d\d$/.test(t) ? `${t}:00` : t)
  if (kind === 'time') {
    const text = withSeconds(picked)
    return zoned(nativeType) ? `${text}${offsetText(new Date())}` : text
  }
  const [day = '', time = '00:00'] = picked.split('T')
  const text = `${day} ${withSeconds(time)}`
  return zoned(nativeType) ? `${text}${offsetText(new Date(`${day}T${time}`))}` : text
}

/** The value of a column as a native picker takes it; '' where the text is not one it reads. */
export function toPicker(kind: Exclude<Temporal, 'interval'>, text: string): string {
  if (kind === 'date') return /^\d{4}-\d\d-\d\d/.exec(text)?.[0] ?? ''
  if (kind === 'time') return /^\d\d:\d\d(:\d\d)?/.exec(text)?.[0] ?? ''
  const m = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d(:\d\d)?)/.exec(text)
  return m === null ? '' : `${m[1]}T${m[2]}`
}

/** Now, as the server's text for a column of the kind. */
export function nowText(kind: Exclude<Temporal, 'interval'>, nativeType: string, now = new Date()): string {
  const day = `${pad(now.getFullYear(), 4)}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
  const zone = zoned(nativeType) ? offsetText(now) : ''
  return kind === 'date' ? day : kind === 'time' ? `${time}${zone}` : `${day} ${time}${zone}`
}

export interface IntervalParts {
  years: number
  months: number
  days: number
  hours: number
  minutes: number
  seconds: number
}

/** An interval in the words PostgreSQL reads back the same (`1 year 2 mons 3 days 04:05:06`). */
export function intervalText(p: IntervalParts): string {
  const words: string[] = []
  const unit = (n: number, one: string, many: string) => {
    if (n !== 0) words.push(`${n} ${Math.abs(n) === 1 ? one : many}`)
  }
  unit(p.years, 'year', 'years')
  unit(p.months, 'mon', 'mons')
  unit(p.days, 'day', 'days')
  const total = p.hours * 3600 + p.minutes * 60 + p.seconds
  if (total !== 0 || words.length === 0) {
    const sign = total < 0 ? '-' : ''
    const a = Math.abs(total)
    const whole = Math.floor(a)
    const frac = a - whole
    const secs = `${pad(whole % 60)}${frac > 0 ? frac.toFixed(6).slice(1).replace(/0+$/, '') : ''}`
    words.push(`${sign}${pad(Math.floor(whole / 3600))}:${pad(Math.floor(whole / 60) % 60)}:${secs}`)
  }
  return words.join(' ')
}

/** Bytes as hexadecimal digits. */
export function hexOf(bytes: Uint8Array): string {
  let out = ''
  for (const b of bytes) out += b.toString(16).padStart(2, '0')
  return out
}

/** Bytes as base64. */
export function base64Of(bytes: Uint8Array): string {
  let bin = ''
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) bin += String.fromCharCode(...bytes.subarray(i, i + step))
  return btoa(bin)
}

/** The bytes of base64 text. */
export function bytesOfBase64(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** The bytes of hexadecimal digits (an optional `\x` or `0x` before them); null when they are not. */
export function bytesOfHex(text: string): Uint8Array | null {
  const digits = text.replace(/^(\\x|0x)/i, '')
  if (digits.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(digits)) return null
  const out = new Uint8Array(digits.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(digits.slice(i * 2, i * 2 + 2), 16)
  return out
}

/** Hands the person bytes as a file to save. */
export function saveBytes(name: string, bytes: Uint8Array): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/octet-stream' }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
