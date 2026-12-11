import { describe, expect, it } from 'vitest'
import { CAPABILITIES } from '../src/capabilities.ts'
import { CAPABILITY_PORT, capabilitiesWithPorts } from '../src/capability-ports.ts'
import { notPlainJson } from '../src/conformance/index.ts'
import { FEATURE_KEYS } from '../src/features.ts'

describe('capabilities and the ports behind them', () => {
  it('maps capabilities of the vocabulary to feature ports that exist', () => {
    for (const [key, port] of Object.entries(CAPABILITY_PORT)) {
      expect(CAPABILITIES, key).toContain(key)
      expect(FEATURE_KEYS, key).toContain(port)
    }
  })

  it('keeps a capability whose port is there, and one that needs none', () => {
    const keys = ['query.sql', 'accounts', 'edit.rows', 'export.nativeDump'] as const
    expect(capabilitiesWithPorts(keys, (port) => port === 'sqlLanguage')).toEqual(['query.sql', 'edit.rows'])
    expect(capabilitiesWithPorts(keys, () => true)).toEqual([...keys])
    expect(capabilitiesWithPorts([], () => true)).toEqual([])
    // a console in a language that is not SQL: the console and its formatter, not `query.sql`
    const console = ['query.native', 'query.sql', 'query.format'] as const
    expect(capabilitiesWithPorts(console, (port) => port === 'queryLanguage')).toEqual([
      'query.native',
      'query.format',
    ])
  })
})

describe('notPlainJson', () => {
  it('accepts what crosses a process boundary unchanged and names what does not', () => {
    expect(notPlainJson({ a: [1, 'x', null, true, { b: {} }] })).toBeNull()
    expect(notPlainJson({ a: [undefined] })).toBe('$.a[0] is undefined')
    expect(notPlainJson({ n: Number.NaN })).toMatch(/not a finite number/)
    expect(notPlainJson({ d: new Date(0) })).toBe('$.d is an instance of a class')
    expect(notPlainJson([Buffer.from('x')])).toMatch(/instance of a class/)
    expect(notPlainJson({ f: () => 1 })).toBe('$.f is function')
    expect(notPlainJson(10n)).toBe('$ is bigint')
  })
})
