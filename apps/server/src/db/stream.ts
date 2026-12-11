import { MysqlError, isMysqlError } from '../http/errors.ts'
import { type Conn, driverOf } from './connection.ts'

/** The driver's event-emitting query: 'fields', 'result', 'error', 'end'. */
export interface CoreQuery {
  on(ev: string, fn: (...a: never[]) => void): unknown
}
/** The driver's callback connection under the promise wrapper: what an unbuffered read drives. */
export interface CoreConnection {
  query(o: { sql: string; rowsAsArray: boolean; typeCast: boolean }): CoreQuery
  pause(): void
  resume(): void
}

/** The connection an unbuffered result is read from (mysqli's MYSQLI_USE_RESULT). */
export function coreOf(conn: Conn): CoreConnection {
  return (driverOf(conn) as unknown as { connection: CoreConnection }).connection
}

/**
 * The rows of a SELECT as the server sends them (bytes, NULL), read from the socket as the
 * consumer asks for them: a result of any size passes through a few hundred rows of memory. A
 * consumer that stops early leaves the connection usable (the rest of the result is discarded).
 */
export async function* streamRows(
  conn: Conn,
  sql: string,
  label: string,
): AsyncGenerator<Array<Buffer | null>> {
  const start = performance.now()
  const core = coreOf(conn)
  const q = core.query({ sql, rowsAsArray: true, typeCast: false })
  const queue: Array<Array<Buffer | null>> = []
  let done = false
  let draining = false
  let error: unknown = null
  let wake: (() => void) | null = null
  const notify = () => {
    const w = wake
    wake = null
    w?.()
  }
  q.on('result', (row: Array<Buffer | null>) => {
    if (draining) return
    queue.push(row)
    if (queue.length > 500) core.pause()
    notify()
  })
  q.on('error', (e: unknown) => {
    error = e
    notify()
  })
  q.on('end', () => {
    done = true
    conn.log.push({ sql, ms: performance.now() - start, label })
    notify()
  })
  try {
    for (;;) {
      if (queue.length > 0) {
        const row = queue.shift() as Array<Buffer | null>
        if (queue.length < 100) core.resume()
        yield row
        continue
      }
      if (error !== null) {
        if (isMysqlError(error)) throw new MysqlError(error, sql)
        throw error
      }
      if (done) return
      await new Promise<void>((r) => {
        wake = r
      })
    }
  } finally {
    draining = true
    queue.length = 0
    core.resume()
    while (!done && error === null) {
      await new Promise<void>((r) => {
        wake = r
      })
    }
  }
}
