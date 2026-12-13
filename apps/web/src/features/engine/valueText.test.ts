import { describe, expect, it } from 'vitest'
import {
  base64Of,
  bytesOfBase64,
  bytesOfHex,
  fromPicker,
  hexOf,
  intervalText,
  nowText,
  temporalOf,
  toPicker,
  zoned,
} from './valueText.ts'

describe('temporal values', () => {
  it('knows the kinds and the zoned types', () => {
    expect(temporalOf('timestamp')).toBe('timestamp')
    expect(temporalOf('text')).toBeNull()
    expect(zoned('timestamp with time zone')).toBe(true)
    expect(zoned('timestamptz')).toBe(true)
    expect(zoned('timetz')).toBe(true)
    expect(zoned('timestamp without time zone')).toBe(false)
    expect(zoned('date')).toBe(false)
  })

  it("turns a picker's value into the server's text and back", () => {
    expect(fromPicker('date', 'date', '2026-03-04')).toBe('2026-03-04')
    expect(fromPicker('time', 'time without time zone', '13:45')).toBe('13:45:00')
    expect(fromPicker('timestamp', 'timestamp without time zone', '2026-03-04T13:45')).toBe(
      '2026-03-04 13:45:00',
    )
    expect(fromPicker('timestamp', 'timestamp with time zone', '2026-03-04T13:45:10')).toMatch(
      /^2026-03-04 13:45:10[+-]\d\d:\d\d$/,
    )
    expect(fromPicker('date', 'date', '')).toBe('')
    expect(toPicker('date', '2026-03-04')).toBe('2026-03-04')
    expect(toPicker('timestamp', '2026-03-04 13:45:10+02')).toBe('2026-03-04T13:45:10')
    expect(toPicker('time', '13:45:10.5')).toBe('13:45:10')
    expect(toPicker('date', 'infinity')).toBe('')
  })

  it('writes now and intervals as PostgreSQL reads them', () => {
    const at = new Date(2026, 0, 2, 3, 4, 5)
    expect(nowText('date', 'date', at)).toBe('2026-01-02')
    expect(nowText('timestamp', 'timestamp', at)).toBe('2026-01-02 03:04:05')
    expect(nowText('time', 'timetz', at)).toMatch(/^03:04:05[+-]\d\d:\d\d$/)
    const zero = { years: 0, months: 0, days: 0, hours: 0, minutes: 0, seconds: 0 }
    expect(intervalText(zero)).toBe('00:00:00')
    expect(intervalText({ ...zero, years: 1, months: 2, days: 3, hours: 4, minutes: 5, seconds: 6 })).toBe(
      '1 year 2 mons 3 days 04:05:06',
    )
    expect(intervalText({ ...zero, days: 10 })).toBe('10 days')
    expect(intervalText({ ...zero, hours: 30, seconds: 1.5 })).toBe('30:00:01.5')
  })
})

describe('bytes', () => {
  it('goes between bytes, hexadecimal digits and base64', () => {
    const bytes = new Uint8Array([0, 255, 65, 16])
    expect(hexOf(bytes)).toBe('00ff4110')
    expect(bytesOfHex('\\x00FF4110')).toEqual(bytes)
    expect(bytesOfHex('0x0')).toBeNull()
    expect(bytesOfHex('zz')).toBeNull()
    expect(bytesOfBase64(base64Of(bytes))).toEqual(bytes)
    const big = new Uint8Array(100_000).map((_v, i) => i % 256)
    expect(bytesOfBase64(base64Of(big))).toEqual(big)
  })
})
