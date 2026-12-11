import { describe, expect, it } from 'vitest'
import {
  CAPABILITIES,
  type CapabilityKey,
  NO_CAPABILITIES,
  UnknownCapabilityError,
  capabilitySet,
  impliedCapabilities,
  isCapabilityKey,
  parseCapabilities,
} from '../src/index.ts'

describe('capability vocabulary', () => {
  it('has no duplicates and only well-formed keys', () => {
    expect(new Set(CAPABILITIES).size).toBe(CAPABILITIES.length)
    for (const key of CAPABILITIES) expect(key).toMatch(/^[a-z][A-Za-z]*(\.[a-z][A-Za-z]*)*$/)
  })

  it('is positive: no key names an absence', () => {
    for (const key of CAPABILITIES) expect(key).not.toMatch(/(^|\.)(no|not|without|disabled?)[A-Z.]/)
  })

  it('names product features, not a query language, in the record and structure areas', () => {
    const recordKeys = CAPABILITIES.filter((k) => /^(edit|filter|count|paging|structure)\./.test(k))
    for (const key of recordKeys) expect(key.toLowerCase()).not.toContain('sql')
  })

  it('recognises its keys', () => {
    expect(isCapabilityKey('schemas')).toBe(true)
    expect(isCapabilityKey('schema')).toBe(false)
    expect(isCapabilityKey(7)).toBe(false)
  })
})

describe('impliedCapabilities', () => {
  it('lists the dotted prefixes that are keys, nearest first', () => {
    expect(impliedCapabilities('query.explain.visual')).toEqual(['query.explain'])
    expect(impliedCapabilities('accounts.roles')).toEqual(['accounts'])
    expect(impliedCapabilities('activity.terminate')).toEqual(['activity'])
  })
  it('is empty when no prefix is a key', () => {
    expect(impliedCapabilities('edit.rows')).toEqual([])
    expect(impliedCapabilities('schemas')).toEqual([])
  })
  it('throws for an unknown key', () => {
    expect(() => impliedCapabilities('edit.everything' as CapabilityKey)).toThrow(UnknownCapabilityError)
  })
})

describe('capabilitySet', () => {
  const caps = capabilitySet(['query.explain.visual', 'accounts.provisionLogin', 'edit.rows'])

  it('is on for declared keys and what they imply, off for the rest', () => {
    expect(caps.has('edit.rows')).toBe(true)
    expect(caps.has('query.explain')).toBe(true)
    expect(caps.has('accounts')).toBe(true)
    expect(caps.has('edit.keyless')).toBe(false)
    expect(caps.has('accounts.hosts')).toBe(false)
  })

  it('throws on an unknown key instead of answering false', () => {
    expect(() => caps.has('edit.row' as CapabilityKey)).toThrow('Unknown capability "edit.row"')
    expect(() => capabilitySet(['nope' as CapabilityKey])).toThrow(UnknownCapabilityError)
  })

  it('answers all() and any()', () => {
    expect(caps.all('edit.rows', 'accounts')).toBe(true)
    expect(caps.all('edit.rows', 'schemas')).toBe(false)
    expect(caps.any('schemas', 'edit.rows')).toBe(true)
    expect(caps.any('schemas', 'binlog')).toBe(false)
    expect(caps.all()).toBe(true)
    expect(caps.any()).toBe(false)
  })

  it('serialises in vocabulary order, implied keys included', () => {
    expect(caps.toJSON()).toEqual([
      'query.explain',
      'query.explain.visual',
      'edit.rows',
      'accounts',
      'accounts.provisionLogin',
    ])
    expect(JSON.stringify({ caps })).toBe(
      '{"caps":["query.explain","query.explain.visual","edit.rows","accounts","accounts.provisionLogin"]}',
    )
  })

  it('round-trips through the wire form', () => {
    const back = parseCapabilities(JSON.parse(JSON.stringify(caps)))
    expect(back.toJSON()).toEqual(caps.toJSON())
  })

  it('has an empty set', () => {
    expect(NO_CAPABILITIES.toJSON()).toEqual([])
    expect(NO_CAPABILITIES.has('schemas')).toBe(false)
  })

  it('holds every key at once', () => {
    expect(capabilitySet(CAPABILITIES).toJSON()).toEqual([...CAPABILITIES])
  })
})

describe('parseCapabilities', () => {
  it('rejects what is not a list of strings', () => {
    expect(() => parseCapabilities({})).toThrow(TypeError)
    expect(() => parseCapabilities(['schemas', 3])).toThrow(TypeError)
  })
  it('throws on an unknown key by default and can ignore it', () => {
    expect(() => parseCapabilities(['schemas', 'future.thing'])).toThrow(UnknownCapabilityError)
    expect(parseCapabilities(['schemas', 'future.thing'], { unknown: 'ignore' }).toJSON()).toEqual([
      'schemas',
    ])
  })
})
