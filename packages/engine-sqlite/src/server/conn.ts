import { type ChildProcess, fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { SqliteEngineError, errorOfReply } from './errors.ts'
import type { ColumnInfo, OpenOptions, OpenReply, Reply, Request, RunReply, SqlValue } from './protocol.ts'

/**
 * One connection: a process of its own (worker.ts) with one database open, and the requests to it
 * in a queue. Node's SQLite is synchronous and cannot be interrupted, so nothing of it runs in the
 * application's process: a statement that runs long, or waits for a lock, blocks only its own
 * process, and is stopped by ending that process.
 */

const WORKER = fileURLToPath(new URL('./worker.ts', import.meta.url))

/**
 * The oldest Node whose SQLite has everything the connection process uses. 22.20 is the first that
 * binds positional values to numbered parameters (`?1`, `?2`), which the engine's own statements use;
 * before it they fail with "column index out of range".
 */
export const MIN_NODE: readonly [number, number] = [22, 20]

/** How long a connection process may take to start and open its database. */
const OPEN_TIMEOUT_MS = 15_000
/** How long a cancelled statement gets to reach the end of its step before its process is ended. */
const CANCEL_GRACE_MS = 400
const ROW_BATCH = 500

export function nodeIsRecentEnough(version = process.versions.node): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number)
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1])
}

/** Arguments of the Node that runs the connection process: the sources as they are, without its warnings about that. */
function workerArgs(): string[] {
  const features = process.features as { typescript?: unknown }
  return [
    // SQLite and type stripping are both announced as experimental: said once, in the documentation
    '--disable-warning=ExperimentalWarning',
    ...(features.typescript ? [] : ['--experimental-strip-types']),
  ]
}

/** The environment of a connection process: where temporary files go and how text is compared, nothing of the application's. */
function workerEnv(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const key of ['TMPDIR', 'SQLITE_TMPDIR', 'TEMP', 'TMP', 'TZ', 'LANG', 'LC_ALL', 'SystemRoot']) {
    const value = process.env[key]
    if (value !== undefined) out[key] = value
  }
  return out
}

export type RunEvent =
  | { t: 'columns'; columns: ColumnInfo[] }
  | { t: 'rows'; rows: SqlValue[][] }
  | { t: 'done'; changes: number | null; lastInsertRowid: bigint | null }

export interface QueryResult {
  columns: ColumnInfo[]
  rows: SqlValue[][]
  changes: number | null
  lastInsertRowid: bigint | null
}

let nextId = 1

export class SqliteConn {
  readonly id = nextId++
  /** The database's name in the server's rules; null for a database in memory. */
  readonly database: string | null
  readOnly = false
  file = ''
  /** As the connection process reported it with its last answer. */
  inTransaction = false
  closed = false
  /** A statement of the user's ran: the connection may carry state (settings, temporary tables, attachments). */
  dirty = false
  readonly #child: ChildProcess
  #seq = 0
  #pending: { id: number; resolve: (r: Reply) => void; reject: (e: Error) => void } | null = null
  #queue: Promise<unknown> = Promise.resolve()
  #cancelled = false
  #killTimer: NodeJS.Timeout | null = null
  #stderr = ''
  #onExit: (() => void) | undefined

  private constructor(child: ChildProcess, database: string | null) {
    this.#child = child
    this.database = database
  }

  static async open(options: OpenOptions, onExit?: () => void): Promise<SqliteConn> {
    if (!nodeIsRecentEnough())
      throw new SqliteEngineError(
        'connection',
        `The SQLite engine needs Node ${MIN_NODE.join('.')} or later; this is Node ${process.versions.node}`,
      )
    const child = fork(WORKER, [], {
      execArgv: workerArgs(),
      env: workerEnv(),
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    })
    const conn = new SqliteConn(child, options.database)
    conn.#onExit = onExit
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      conn.#stderr = (conn.#stderr + chunk).slice(-2000)
    })
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new SqliteEngineError('connection', 'The connection process did not start in time'))
      }, OPEN_TIMEOUT_MS)
      child.once('message', () => {
        clearTimeout(timer)
        resolve()
      })
      child.once('error', (e) => {
        clearTimeout(timer)
        reject(
          new SqliteEngineError('connection', `The connection process could not be started: ${e.message}`),
        )
      })
      child.once('exit', () => {
        clearTimeout(timer)
        reject(
          new SqliteEngineError('connection', `The connection process ended as it started${conn.#said()}`),
        )
      })
    })
    child.on('exit', () => conn.#ended())
    child.on('error', () => conn.#ended())
    try {
      await ready
      child.on('message', (m: { id: number; reply: Reply }) => conn.#answer(m))
      const reply = (await conn.#send({ op: 'open', ...options })) as OpenReply
      conn.readOnly = reply.readOnly
      conn.file = reply.file
      return conn
    } catch (e) {
      conn.kill()
      throw e
    }
  }

  #said(): string {
    const text = this.#stderr.trim()
    return text === '' ? '' : `: ${text.split('\n').slice(-3).join(' ')}`
  }

  #answer(m: { id: number; reply: Reply }): void {
    const p = this.#pending
    if (p === null || p.id !== m.id) return
    this.#pending = null
    if (this.#killTimer !== null) {
      clearTimeout(this.#killTimer)
      this.#killTimer = null
    }
    p.resolve(m.reply)
  }

  /** The connection is no more: said once to whoever keeps count of connections. */
  #gone(): void {
    this.closed = true
    this.inTransaction = false
    const tell = this.#onExit
    this.#onExit = undefined
    tell?.()
  }

  #ended(): void {
    this.#gone()
    if (this.#killTimer !== null) {
      clearTimeout(this.#killTimer)
      this.#killTimer = null
    }
    const p = this.#pending
    this.#pending = null
    if (p === null) return
    p.reject(
      this.#cancelled
        ? new SqliteEngineError('cancelled', 'The statement was cancelled')
        : new SqliteEngineError('connection', `The connection process ended${this.#said()}`),
    )
  }

  /** One request and its answer; a failure answer is thrown as an error of this engine. */
  #send(request: Request, statement?: string): Promise<Reply> {
    if (this.closed) return Promise.reject(new SqliteEngineError('connection', 'The connection is closed'))
    return new Promise<Reply>((resolve, reject) => {
      const id = ++this.#seq
      this.#pending = {
        id,
        reject,
        resolve: (reply) => {
          if ('inTransaction' in reply) this.inTransaction = reply.inTransaction
          if (reply.ok) resolve(reply)
          else reject(errorOfReply(reply, statement))
        },
      }
      this.#child.send({ id, request }, (e) => {
        if (e === null || this.#pending?.id !== id) return
        this.#pending = null
        reject(new SqliteEngineError('connection', `The connection process cannot be reached: ${e.message}`))
      })
    })
  }

  /** Runs `fn` when every request before it has ended: the connection does one thing at a time. */
  #locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn)
    this.#queue = run.catch(() => {})
    return run
  }

  /**
   * Runs one statement and yields what it answers as it comes: its columns, its rows in batches,
   * and how it ended. Leaving the iteration early ends the statement. `user` marks text that is
   * not the engine's own (worker.ts guards it).
   */
  async *run(
    sql: string,
    params: readonly SqlValue[] = [],
    opts: { user?: boolean; signal?: AbortSignal } = {},
  ): AsyncGenerator<RunEvent> {
    let release: () => void = () => {}
    const turn = new Promise<void>((resolve) => {
      release = resolve
    })
    const before = this.#queue
    this.#queue = before.then(
      () => turn,
      () => turn,
    )
    await before.catch(() => {})
    const onAbort = () => this.cancel()
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    let open = false
    try {
      this.#cancelled = false
      if (opts.signal?.aborted === true)
        throw new SqliteEngineError('cancelled', 'The statement was cancelled')
      if (opts.user === true) this.dirty = true
      let reply = (await this.#send(
        { op: 'run', sql, params: [...params], user: opts.user === true, batch: ROW_BATCH },
        sql,
      )) as RunReply
      open = !reply.done
      yield { t: 'columns', columns: reply.columns ?? [] }
      for (;;) {
        if (this.#cancelled) throw new SqliteEngineError('cancelled', 'The statement was cancelled')
        if (reply.rows.length > 0) yield { t: 'rows', rows: reply.rows }
        if (reply.done) break
        if (this.#cancelled) throw new SqliteEngineError('cancelled', 'The statement was cancelled')
        reply = (await this.#send({ op: 'more', batch: ROW_BATCH }, sql)) as RunReply
        open = !reply.done
      }
      yield { t: 'done', changes: reply.changes, lastInsertRowid: reply.lastInsertRowid }
    } finally {
      opts.signal?.removeEventListener('abort', onAbort)
      if (open && !this.closed) await this.#send({ op: 'stop' }).catch(() => {})
      this.#cancelled = false
      release()
    }
  }

  /** One statement of the engine's own, with all its rows. */
  async query(sql: string, params: readonly SqlValue[] = []): Promise<QueryResult> {
    const out: QueryResult = { columns: [], rows: [], changes: null, lastInsertRowid: null }
    for await (const e of this.run(sql, params)) {
      if (e.t === 'columns') out.columns = e.columns
      else if (e.t === 'rows') out.rows.push(...e.rows)
      else {
        out.changes = e.changes
        out.lastInsertRowid = e.lastInsertRowid
      }
    }
    return out
  }

  /**
   * Stops the statement that is running, if one is. Between two batches of rows it simply ends;
   * inside a step SQLite cannot be reached, so after a short grace the process is ended and the
   * connection with it (an open transaction is rolled back by SQLite's own recovery).
   */
  cancel(): void {
    if (this.closed) return
    this.#cancelled = true
    if (this.#pending === null || this.#killTimer !== null) return
    this.#killTimer = setTimeout(() => {
      this.#killTimer = null
      if (this.#pending !== null) this.#child.kill('SIGKILL')
    }, CANCEL_GRACE_MS)
  }

  /** True while a statement is being run or read. */
  get busy(): boolean {
    return this.#pending !== null
  }

  /**
   * Closes the database and ends the process; resolves when the process is gone. A statement that
   * is still running is not waited for: its process is ended.
   */
  close(): Promise<void> {
    if (this.closed) return Promise.resolve()
    if (this.#pending !== null) {
      this.kill()
      return Promise.resolve()
    }
    return this.#locked(async () => {
      if (this.closed) return
      const exited = new Promise<void>((resolve) => {
        this.#child.once('exit', () => resolve())
      })
      const timer = setTimeout(() => this.kill(), 2000)
      try {
        await this.#send({ op: 'close' })
        await exited
      } catch {
        // gone already
      } finally {
        clearTimeout(timer)
        this.#gone()
      }
    })
  }

  kill(): void {
    this.#child.kill('SIGKILL')
    // a request that is waiting is answered when the process is seen to have ended
    if (this.#pending === null) this.#gone()
    else this.closed = true
  }
}
