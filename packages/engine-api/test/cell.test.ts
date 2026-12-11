import { describe, expect, it } from 'vitest'
import {
  type Cell,
  binaryCell,
  cellAt,
  cellBytes,
  cellText,
  isBinaryCell,
  isCell,
  isCellMap,
  isListCell,
  isMapCell,
  isScalarCell,
  isTaggedCell,
  listCell,
  mapCell,
  taggedCell,
} from '../src/index.ts'

describe('binary cells', () => {
  it('encodes bytes as base64 with their length, like Buffer', () => {
    for (let n = 0; n <= 70; n++) {
      const bytes = Uint8Array.from({ length: n }, (_v, i) => (i * 37 + n * 11) & 255)
      const cell = binaryCell(bytes)
      expect(cell).toEqual({ b64: Buffer.from(bytes).toString('base64'), bytes: n })
      expect(cellBytes(cell)).toEqual(bytes)
    }
  })
  it('covers every byte value', () => {
    const all = Uint8Array.from({ length: 256 }, (_v, i) => i)
    expect(cellBytes(binaryCell(all))).toEqual(all)
  })
  it('refuses text that is not base64', () => {
    expect(() => cellBytes({ b64: 'a b', bytes: 2 })).toThrow(TypeError)
  })
})

describe('guards', () => {
  const samples: Record<string, Cell> = {
    null: null,
    text: '12.50',
    binary: { b64: 'AQI=', bytes: 2 },
    list: listCell(['1', null, listCell(['2'])]),
    map: mapCell({ city: 'Pune', tags: listCell(['a']), id: taggedCell('objectId', '65f0') }),
    tagged: taggedCell('decimal128', '1.10'),
  }

  it('tells the variants apart', () => {
    expect(isBinaryCell(samples.binary)).toBe(true)
    expect(isListCell(samples.list)).toBe(true)
    expect(isMapCell(samples.map)).toBe(true)
    expect(isTaggedCell(samples.tagged)).toBe(true)
    for (const [name, cell] of Object.entries(samples)) {
      const flags = [isBinaryCell(cell), isListCell(cell), isMapCell(cell), isTaggedCell(cell)].filter(
        Boolean,
      )
      expect(flags.length, name).toBe(name === 'null' || name === 'text' ? 0 : 1)
      expect(isScalarCell(cell), name).toBe(name !== 'list' && name !== 'map')
      expect(isCell(cell), name).toBe(true)
      expect(isCell(JSON.parse(JSON.stringify(cell))), name).toBe(true)
    }
  })

  it('never accepts a JavaScript number, boolean, Date or undefined, at any depth', () => {
    for (const bad of [
      1,
      true,
      undefined,
      new Date(0),
      [],
      {},
      { list: [1] },
      { list: 'x' },
      { map: { a: 1 } },
      { map: { a: { list: [true] } } },
      { map: null },
      { b64: 'AQI=', bytes: -1 },
      { b64: 'AQI=', bytes: 1.5 },
      { b64: 'not base64!', bytes: 2 },
      { b64: 'AQI=' },
      { t: '', v: 'x' },
      { t: 'x', v: 1 },
      { t: 'x', v: 'y', extra: 1 },
      { list: [], map: {} },
    ]) {
      expect(isCell(bad), JSON.stringify(bad)).toBe(false)
    }
  })

  it('checks maps', () => {
    expect(isCellMap({ a: '1', b: null })).toBe(true)
    expect(isCellMap({ a: 1 })).toBe(false)
    expect(isCellMap(['a'])).toBe(false)
    expect(isCellMap(null)).toBe(false)
  })
})

describe('reading cells', () => {
  const doc = mapCell({
    name: 'Asha',
    address: mapCell({ city: 'Pune', geo: listCell(['18.52', '73.85']) }),
    id: taggedCell('objectId', '65f0aa'),
    photo: { b64: 'AQI=', bytes: 2 },
    gone: null,
  })

  it('gives the text of text and tagged cells only', () => {
    expect(cellText('x')).toBe('x')
    expect(cellText(taggedCell('objectId', '65f0aa'))).toBe('65f0aa')
    expect(cellText(null)).toBeNull()
    expect(cellText({ b64: 'AQI=', bytes: 2 })).toBeNull()
    expect(cellText(doc)).toBeNull()
  })

  it('follows a field path through maps and lists', () => {
    expect(cellAt(doc, [])).toBe(doc)
    expect(cellAt(doc, ['name'])).toBe('Asha')
    expect(cellAt(doc, ['address', 'city'])).toBe('Pune')
    expect(cellAt(doc, ['address', 'geo', '1'])).toBe('73.85')
    expect(cellAt(doc, ['gone'])).toBeNull()
  })

  it('answers undefined for what is absent, which is not null', () => {
    expect(cellAt(doc, ['missing'])).toBeUndefined()
    expect(cellAt(doc, ['name', 'x'])).toBeUndefined()
    expect(cellAt(doc, ['gone', 'x'])).toBeUndefined()
    expect(cellAt(doc, ['address', 'geo', '2'])).toBeUndefined()
    expect(cellAt(doc, ['address', 'geo', '01'])).toBeUndefined()
    expect(cellAt(doc, ['photo', 'b64'])).toBeUndefined()
    expect(cellAt(doc, ['toString'])).toBeUndefined()
  })
})
