/**
 * Runs a script the way psql would, without holding it in memory: statements one at a time, the
 * data lines of `COPY … FROM stdin` through the COPY sub-protocol, and the few backslash commands
 * a dump contains. pg_dump's plain format (with COPY blocks or `--inserts`) and this package's own
 * dumps are such scripts.
 */
import { type ScriptItem, type SqlStatement, lex, splitScript } from '@bettermyadmin/pg-sql'
import { type CopyInSink, type DumpConnection, type ServerErrorFields, errorFields } from './conn.ts'

export type LoadSource =
  | string
  | Uint8Array
  | Iterable<string | Uint8Array>
  | AsyncIterable<string | Uint8Array>

export interface LoadProgress {
  /** bytes of the script read so far (UTF-8) */
  bytes: number
  /** statements run, COPY statements included */
  statements: number
  /** data lines sent through COPY */
  rows: number
  errors: number
}

export interface LoadIssue extends ServerErrorFields {
  /** 1-based line of the script where the statement (or command) starts */
  line: number
  /** the start of the statement */
  statement: string
}

export interface LoadOptions {
  /**
   * `stop` (default): the first error ends the load, which rejects with a {@link LoadError}.
   * `continue`: errors are collected and the rest of the script still runs, as psql does without
   * ON_ERROR_STOP.
   */
  onError?: 'stop' | 'continue'
  /** run everything in one transaction, rolled back on an error or a cancel; implies `onError: 'stop'` */
  singleTransaction?: boolean
  /**
   * `\connect`: `reject` (default) ends the load, because what follows is meant for another
   * database; `ignore` carries on in the connection's database (a `pg_dump --create` script loaded
   * into a database made for it).
   */
  connect?: 'reject' | 'ignore'
  /** backslash commands other than the ones a dump holds: `error` (default) or `ignore` */
  otherCommands?: 'error' | 'ignore'
  /** keep at most this many errors (default 1000); the count in the result stays exact */
  maxErrors?: number
  onProgress?: (progress: LoadProgress) => void
  /** every error as it happens, also beyond `maxErrors` */
  onIssue?: (issue: LoadIssue) => void
  /** stops the load between statements or inside a COPY: `load` rejects with the signal's reason */
  signal?: AbortSignal
}

export interface LoadResult extends LoadProgress {
  issues: LoadIssue[]
}

/** The error a load stops with. */
export class LoadError extends Error {
  readonly issue: LoadIssue
  readonly progress: LoadProgress
  constructor(issue: LoadIssue, progress: LoadProgress) {
    super(`line ${issue.line}: ${issue.message}`)
    this.name = 'LoadError'
    this.issue = issue
    this.progress = progress
  }
}

const PIECE = 256 * 1024
/** commands that change nothing about what the statements do */
const IGNORED = new Set(['restrict', 'unrestrict', 'echo', 'qecho', 'warn', 'timing', 'pset', '.'])

/** Thrown by the reader for bytes that are no UTF-8; the loader reports it with the line it reached. */
class NotUtf8 extends Error {}

async function* pieces(source: LoadSource): AsyncGenerator<{ text: string; bytes: number }> {
  // fatal: a byte that is no UTF-8 would otherwise be stored as U+FFFD without a word
  const strict = new TextDecoder('utf-8', { fatal: true })
  const decoder = {
    decode(input?: Uint8Array, options?: { stream?: boolean }): string {
      try {
        return input === undefined ? strict.decode() : strict.decode(input, options)
      } catch {
        throw new NotUtf8()
      }
    },
  }
  let first = true
  const text = function* (decoded: string, bytes: number | null) {
    let s = decoded
    if (first) {
      first = false
      if (s.charCodeAt(0) === 0xfeff) s = s.slice(1)
    }
    if (s.length <= PIECE) {
      if (s !== '') yield { text: s, bytes: bytes ?? Buffer.byteLength(s) }
      return
    }
    for (let i = 0; i < s.length; ) {
      let end = Math.min(s.length, i + PIECE)
      // not between the halves of a surrogate pair
      if (end < s.length && (s.charCodeAt(end - 1) & 0xfc00) === 0xd800) end++
      const part = s.slice(i, end)
      yield { text: part, bytes: Buffer.byteLength(part) }
      i = end
    }
  }
  const one = function* (chunk: string | Uint8Array) {
    if (typeof chunk === 'string') yield* text(chunk, null)
    else {
      for (let i = 0; i < chunk.length; i += PIECE) {
        const part = chunk.subarray(i, i + PIECE)
        const s = decoder.decode(part, { stream: true })
        // the bytes count even when they only complete a character later
        if (s === '') yield { text: '', bytes: part.length }
        else yield* text(s, part.length)
      }
    }
  }
  if (typeof source === 'string' || source instanceof Uint8Array) yield* one(source)
  else for await (const chunk of source as AsyncIterable<string | Uint8Array>) yield* one(chunk)
  const rest = decoder.decode()
  if (rest !== '') yield* text(rest, null)
}

type CopyKind = 'in' | 'out' | null

/** Whether the statement is COPY with the client as the other end. */
export function copyDirection(statement: string): CopyKind {
  let depth = 0
  let started = false
  let previous = ''
  for (const t of lex(statement)) {
    if (t.kind === 'whitespace' || t.kind === 'lineComment' || t.kind === 'blockComment') continue
    if (!started) {
      if (t.kind !== 'keyword' || t.text.toLowerCase() !== 'copy') return null
      started = true
      continue
    }
    if (t.kind === 'punctuation') {
      if (t.text === '(' || t.text === '[') depth++
      else if (t.text === ')' || t.text === ']') depth = Math.max(0, depth - 1)
    }
    if (depth > 0) continue
    if (t.kind === 'keyword') {
      const word = t.text.toLowerCase()
      // the grammar takes either word after FROM and after TO; the direction is what counts
      if ((word === 'stdin' || word === 'stdout') && previous === 'from') return 'in'
      if ((word === 'stdin' || word === 'stdout') && previous === 'to') return 'out'
      previous = word
    } else previous = ''
  }
  return null
}

const newlines = (text: string, from: number, to: number): number => {
  let n = 0
  for (let i = text.indexOf('\n', from); i >= 0 && i < to; i = text.indexOf('\n', i + 1)) n++
  return n
}

const excerpt = (text: string) => {
  const s = text.trim()
  return s.length > 200 ? `${s.slice(0, 200)}…` : s
}

export async function load(
  conn: DumpConnection,
  source: LoadSource,
  options: LoadOptions = {},
): Promise<LoadResult> {
  const single = options.singleTransaction === true
  const stopOnError = single || (options.onError ?? 'stop') === 'stop'
  const maxErrors = options.maxErrors ?? 1000
  const signal = options.signal
  const progress: LoadProgress = { bytes: 0, statements: 0, rows: 0, errors: 0 }
  const issues: LoadIssue[] = []
  const report = () => options.onProgress?.({ ...progress })

  /** unread text; `line` is the script line its first character is on */
  let buffer = ''
  let line = 1
  let ended = false
  /** nothing in the buffer can end a statement yet */
  let quiet = true
  /** the next piece is looked at whatever it holds (a line is waited for) */
  let eager = false
  /** the COPY whose data lines are being passed on; `failed`: the server refused it, the lines are skipped */
  let copy: { sink: CopyInSink; failed: boolean; line: number; statement: string } | null = null

  const cancelled = () => {
    if (signal?.aborted)
      throw signal.reason instanceof Error ? signal.reason : new Error('the load was cancelled')
  }
  const fail = (e: unknown, at: number, statement: string) => {
    const issue: LoadIssue = { ...errorFields(e), line: at, statement: excerpt(statement) }
    progress.errors++
    if (issues.length < maxErrors) issues.push(issue)
    options.onIssue?.(issue)
    report()
    if (stopOnError) throw new LoadError(issue, { ...progress })
  }
  const consume = (count: number) => {
    line += newlines(buffer, 0, count)
    buffer = buffer.slice(count)
  }

  const run = async (item: SqlStatement, at: number) => {
    try {
      await conn.query(item.text)
      progress.statements++
      report()
    } catch (e) {
      fail(e, at, item.text)
    }
  }

  const finishCopy = async () => {
    const c = copy
    if (!c) return
    copy = null
    if (c.failed) return
    try {
      await c.sink.end()
      progress.statements++
      report()
    } catch (e) {
      fail(e, c.line, c.statement)
    }
  }
  const sendCopy = async (data: string) => {
    const c = copy
    if (!c || data === '') return
    const rows = newlines(data, 0, data.length) + (data.endsWith('\n') ? 0 : 1)
    if (c.failed) return
    try {
      await c.sink.write(data)
      progress.rows += rows
      report()
    } catch (e) {
      c.failed = true
      fail(e, c.line, c.statement)
    }
  }

  /** Passes on the data lines in the buffer. True when the block has ended. */
  const pumpCopy = async (): Promise<boolean> => {
    // the end marker: a line that holds only \.
    let from = 0
    for (;;) {
      const at = buffer.indexOf('\\.', from)
      if (at < 0) break
      from = at + 2
      if (at > 0 && buffer[at - 1] !== '\n') continue
      let stop = at + 2
      if (buffer[stop] === '\r') stop++
      if (stop >= buffer.length) {
        if (!ended) {
          // perhaps the marker, perhaps the start of a longer line: wait for the rest of it
          await sendCopy(buffer.slice(0, at))
          consume(at)
          return false
        }
      } else if (buffer[stop] !== '\n') continue
      else stop++
      await sendCopy(buffer.slice(0, at))
      consume(stop)
      await finishCopy()
      return true
    }
    // no marker yet: every complete line goes
    const complete = ended ? buffer.length : buffer.lastIndexOf('\n') + 1
    if (complete > 0) {
      await sendCopy(buffer.slice(0, complete))
      consume(complete)
    }
    if (!ended) return false
    await finishCopy()
    return true
  }

  const command = (item: Extract<ScriptItem, { kind: 'psql' }>, at: number) => {
    if (IGNORED.has(item.name)) return
    if (item.name === 'connect' || item.name === 'c') {
      if (options.connect === 'ignore') return
      const issue: LoadIssue = {
        message: `\\connect ${item.args}: the script changes database, which a load into one connection cannot follow`,
        line: at,
        statement: item.text,
      }
      progress.errors++
      issues.push(issue)
      options.onIssue?.(issue)
      throw new LoadError(issue, { ...progress })
    }
    if (item.name === 'set' && /^ON_ERROR_STOP\b/.test(item.args)) return
    if (options.otherCommands === 'ignore') return
    fail(new Error(`\\${item.name}: this psql command is not supported in a load`), at, item.text)
  }

  const process = async () => {
    for (;;) {
      cancelled()
      if (copy) {
        if (!(await pumpCopy())) return
        quiet = false
        continue
      }
      if (quiet && !ended) return
      quiet = true
      const items = splitScript(buffer)
      let consumed = 0
      for (let i = 0; i < items.length; i++) {
        cancelled()
        const item = items[i] as ScriptItem
        const at = line + item.line - 1
        if (item.kind === 'psql') {
          // a command runs to the end of its line
          if (!ended && buffer.indexOf('\n', item.end) < 0) {
            eager = true
            break
          }
          command(item, at)
          consumed = item.end
          continue
        }
        if (item.kind === 'copyData') {
          // data without a COPY statement before it (\copy … from stdin was refused): skipped
          if (!item.terminated && !ended) break
          consumed = item.end
          continue
        }
        if (item.terminator === 'eof' && !ended) break
        if (item.terminator === 'psql') {
          if (!ended && buffer.indexOf('\n', item.terminatorEnd) < 0) {
            eager = true
            break
          }
          const sent = item.terminatorCommand ?? ''
          if (!/^\\(g|;)\s*$/.test(sent)) {
            fail(new Error(`${sent.trim()}: this psql command is not supported in a load`), at, item.text)
            consumed = item.terminatorEnd
            continue
          }
        }
        const direction = copyDirection(item.text)
        if (direction === 'out') {
          fail(new Error('COPY … TO STDOUT has nowhere to send its rows in a load'), at, item.text)
          consumed = item.terminatorEnd
          continue
        }
        if (direction === 'in') {
          // the data starts on the line after the statement
          const next = items[i + 1]
          let dataStart = buffer.indexOf('\n', item.terminatorEnd)
          if (dataStart < 0) {
            if (!ended) {
              eager = true
              break
            }
            dataStart = buffer.length
          } else dataStart++
          copy = { sink: conn.copyIn(item.text), failed: false, line: at, statement: item.text }
          if (next && next.kind === 'copyData' && next.terminated && next.start === dataStart) {
            // the whole block is here
            await sendCopy(next.text)
            await finishCopy()
            let stop = next.end
            if (buffer[stop] === '\r') stop++
            if (buffer[stop] === '\n') stop++
            consumed = stop
            i++
            continue
          }
          consume(dataStart)
          consumed = -1
          break
        }
        await run(item, at)
        consumed = item.terminatorEnd
      }
      if (consumed > 0) consume(consumed)
      if (consumed >= 0) return
    }
  }

  if (single) await conn.query('BEGIN')
  try {
    for await (const piece of pieces(source)) {
      cancelled()
      progress.bytes += piece.bytes
      if (eager || copy !== null || /[;\\]/.test(piece.text)) quiet = false
      eager = false
      buffer += piece.text
      await process()
    }
    ended = true
    await process()
    if (single) await conn.query('COMMIT')
  } catch (e) {
    const open = copy as { sink: CopyInSink; failed: boolean } | null
    copy = null
    if (open && !open.failed) await open.sink.abort('the load was stopped').catch(() => {})
    if (single) await conn.query('ROLLBACK').catch(() => {})
    if (e instanceof NotUtf8) {
      // nothing after these bytes is run: what they would have stored is not what the file says
      const issue: LoadIssue = {
        message:
          'The file is not UTF-8 here. Convert it to UTF-8 first; a dump made with another client_encoding cannot be loaded as it is.',
        line: line + newlines(buffer, 0, buffer.length),
        statement: excerpt(buffer),
      }
      progress.errors++
      if (issues.length < maxErrors) issues.push(issue)
      options.onIssue?.(issue)
      report()
      throw new LoadError(issue, { ...progress })
    }
    throw e
  }
  report()
  return { ...progress, issues }
}
