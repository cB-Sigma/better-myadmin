import type { RecordId } from '@bettermyadmin/engine-api'
import { MysqlEngineError } from '../language/engine-error.ts'

/**
 * How a record of a table is addressed.
 *
 * - `key`: the primary key, or else the unique index with the fewest columns whose columns are all
 *   NOT NULL. The identity holds the key's values.
 * - `row`: a table without such a key, or an updatable view. MySQL has no row address a client can
 *   name, so the identity holds every column of the row as it was read: short values as they are,
 *   long ones (text, blobs, JSON, geometry) as their MD5. A statement addresses the row by all of
 *   them and changes one row at most (`LIMIT 1`): a row that has changed since it was read matches
 *   nothing, and of two rows that are equal in every column either one is "the" row.
 * - `none`: a view that cannot be updated; its records cannot be addressed.
 */
export type MysqlIdentityPlan =
  | { kind: 'key'; columns: readonly string[]; primary: boolean }
  | { kind: 'row' }
  | { kind: 'none' }

/**
 * One value of an identity: null, text (`s`), bytes as hexadecimal (`x`), or the MD5 of a long
 * value (`m`).
 */
export type IdValue = null | readonly ['s' | 'x' | 'm', string]

export type MysqlDecodedId = { kind: 'key'; values: IdValue[] } | { kind: 'row'; values: IdValue[] }

const encode = (payload: unknown): RecordId =>
  Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')

export const mysqlKeyId = (values: readonly IdValue[]): RecordId => encode(['k', ...values])
export const mysqlRowId = (values: readonly IdValue[]): RecordId => encode(['r', ...values])

const invalid = () => new MysqlEngineError('other', 'The record identity is not valid')

function idValue(v: unknown): IdValue {
  if (v === null) return null
  if (!Array.isArray(v) || v.length !== 2 || typeof v[1] !== 'string') throw invalid()
  const [tag, text] = v as [unknown, string]
  if (tag === 's') return ['s', text]
  if (tag === 'x' && /^(?:[0-9a-f]{2})*$/.test(text)) return ['x', text]
  if (tag === 'm' && /^[0-9a-f]{32}$/.test(text)) return ['m', text]
  throw invalid()
}

/** Reads an identity back. It is the client's data: everything is checked, nothing is trusted. */
export function decodeMysqlId(id: RecordId): MysqlDecodedId {
  let parsed: unknown
  try {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) throw invalid()
    parsed = JSON.parse(Buffer.from(id, 'base64url').toString('utf8'))
  } catch {
    throw invalid()
  }
  if (!Array.isArray(parsed) || parsed.length < 2) throw invalid()
  const [tag, ...rest] = parsed as unknown[]
  if (tag !== 'k' && tag !== 'r') throw invalid()
  const values = rest.map(idValue)
  // a key column is never NULL
  if (tag === 'k' && values.some((v) => v === null || v[0] === 'm')) throw invalid()
  return { kind: tag === 'k' ? 'key' : 'row', values }
}
