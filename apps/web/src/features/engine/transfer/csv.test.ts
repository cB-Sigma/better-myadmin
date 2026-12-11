import { describe, expect, it } from 'vitest'
import { byteSize, guessMapping, importFields, mappingProblem, parseDelimited } from './csv.ts'

const csv = { delimiter: ',', quote: '"', escape: '"' }

describe('parseDelimited', () => {
  it('reads quoted values, doubled quotes and line breaks inside quotes', () => {
    expect(parseDelimited('id,name\r\n1,"Smith, J"\n2,"say ""hi""\nthere"\n', csv, 10)).toEqual([
      ['id', 'name'],
      ['1', 'Smith, J'],
      ['2', 'say "hi"\nthere'],
    ])
  })
  it('keeps empty values and stops at the row limit', () => {
    expect(parseDelimited('a,,c\n,,\nx\ny\n', csv, 3)).toEqual([['a', '', 'c'], ['', '', ''], ['x']])
  })
  it('reads another delimiter, an escape character, and no quoting', () => {
    expect(parseDelimited("1;'it\\'s'\n", { delimiter: ';', quote: "'", escape: '\\' }, 5)).toEqual([
      ['1', "it's"],
    ])
    expect(parseDelimited('1\t"a"\n2\t\\N', { delimiter: '\t', quote: '', escape: '' }, 5)).toEqual([
      ['1', '"a"'],
      ['2', '\\N'],
    ])
  })
  it('reads a last line without a line break and skips blank lines', () => {
    expect(parseDelimited('a,b\n\n1,2', csv, 5)).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ])
  })
})

describe('column mapping', () => {
  const fields = ['id', 'Name', 'email']
  it('maps by header name, else leaves the column to be chosen', () => {
    expect(guessMapping(['NAME', 'id ', 'other'], 3, fields)).toEqual(['Name', 'id', ''])
  })
  it('maps by position without a header', () => {
    expect(guessMapping(null, 4, fields)).toEqual(['id', 'Name', 'email', ''])
  })
  it('says what is wrong', () => {
    expect(mappingProblem(['', ''])).toBe('unmapped')
    expect(mappingProblem(['id', 'id'])).toBe('duplicate')
    expect(mappingProblem(['id', 'Name'])).toBeNull()
    // a column of the file may be left out
    expect(mappingProblem(['id', '', ''])).toBeNull()
  })
  it('sends a left-out column as null, and nothing when the file is the table', () => {
    expect(importFields(['id', 'Name', 'email'], fields)).toBeUndefined()
    expect(importFields(['id', '', 'email'], fields)).toEqual(['id', null, 'email'])
    expect(importFields(['Name', 'id'], fields)).toEqual(['Name', 'id'])
  })
})

describe('byteSize', () => {
  it('prints sizes', () => {
    expect(byteSize(512)).toBe('512 B')
    expect(byteSize(1536)).toBe('1.5 KiB')
    expect(byteSize(50 * 1024 * 1024)).toBe('50 MiB')
  })
})
