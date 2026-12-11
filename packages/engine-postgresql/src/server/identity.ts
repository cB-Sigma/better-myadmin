import type { RecordId } from '@bettermyadmin/engine-api'
import { PgEngineError } from './errors.ts'

/**
 * How a record of a relation is addressed.
 *
 * - `key`: the primary key, or else the smallest unique index whose columns are all NOT NULL
 *   (not partial, not on expressions, not deferrable). Stable for the life of the row.
 * - `row`: a table without such a key. The address is the row version's physical place
 *   (`tableoid`, `ctid`) and a digest of the row's values as they were read. The place alone would
 *   address whatever row is there later (a `ctid` is reused after VACUUM), so every statement also
 *   compares the digest: an edit of a row that has changed or moved since the page was read
 *   matches nothing and is rolled back. Valid for the page it came with.
 * - `none`: a view or foreign table without a key; its records cannot be addressed.
 */
export type IdentityPlan =
  | { kind: 'key'; columns: readonly string[]; primary: boolean }
  | { kind: 'row' }
  | { kind: 'none' }

export type DecodedId =
  | { kind: 'key'; values: string[] }
  | { kind: 'row'; tableoid: string; ctid: string; digest: string }

const encode = (payload: unknown): RecordId =>
  Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')

/** The identity of a record by key: the key column values as text, in key order. */
export const keyId = (values: readonly string[]): RecordId => encode(['k', ...values])
/** The identity of a row of a keyless table. */
export const rowId = (tableoid: string, ctid: string, digest: string): RecordId =>
  encode(['r', tableoid, ctid, digest])

const invalid = () => new PgEngineError('other', 'The record identity is not valid')

/** Reads an identity back. It is the client's data: everything is checked, nothing is trusted. */
export function decodeId(id: RecordId): DecodedId {
  let parsed: unknown
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw invalid()
    parsed = JSON.parse(Buffer.from(id, 'base64url').toString('utf8'))
  } catch {
    throw invalid()
  }
  if (!Array.isArray(parsed) || !parsed.every((p) => typeof p === 'string')) throw invalid()
  const [tag, ...rest] = parsed as string[]
  if (tag === 'k' && rest.length > 0) return { kind: 'key', values: rest }
  if (tag === 'r' && rest.length === 3) {
    const [tableoid, ctid, digest] = rest as [string, string, string]
    if (!/^\d+$/.test(tableoid) || !/^\(\d+,\d+\)$/.test(ctid) || !/^[0-9a-f]{32}$/.test(digest))
      throw invalid()
    return { kind: 'row', tableoid, ctid, digest }
  }
  throw invalid()
}
