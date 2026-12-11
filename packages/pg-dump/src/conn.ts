/**
 * The connection a dump or a load runs on: statements with rows as the server's text (what pg-ddl's
 * snapshot reads through) and the two directions of the COPY sub-protocol. `pgConnection` makes one
 * from a node-postgres client; the PostgreSQL engine's session can implement it directly.
 */
import type { DdlConnection } from '@bettermyadmin/pg-ddl'

/** The receiving end of `COPY … FROM STDIN`. */
export interface CopyInSink {
  /** resolves when the chunk is handed to the socket (backpressure); rejects when the server failed the COPY */
  write(chunk: string | Uint8Array): Promise<void>
  /** ends the data and waits for the server to finish the COPY; the number of rows when it is known */
  end(): Promise<number | null>
  /** fails the COPY on the server (CopyFail) and waits until the connection can be used again */
  abort(reason: string): Promise<void>
}

export interface DumpConnection extends DdlConnection {
  /**
   * One statement. Without `values` it goes through the simple protocol, as a script's statement
   * must (some statements cannot be prepared, and a script may hold several commands in one).
   */
  query(text: string, values?: Array<string | null>): Promise<Array<Array<string | null>>>
  /** `COPY … TO STDOUT`: the data as the server sends it */
  copyOut(sql: string): AsyncIterable<Uint8Array>
  /** `COPY … FROM STDIN` */
  copyIn(sql: string): CopyInSink
}

/** The message and, when the server gave them, SQLSTATE and position of an error. */
export interface ServerErrorFields {
  message: string
  code?: string
  position?: number
  detail?: string
  hint?: string
  where?: string
}

export function errorFields(e: unknown): ServerErrorFields {
  if (typeof e !== 'object' || e === null) return { message: String(e) }
  const r = e as Record<string, unknown>
  const out: ServerErrorFields = { message: typeof r.message === 'string' ? r.message : String(e) }
  if (typeof r.code === 'string') out.code = r.code
  const position = Number(r.position)
  if (r.position !== undefined && Number.isInteger(position) && position > 0) out.position = position
  if (typeof r.detail === 'string') out.detail = r.detail
  if (typeof r.hint === 'string') out.hint = r.hint
  if (typeof r.where === 'string') out.where = r.where
  return out
}
