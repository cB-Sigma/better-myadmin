import { describe, expect, it } from 'vitest'
import { keyParts } from '../src/server/normalization.ts'

describe('the parts of a key', () => {
  it('lists each non-empty proper subset, smallest first, in key order', () => {
    expect(keyParts(['a'])).toEqual([])
    expect(keyParts(['a', 'b'])).toEqual([['a'], ['b']])
    expect(keyParts(['a', 'b', 'c'])).toEqual([['a'], ['b'], ['c'], ['a', 'b'], ['a', 'c'], ['b', 'c']])
  })
})
