import { describe, expect, it } from 'vitest'
import { isCapabilityKey, parseCapabilities } from '../src/index.ts'
import { CAPABILITY_PORT } from '../src/server.ts'

/** What revision 5 added (docs/architecture/18-multi-engine.md#interface-revisions). */
describe('revision 5', () => {
  it('a connection can say that it runs a statement read-only', () => {
    expect(isCapabilityKey('query.readOnly')).toBe(true)
    expect(parseCapabilities(['query.readOnly']).has('query.readOnly')).toBe(true)
    expect(parseCapabilities(['query.sql']).has('query.readOnly')).toBe(false)
  })

  it('the session keeps that promise itself: no feature port serves it', () => {
    expect(CAPABILITY_PORT['query.readOnly']).toBeUndefined()
  })
})
