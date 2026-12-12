import { describe, expect, it } from 'vitest'
import { splitBatches } from '../src/index.ts'

const texts = (script: string) => splitBatches(script).map((b) => b.text)
const runs = (script: string) => splitBatches(script).map((b) => [b.text, b.repeat])

describe('splitBatches', () => {
  it('returns the whole script as one batch when there is no GO', () => {
    expect(texts('SELECT 1; SELECT 2')).toEqual(['SELECT 1; SELECT 2'])
    expect(splitBatches('SELECT 1')[0]).toMatchObject({
      terminator: 'eof',
      repeat: 1,
      start: 0,
      end: 8,
      line: 1,
    })
  })

  it('cuts at a GO alone on its line, in any letter case, with white space around it', () => {
    expect(texts('SELECT 1\nGO\nSELECT 2\ngo\nSELECT 3\n  Go  \nSELECT 4\n\tgO\t\n')).toEqual([
      'SELECT 1',
      'SELECT 2',
      'SELECT 3',
      'SELECT 4',
    ])
  })

  it('reads the offsets as slices of the script and the line of each batch', () => {
    const script = '\n\n  SELECT 1 -- one\nGO\n\nSELECT\n  2\nGO\n'
    const batches = splitBatches(script)
    for (const b of batches) expect(script.slice(b.start, b.end)).toBe(b.text)
    expect(batches.map((b) => [b.text, b.line])).toEqual([
      ['SELECT 1 -- one', 3],
      ['SELECT\n  2', 6],
    ])
    expect(batches[0]).toMatchObject({ terminator: 'go', terminatorEnd: script.indexOf('GO') + 2 })
  })

  it('repeats a batch by the count after GO', () => {
    expect(runs('INSERT t DEFAULT VALUES\nGO 5\nSELECT 1\nGO \t 02\nSELECT 2\ngo 0\n')).toEqual([
      ['INSERT t DEFAULT VALUES', 5],
      ['SELECT 1', 2],
      ['SELECT 2', 0],
    ])
  })

  it('takes a line comment after GO and after its count', () => {
    expect(runs('SELECT 1\nGO -- done\nSELECT 2\nGO 3 -- thrice\nSELECT 3\nGO--c\n')).toEqual([
      ['SELECT 1', 1],
      ['SELECT 2', 3],
      ['SELECT 3', 1],
    ])
  })

  it('keeps Windows line ends inside a batch and cuts at a GO between them', () => {
    expect(texts('SELECT 1,\r\n  2\r\nGO\r\nSELECT 3\r\n')).toEqual(['SELECT 1,\r\n  2', 'SELECT 3'])
  })

  it('does not cut at a GO that is not alone on its line', () => {
    expect(texts('SELECT 1 GO\nSELECT 2')).toEqual(['SELECT 1 GO\nSELECT 2'])
    expect(texts('SELECT 1 /* c */ GO\nSELECT 2')).toEqual(['SELECT 1 /* c */ GO\nSELECT 2'])
    expect(texts('SELECT 1\nGO2\nSELECT 2')).toEqual(['SELECT 1\nGO2\nSELECT 2'])
    expect(texts('SELECT 1\nGOTO done\ndone:')).toEqual(['SELECT 1\nGOTO done\ndone:'])
  })

  it('leaves a malformed GO line in the batch for the server to refuse', () => {
    for (const line of ['GO;', 'GO x', 'GO 1 2', 'GO +2', 'GO /* c */', 'GO 1.5', 'GO 99999999999']) {
      expect(texts(`SELECT 1\n${line}\nSELECT 2`), line).toEqual([`SELECT 1\n${line}\nSELECT 2`])
    }
  })

  it('does not cut inside a string, a quoted name, a bracketed name or a block comment', () => {
    expect(texts("SELECT 'a\nGO\nb'\nGO\nSELECT 2")).toEqual(["SELECT 'a\nGO\nb'", 'SELECT 2'])
    expect(texts('SELECT 1 AS "a\nGO\nb"\nGO')).toEqual(['SELECT 1 AS "a\nGO\nb"'])
    expect(texts('SELECT 1 AS [a]]\nGO\nb]\nGO')).toEqual(['SELECT 1 AS [a]]\nGO\nb]'])
    expect(texts('SELECT 1 /* a\nGO\n*/\nGO\nSELECT 2')).toEqual(['SELECT 1 /* a\nGO\n*/', 'SELECT 2'])
  })

  it('reads a nested block comment as the server does', () => {
    expect(texts('SELECT 1 /* a /* b */\nGO\n*/\nGO\nSELECT 2')).toEqual([
      'SELECT 1 /* a /* b */\nGO\n*/',
      'SELECT 2',
    ])
  })

  it('cuts at a GO after a line comment that holds a quote', () => {
    expect(texts("SELECT 1 -- it's\nGO\nSELECT 2")).toEqual(["SELECT 1 -- it's", 'SELECT 2'])
  })

  it('leaves out empty batches and batches of comments alone', () => {
    expect(texts('GO\n\nGO\nSELECT 1\nGO\nGO 3\n-- nothing\nGO\n')).toEqual(['SELECT 1'])
    expect(splitBatches('-- only\nGO\nSELECT 1', { keepComments: true }).map((b) => b.text)).toEqual([
      '-- only',
      'SELECT 1',
    ])
    expect(texts('')).toEqual([])
    expect(texts(' \n ')).toEqual([])
  })

  it('keeps the comments around a batch with it', () => {
    expect(texts('-- before\nSELECT 1\n-- after\nGO')).toEqual(['-- before\nSELECT 1\n-- after'])
  })

  it('sends what is left at the end, also when a string is not closed', () => {
    const [b] = splitBatches("SELECT 'open\nGO\n")
    expect(b).toMatchObject({ text: "SELECT 'open\nGO\n", terminator: 'eof', unterminated: true })
  })

  it('reads a GO on the first line', () => {
    expect(texts('GO\nSELECT 1')).toEqual(['SELECT 1'])
  })
})
