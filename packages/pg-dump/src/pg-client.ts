/**
 * A {@link DumpConnection} over a node-postgres client. Values come back as the server's text
 * whatever type parsers the client was made with; COPY goes through pg-copy-streams.
 */
import type pg from 'pg'
import { from as copyFrom, to as copyTo } from 'pg-copy-streams'
import type { CopyInSink, DumpConnection } from './conn.ts'

const RAW_TEXT: pg.CustomTypesConfig = {
  getTypeParser: () => (value: string | Buffer) =>
    typeof value === 'string' ? value : value.toString('utf8'),
}

type Rows = Array<Array<string | null>>

export function pgConnection(client: pg.ClientBase): DumpConnection {
  return {
    async query(text, values) {
      const config =
        values === undefined
          ? { text, rowMode: 'array' as const, types: RAW_TEXT }
          : { text, values, rowMode: 'array' as const, types: RAW_TEXT }
      // several commands in one simple query give one result each: the last one's rows
      const r: unknown = await client.query<Array<string | null>>(config)
      const last = (Array.isArray(r) ? r[r.length - 1] : r) as { rows?: Rows } | undefined
      return last?.rows ?? []
    },
    copyOut(sql) {
      return client.query(copyTo(sql)) as AsyncIterable<Uint8Array>
    },
    copyIn(sql) {
      return sink(client, sql)
    },
  }
}

function sink(client: pg.ClientBase, sql: string): CopyInSink {
  const stream = client.query(copyFrom(sql))
  let failure: Error | null = null
  let finished = false
  let waiting: Array<(e: Error | null) => void> = []
  const settle = (e: Error | null) => {
    const list = waiting
    waiting = []
    for (const fn of list) fn(e)
  }
  stream.on('error', (e: Error) => {
    failure = e
    settle(e)
  })
  stream.on('finish', () => {
    finished = true
    settle(null)
  })
  stream.on('drain', () => settle(null))
  const next = () =>
    new Promise<void>((resolve, reject) => {
      if (failure) reject(failure)
      else waiting.push((e) => (e ? reject(e) : resolve()))
    })

  return {
    async write(chunk) {
      if (failure) throw failure
      if (!stream.write(chunk)) await next()
    },
    async end() {
      if (failure) throw failure
      stream.end()
      while (!finished) await next()
      return typeof stream.rowCount === 'number' ? stream.rowCount : null
    },
    abort(reason) {
      if (failure || finished) return Promise.resolve()
      return new Promise<void>((resolve) => {
        stream.once('close', () => resolve())
        stream.destroy(new Error(reason))
      })
    },
  }
}
