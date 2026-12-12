import { describe, expect, it } from 'vitest'
import { isEmptyList, isSizeName, propertyText } from './forms.tsx'

describe('how the object and administration pages print a value', () => {
  it('knows a list with nothing in it', () => {
    expect(isEmptyList('{}')).toBe(true)
    expect(isEmptyList('[]')).toBe(true)
    expect(isEmptyList('{1}')).toBe(false)
    expect(isEmptyList('')).toBe(false)
    expect(isEmptyList('{ }')).toBe(false)
  })
  it('knows a count of bytes by the name of the property', () => {
    for (const n of ['size', 'Size', 'total_bytes', 'tableBytes', 'index size'])
      expect(isSizeName(n)).toBe(true)
    for (const n of ['resize', 'sizes', 'bytes_per_row', 'name']) expect(isSizeName(n)).toBe(false)
  })
  it('prints a switch as Yes or No and a count of bytes as a size', () => {
    expect(propertyText('trusted', 'true')).toEqual({ text: 'Yes' })
    expect(propertyText('trusted', 'false')).toEqual({ text: 'No' })
    expect(propertyText('size', '8698399')).toEqual({ text: '8.3 MB', title: '8,698,399 B' })
    expect(propertyText('size', '512')).toEqual({ text: '512 B', title: '512 B' })
  })
  it('leaves everything else to the plain printing', () => {
    expect(propertyText('size', null)).toBeNull()
    expect(propertyText('size', 'unknown')).toBeNull()
    expect(propertyText('owner', 'postgres')).toBeNull()
    expect(propertyText('connection_limit', '5')).toBeNull()
  })

  it('says what a -1 means where it means something', () => {
    expect(propertyText('connection_limit', '-1')).toEqual({ text: 'No limit', title: '-1' })
  })
})
