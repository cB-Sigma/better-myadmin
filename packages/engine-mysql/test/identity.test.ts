import { describe, expect, it } from 'vitest'
import { MysqlEngineError } from '../src/language/index.ts'
import { type IdValue, decodeMysqlId, mysqlKeyId, mysqlRowId } from '../src/server/identity.ts'

const encode = (payload: unknown) => Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')

describe('record identity tokens', () => {
  it('round trips the values of a key and of a whole row', () => {
    const key: IdValue[] = [
      ['s', "it's \u0000 ünï 𝄞"],
      ['x', '00ff27'],
      ['s', ''],
    ]
    expect(decodeMysqlId(mysqlKeyId(key))).toEqual({ kind: 'key', values: key })
    const row: IdValue[] = [null, ['s', '1'], ['m', 'd41d8cd98f00b204e9800998ecf8427e'], ['x', '']]
    expect(decodeMysqlId(mysqlRowId(row))).toEqual({ kind: 'row', values: row })
    expect(mysqlKeyId(key)).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(mysqlKeyId(key)).not.toBe(mysqlRowId(key))
  })

  it('refuses everything it did not write', () => {
    const bad: unknown[] = [
      '',
      'not base64url!',
      'e30',
      encode({}),
      encode([]),
      encode(['k']),
      encode(['z', ['s', '1']]),
      encode(['k', 'text']),
      encode(['k', ['s', 1]]),
      encode(['k', ['s', '1', 'extra']]),
      encode(['k', ['q', '1']]),
      encode(['k', ['x', 'zz']]),
      encode(['k', ['x', 'abc']]),
      encode(['r', ['m', 'short']]),
      encode(['r', ['m', "d41d8cd98f00b204e9800998ecf8427e' OR '1"]]),
      // a key has no NULL in it
      encode(['k', null]),
      encode(['k', { sql: '1=1' }]),
      42,
      null,
    ]
    for (const id of bad) {
      expect(() => decodeMysqlId(id as string), JSON.stringify(id)).toThrow(MysqlEngineError)
    }
  })
})
