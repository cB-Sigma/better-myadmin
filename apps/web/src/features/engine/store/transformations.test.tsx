import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ADMIN_PATHS } from '../admin/tabs.ts'
import { transformCell } from './Transformations.tsx'

const stored = (transformation: string, options: string[] = []) => ({
  mimetype: 'text_plain',
  transformation,
  transformationOptions: '',
  inputTransformation: '',
  inputTransformationOptions: '',
  options,
  inputOptions: [],
})
const html = (node: unknown) => renderToStaticMarkup(<span>{node as never}</span>)

describe('a cell shown through its column’s display transformation', () => {
  it('text plugins read the text of the value', () => {
    const upper = transformCell(stored('Output/Text_Plain_Json'), '{"a":1}', { rep: 'json' }, 'sql')
    // without a document the sanitised markup is printed as text: what the plugin made is in it
    expect(html(upper)).toContain('json')
    expect(html(upper)).toContain('a')
    const link = transformCell(
      stored('Text_Plain_Link', ['https://example.org/u/']),
      'c2',
      { rep: 'text' },
      'sql',
    )
    expect(html(link)).toContain('https://example.org/u/c2')
    const cut = transformCell(stored('Text_Plain_Substring', ['1', '3']), 'abcdef', { rep: 'text' }, 'sql')
    expect(html(cut)).toContain('bcd')
  })

  it('a boolean as the engine prints it reads as phpMyAdmin’s 1 and 0', () => {
    const yes = transformCell(
      stored('Output/Text_Plain_Bool2Text', ['yes', 'no']),
      't',
      { rep: 'boolean' },
      'sql',
    )
    const no = transformCell(
      stored('Output/Text_Plain_Bool2Text', ['yes', 'no']),
      'f',
      { rep: 'boolean' },
      'sql',
    )
    expect(html(yes)).toContain('yes')
    expect(html(no)).toContain('no')
  })

  it('bytes are handed over as bytes', () => {
    const hex = transformCell(
      stored('Output/Application_Octetstream_Hex'),
      { b64: 'AQID', bytes: 3 },
      { rep: 'bytes' },
      'sql',
    )
    expect(html(hex).replace(/\s+/g, '')).toContain('010203')
  })

  it('NULL, a value of another kind, an input plugin and an unknown plugin are left to the grid', () => {
    const json = stored('Output/Text_Plain_Json')
    expect(transformCell(json, null, { rep: 'text' }, 'sql')).toBeNull()
    expect(transformCell(json, { t: 'infinity', v: 'infinity' } as never, { rep: 'text' }, 'sql')).toBeNull()
    expect(transformCell(stored('Input/Text_Plain_RegexValidation'), 'x', { rep: 'text' }, 'sql')).toBeNull()
    expect(transformCell(stored('No_Such_Plugin'), 'x', { rep: 'text' }, 'sql')).toBeNull()
  })
})

describe('the pages of the store', () => {
  it('have their addresses below a database and a table', () => {
    expect(ADMIN_PATHS.database).toEqual(expect.arrayContaining(['central-columns', 'tracking']))
    expect(ADMIN_PATHS.table).toContain('tracking')
    expect(ADMIN_PATHS.schema).not.toContain('central-columns')
  })
})
