import { type ColumnMeta, binaryCell, listCell, mapCell, taggedCell } from '@bettermyadmin/engine-api'
import { describe, expect, it } from 'vitest'
import {
  BYTES_KIND,
  OWN_KIND,
  binaryFromHex,
  cellOfKind,
  cellToJson,
  cellView,
  editText,
  hexOfBinary,
  isSpatialHex,
  kindOfCell,
  kindsOf,
  neutralColumn,
  neutralGrid,
  sameCell,
  startKind,
  toGridCell,
  typedText,
} from './grid.ts'

const col = (name: string, rep: ColumnMeta['rep'], o: Partial<ColumnMeta> = {}): ColumnMeta => ({
  name,
  nativeType: rep,
  rep,
  nullable: true,
  source: {
    container: {
      server: 1,
      path: [
        { kind: 'database', name: 'd' },
        { kind: 'table', name: 't' },
      ],
    },
    field: name,
  },
  ...o,
})

describe('neutral columns', () => {
  it('aligns numbers at the end and picks the editor from the representation', () => {
    expect(neutralColumn(col('n', 'integer'), 0)).toMatchObject({
      align: 'end',
      editor: 'number',
      editable: true,
    })
    expect(neutralColumn(col('d', 'decimal'), 1)).toMatchObject({ align: 'end', editor: 'number' })
    expect(neutralColumn(col('s', 'text'), 2)).toMatchObject({ align: 'start', editor: 'textarea', index: 2 })
    expect(neutralColumn(col('b', 'boolean'), 0).editor).toBe('checkbox')
    expect(neutralColumn(col('ts', 'timestamp'), 0).editor).toBe('datetime')
    expect(neutralColumn(col('j', 'json'), 0).editor).toBe('json')
    expect(neutralColumn(col('x', 'opaque'), 0).editor).toBe('text')
  })

  it('does not offer to edit a value without a source, bytes or geometry', () => {
    expect(neutralColumn(col('e', 'integer', { source: null }), 0).editable).toBe(false)
    expect(neutralColumn(col('b', 'bytes'), 0)).toMatchObject({ editor: 'text', editable: true })
    expect(neutralColumn(col('g', 'geometry'), 0).editable).toBe(false)
  })

  it('edits a spatial column as text when its values are the text of their bytes', () => {
    expect(neutralColumn(col('g', 'geometry'), 0, { spatialText: true })).toMatchObject({
      editor: 'text',
      editable: true,
    })
    // bytes stay bytes: typed as hexadecimal digits, not as the text of a shape
    expect(neutralColumn(col('s', 'bytes'), 0, { spatialText: true }).editor).toBe('text')
  })

  it('shows a value made by functions of the engine without an editor, and says why', () => {
    const raster = neutralColumn(col('r', 'opaque', { readOnly: 'made by functions' }), 0)
    expect(raster).toMatchObject({ editor: null, editable: false, readOnly: 'made by functions' })
    expect(neutralColumn(col('x', 'opaque'), 0).readOnly).toBeNull()
    expect(neutralColumn(col('g', 'geometry', { readOnly: 'no' }), 0, { spatialText: true }).editable).toBe(
      false,
    )
  })
})

describe('spatial cells', () => {
  const g = { rep: 'geometry' as const }
  // SRID=4326;POINT(1 2)
  const hex = '0101000020E6100000000000000000F03F0000000000000040'

  it('reads the bytes of a value as text with its reference system', () => {
    expect(cellView(hex, g, { limitChars: 60 }).text).toBe('SRID=4326;POINT(1 2)')
    expect(editText(hex, g)).toBe('SRID=4326;POINT(1 2)')
    expect(isSpatialHex(hex)).toBe(true)
  })

  it('leaves alone what is not the bytes of a value, a cut value and other columns', () => {
    expect(cellView('POINT(1 2)', g, { limitChars: 60 }).text).toBe('POINT(1 2)')
    expect(cellView(hex, g, { limitChars: 60, partial: true }).text).toBe(hex)
    expect(cellView(hex, { rep: 'text' }, { limitChars: 60 }).text).toBe(hex)
    expect(editText(hex, { rep: 'text' })).toBe(hex)
    expect(editText(null, g)).toBeNull()
    expect(isSpatialHex('SRID=4326;POINT(1 2)')).toBe(false)
  })
})

describe('cell views', () => {
  it('tells NULL from the empty string from text', () => {
    expect(cellView(null, null)).toMatchObject({ kind: 'null', text: 'NULL', truncated: false })
    expect(cellView('', null)).toMatchObject({ kind: 'empty', text: '' })
    expect(cellView('0', null)).toMatchObject({ kind: 'text', text: '0' })
    expect(cellView('NULL', null).kind).toBe('text')
  })

  it('cuts long text at code points and says so', () => {
    expect(cellView('abcdef', null, { limitChars: 3 })).toMatchObject({
      text: 'abc…',
      truncated: true,
      partial: false,
    })
    expect(cellView('abc', null, { limitChars: 3 })).toMatchObject({ text: 'abc', truncated: false })
    expect(cellView('😀😀😀', null, { limitChars: 2 }).text).toBe('😀😀…')
    expect(cellView('😀😀', null, { limitChars: 2 }).truncated).toBe(false)
    expect(cellView('abcdef', null, { limitChars: 0 }).text).toBe('abcdef')
  })

  it('marks a value the server cut as partial, whatever its length', () => {
    expect(cellView('abc', null, { partial: true })).toMatchObject({ truncated: true, partial: true })
    expect(cellView(null, null, { partial: true })).toMatchObject({ truncated: false, partial: false })
  })

  it('shows bytes as hex with their length', () => {
    const v = cellView(binaryCell(new Uint8Array([0, 255, 16])), null)
    expect(v).toMatchObject({ kind: 'bytes', text: '0x00ff10', bytes: 3, truncated: false })
    const long = cellView(binaryCell(new Uint8Array(40).fill(171)), null)
    expect(long.text).toBe(`0x${'ab'.repeat(16)}…`)
    expect(long).toMatchObject({ bytes: 40, truncated: true })
    expect(cellView({ b64: '***', bytes: 2 }, null).text).toBe('0x')
  })

  it('shows lists and maps as JSON, tagged scalars as their text with the tag', () => {
    const doc = mapCell({
      _id: taggedCell('objectId', '65a1'),
      tags: listCell(['a', null, mapCell({ n: '1' })]),
      raw: binaryCell(new Uint8Array([1])),
    })
    expect(cellToJson(doc)).toEqual({
      _id: { $objectId: '65a1' },
      tags: ['a', null, { n: '1' }],
      raw: { $binary: 'AQ==' },
    })
    expect(cellView(doc, null)).toMatchObject({ kind: 'map', code: 'json' })
    expect(cellView(listCell(['1', '2']), null)).toMatchObject({
      kind: 'list',
      text: '["1","2"]',
      code: 'json',
    })
    expect(cellView(taggedCell('decimal128', '1.50'), null)).toMatchObject({
      kind: 'tagged',
      text: '1.50',
      tag: 'decimal128',
    })
    expect(cellView('{"a":1}', { rep: 'json' }).code).toBe('json')
    expect(cellView('{"a":1}', { rep: 'text' }).code).toBeNull()
  })

  it('maps onto the grid cell the MySQL renderer draws', () => {
    const num = neutralColumn(col('n', 'integer', { nullable: false }), 0)
    const txt = neutralColumn(col('s', 'text'), 1)
    expect(toGridCell(cellView('42', num), num)).toEqual({ k: 'v', cls: 'data text-end not_null', t: '42' })
    expect(toGridCell(cellView(null, txt), txt)).toEqual({ k: 'null', cls: 'data null' })
    expect(toGridCell(cellView('', txt), txt)).toEqual({ k: 'empty', cls: 'data', t: '' })
    expect(toGridCell(cellView('a\nb', txt), txt).cls).toBe('data pre_wrap')
    expect(toGridCell(cellView('abcdef', txt, { limitChars: 2 }), txt)).toEqual({
      k: 'v',
      cls: 'data truncated',
      t: 'ab…',
    })
    expect(toGridCell(cellView(binaryCell(new Uint8Array([1])), txt), txt)).toEqual({
      k: 'v',
      cls: 'data hex',
      t: '0x01',
    })
    expect(toGridCell(cellView(listCell([]), txt), txt)).toEqual({
      k: 'v',
      cls: 'data',
      t: '[]',
      code: 'json',
    })
  })
})

describe('neutral grids', () => {
  it('reads a tabular page, values in column order or by field', () => {
    const g = neutralGrid(
      [col('id', 'integer'), col('body', 'text')],
      [
        { values: ['1', 'hello'] },
        { values: { id: '2', body: 'long text' }, truncated: [['body']] },
        { values: ['3'] },
      ],
    )
    expect(g.columns.map((c) => [c.name, c.align])).toEqual([
      ['id', 'end'],
      ['body', 'start'],
    ])
    expect(g.rows.map((r) => r.map((c) => c.text))).toEqual([
      ['1', 'hello'],
      ['2', 'long text'],
      ['3', 'NULL'],
    ])
    expect(g.rows[1]?.[1]).toMatchObject({ truncated: true, partial: true })
    expect(g.rows[0]?.[1]?.partial).toBe(false)
  })

  it('reads documents: fields in order of first appearance, an absent field is not NULL', () => {
    const g = neutralGrid(null, [
      { values: { _id: taggedCell('objectId', 'a'), name: 'x' } },
      { values: { _id: taggedCell('objectId', 'b'), tags: listCell(['t']), name: null } },
    ])
    expect(g.columns.map((c) => [c.name, c.rep, c.editable])).toEqual([
      ['_id', 'opaque', false],
      ['name', 'text', false],
      ['tags', 'array', false],
    ])
    expect(g.rows.map((r) => r.map((c) => c.kind))).toEqual([
      ['tagged', 'text', 'empty'],
      ['tagged', 'null', 'list'],
    ])
    expect(neutralGrid(null, [])).toEqual({ columns: [], rows: [] })
  })
})

describe('a field that takes more than its type says', () => {
  const kinds = { tags: ['integer', 'real', 'text'], bytes: 'blob' }

  it('offers its own kind alone unless the column says it takes others', () => {
    const strict = neutralColumn(col('n', 'integer'), 0)
    expect(strict.valueKinds).toBeNull()
    expect(kindsOf(strict)).toEqual([OWN_KIND])
    const loose = neutralColumn(col('n', 'integer', { valueKinds: kinds }), 0)
    expect(kindsOf(loose)).toEqual([OWN_KIND, 'integer', 'real', 'text', BYTES_KIND])
    expect(kindsOf({ valueKinds: { tags: ['objectId'] } })).toEqual([OWN_KIND, 'objectId'])
  })

  it('is typed even where its type is binary, and starts as bytes there', () => {
    expect(neutralColumn(col('b', 'bytes'), 0).editor).toBe('text')
    const blob = neutralColumn(col('b', 'bytes', { valueKinds: kinds }), 0)
    expect(blob).toMatchObject({ editor: 'text', editable: true })
    expect(startKind(blob)).toBe(BYTES_KIND)
    expect(startKind(neutralColumn(col('n', 'integer', { valueKinds: kinds }), 0))).toBe(OWN_KIND)
    expect(startKind(neutralColumn(col('b', 'bytes'), 0))).toBe(OWN_KIND)
    // what the engine's functions make stays untyped
    expect(neutralColumn(col('r', 'bytes', { valueKinds: kinds, readOnly: 'made' }), 0).editor).toBeNull()
  })

  it('reads the kind of a cell and writes a typed text as a cell of a kind', () => {
    expect(kindOfCell('12')).toBe(OWN_KIND)
    expect(kindOfCell(null)).toBe(OWN_KIND)
    expect(kindOfCell(taggedCell('text', '12'))).toBe('text')
    expect(kindOfCell(binaryCell(new Uint8Array([1])))).toBe(BYTES_KIND)
    expect(cellOfKind(OWN_KIND, '12')).toBe('12')
    expect(cellOfKind('integer', '9223372036854775807')).toEqual({ t: 'integer', v: '9223372036854775807' })
    expect(cellOfKind(BYTES_KIND, 'cafe')).toEqual({ b64: 'yv4=', bytes: 2 })
    expect(cellOfKind(BYTES_KIND, 'not hex')).toBeNull()
  })

  it('reads bytes typed as hexadecimal digits, in the spellings people use', () => {
    const hello = binaryCell(new TextEncoder().encode('Hello'))
    for (const text of ['48656c6c6f', '48656C6C6F', '0x48656c6c6f', "X'48656c6c6f'", ' 48 65 6c\n6c 6f '])
      expect(binaryFromHex(text), text).toEqual(hello)
    expect(binaryFromHex('')).toEqual({ b64: '', bytes: 0 })
    for (const text of ['4', '486', 'zz', '0x', "X'48", 'Hello']) {
      if (text === '0x') expect(binaryFromHex(text)).toEqual({ b64: '', bytes: 0 })
      else expect(binaryFromHex(text), text).toBeNull()
    }
  })

  it('shows a cell to an editor as text, bytes as their digits when they are all there', () => {
    expect(typedText(null)).toBeNull()
    expect(typedText('a')).toBe('a')
    expect(typedText(taggedCell('real', '1.5'))).toBe('1.5')
    expect(typedText(binaryCell(new Uint8Array([0, 255, 16])))).toBe('00ff10')
    expect(hexOfBinary({ b64: 'AP8=', bytes: 2 })).toBe('00ff')
    // the server sent the beginning only
    expect(hexOfBinary({ b64: 'AP8=', bytes: 2000 })).toBeNull()
    expect(typedText(listCell(['a']))).toBeNull()
  })

  it('compares cells by value and kind', () => {
    expect(sameCell('1', '1')).toBe(true)
    expect(sameCell(null, null)).toBe(true)
    expect(sameCell('1', taggedCell('integer', '1'))).toBe(false)
    expect(sameCell(taggedCell('text', '1'), taggedCell('integer', '1'))).toBe(false)
    expect(sameCell(taggedCell('text', '1'), taggedCell('text', '1'))).toBe(true)
    expect(sameCell(binaryCell(new Uint8Array([1])), binaryCell(new Uint8Array([1])))).toBe(true)
    expect(sameCell(binaryCell(new Uint8Array([1])), binaryCell(new Uint8Array([2])))).toBe(false)
    expect(sameCell(null, '')).toBe(false)
  })

  it('draws a value of another kind with its tag', () => {
    const view = cellView(taggedCell('text', 'abc'), neutralColumn(col('n', 'integer'), 0))
    expect(view).toMatchObject({ kind: 'tagged', text: 'abc', tag: 'text' })
  })
})
