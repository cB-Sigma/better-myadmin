import { describe, expect, it } from 'vitest'
import { formReader, listOf, optionReader } from '../src/index.ts'

const refuse = (message: string): never => {
  throw new Error(message)
}

describe('formReader', () => {
  const raw = formReader(refuse)
  const trimmed = formReader(refuse, { trim: true })

  it('reads a field that is not blank, as written or trimmed', () => {
    expect(raw.text({ a: ' x ' }, 'a')).toBe(' x ')
    expect(trimmed.text({ a: ' x ' }, 'a')).toBe('x')
    expect(raw.text({ a: '  ' }, 'a')).toBeNull()
    expect(raw.text({ a: null }, 'a')).toBeNull()
    expect(raw.text({}, 'a')).toBeNull()
  })

  it('refuses a field that must be there with the engine refusal', () => {
    expect(raw.need({ name: 't' }, 'name', 'The name')).toBe('t')
    expect(() => raw.need({ name: '' }, 'name', 'The name')).toThrow('The name is required')
  })

  it('reads a tick box', () => {
    expect(raw.yes({ a: 'true' }, 'a')).toBe(true)
    expect(raw.yes({ a: 'false' }, 'a')).toBe(false)
    expect(raw.yes({}, 'a')).toBe(false)
  })

  it('reads a repeated group of fields and refuses what is not one', () => {
    const rows = [{ name: 'a' }, { name: 'b' }]
    expect(raw.items({ columns: listOf(rows) }, 'columns')).toEqual(rows)
    expect(raw.items({}, 'columns')).toEqual([])
    expect(() => raw.items({ columns: 'x' }, 'columns')).toThrow('"columns" is a list')
    expect(() => raw.items({ columns: { list: ['x'] } }, 'columns')).toThrow('a list of records')
  })
})

describe('optionReader', () => {
  it('refuses an option that was not offered', () => {
    const { readOptions } = optionReader(refuse)
    expect(() => readOptions([], { x: 'true' })).toThrow('There is no option "x" here')
  })
})
