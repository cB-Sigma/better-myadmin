import { createHash } from 'node:crypto'
import type { RecordId } from '@bettermyadmin/engine-api'
import type { Ejson } from './ejson.ts'
import { DocumentEngineError } from './errors.ts'

/**
 * A record's identity: its `_id` in canonical Extended JSON, so the id's type travels with it (the
 * string "5", the int 5 and an object id are three different keys). The digest catches a token that
 * was cut or altered; keeping a stranger's token out is the app's signature, not this.
 */
const digest = (payload: string) => createHash('sha256').update(payload).digest('base64url').slice(0, 10)

export function recordId(id: Ejson): RecordId {
  const payload = Buffer.from(JSON.stringify(id), 'utf8').toString('base64url')
  return `d1.${payload}.${digest(payload)}`
}

export function parseRecordId(token: RecordId): Ejson {
  const m = /^d1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{10})$/.exec(token)
  if (m === null || digest(m[1] as string) !== m[2]) {
    throw new DocumentEngineError('other', 'Not a record identity of this engine')
  }
  try {
    return JSON.parse(Buffer.from(m[1] as string, 'base64url').toString('utf8')) as Ejson
  } catch {
    throw new DocumentEngineError('other', 'Not a record identity of this engine')
  }
}

let counter = Math.floor(Math.random() * 0xffffff)
const machine = createHash('sha256').update(`${process.pid}:${Math.random()}`).digest('hex').slice(0, 10)

/** A new object id (4 bytes of time, 5 of this process, 3 of a counter), made without the BSON library. */
export function newObjectId(): Ejson {
  counter = (counter + 1) & 0xffffff
  const time = Math.floor(Date.now() / 1000)
    .toString(16)
    .padStart(8, '0')
  return { $oid: `${time}${machine}${counter.toString(16).padStart(6, '0')}` }
}

export function newUuid(): Ejson {
  const bytes = Buffer.from(crypto.getRandomValues(new Uint8Array(16)))
  bytes[6] = ((bytes[6] as number) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80
  return { $binary: { base64: bytes.toString('base64'), subType: '04' } }
}
