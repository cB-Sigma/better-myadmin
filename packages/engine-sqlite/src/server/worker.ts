/**
 * The process of one connection: it opens one database with Node's SQLite and runs what the
 * connection (conn.ts) sends, one request at a time.
 *
 * A process and not a thread, because SQLite here cannot be interrupted: a statement that runs
 * long inside one step ends only when its thread does, and a thread of this process cannot be
 * ended while it is inside SQLite. A process can be killed at any moment, which SQLite is built to
 * survive (the journal or the WAL undoes what was not committed).
 *
 * This is also where the rules on files are enforced a second time: the process is given database
 * names and the rules, never a path, and it resolves a name itself right before it opens it.
 *
 * Loaded by a plain Node that strips types: no syntax that needs compiling, and no import of a
 * package that has any.
 */
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { classifyStatement, quoteSqliteName, statementTokens } from '@bettermyadmin/sqlite-sql'
import { FileRuleError, readOnlyUri, resolveDatabase, sameFile } from './files.ts'
import type { ColumnInfo, ErrorReply, OpenOptions, Reply, Request, RunReply, SqlValue } from './protocol.ts'

/** The parts of node:sqlite this file uses, some of which the type package does not know yet. */
interface Statement {
  setReadBigInts(on: boolean): void
  setReturnArrays(on: boolean): void
  columns(): {
    column: string | null
    database: string | null
    name: string
    table: string | null
    type: string | null
  }[]
  iterate(...params: SqlValue[]): Iterator<SqlValue[]>
  all(...params: SqlValue[]): SqlValue[][]
  run(...params: SqlValue[]): unknown
  readonly sourceSQL: string
}
interface Database {
  prepare(sql: string): Statement
  exec(sql: string): void
  function(
    name: string,
    options: { deterministic?: boolean; varargs?: boolean; useBigIntArguments?: boolean },
    fn: (...args: SqlValue[]) => SqlValue,
  ): void
  close(): void
  readonly isTransaction: boolean
}

/** How long one answer may collect rows before it is sent, in milliseconds. */
const SLICE_MS = 40

class Refusal extends Error {
  refused: NonNullable<ErrorReply['refused']>
  constructor(refused: NonNullable<ErrorReply['refused']>, message: string) {
    super(message)
    this.refused = refused
  }
}

/**
 * `bma_fingerprint(a, b, …)`: a digest of the values with their storage classes, for the engine's
 * own statements. A record without a usable key is addressed by its rowid, and the fingerprint of
 * its values says whether the row at that rowid is still the record that was read (a rowid is
 * given to another row once its own is deleted).
 */
function fingerprint(...values: SqlValue[]): string {
  const hash = createHash('sha256')
  for (const v of values) {
    const [tag, body] =
      v === null
        ? ['n', '']
        : typeof v === 'bigint'
          ? ['i', String(v)]
          : typeof v === 'number'
            ? ['f', Object.is(v, -0) ? '-0' : String(v)]
            : typeof v === 'string'
              ? ['t', v]
              : ['b', v]
    const bytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : body
    hash.update(`${tag}${bytes.length}:`)
    hash.update(bytes)
  }
  return hash.digest('hex').slice(0, 32)
}

/**
 * `bma_regexp(pattern, text)` and `bma_regexp_replace(text, pattern, replacement)`: SQLite has no
 * regular expressions of its own. For the engine's find and replace (replace.ts); the expressions
 * are JavaScript's. A pattern that is none fails the statement.
 */
let compiled: { pattern: string; test: RegExp; all: RegExp } | null = null
function regexpOf(pattern: SqlValue): { test: RegExp; all: RegExp } {
  const text = String(pattern ?? '')
  if (compiled === null || compiled.pattern !== text)
    compiled = { pattern: text, test: new RegExp(text, 'u'), all: new RegExp(text, 'gu') }
  return compiled
}
const regexpMatch = (pattern: SqlValue, value: SqlValue): SqlValue =>
  value === null ? null : regexpOf(pattern).test.test(String(value)) ? 1n : 0n
const regexpReplace = (value: SqlValue, pattern: SqlValue, replacement: SqlValue): SqlValue =>
  value === null ? null : String(value).replace(regexpOf(pattern).all, String(replacement ?? ''))

let db: Database | null = null
let options: OpenOptions | null = null
/** The schemas the rules attached, by name, with the file each must be. */
const attached = new Map<string, string>()
let running: { rows: Iterator<SqlValue[]>; before: bigint; user: boolean } | null = null

const database = (): Database => {
  if (db === null) throw new Refusal('invalid', 'The connection is not open')
  return db
}

function array(sql: string, ...params: SqlValue[]): SqlValue[][] {
  const st = database().prepare(sql)
  st.setReadBigInts(true)
  st.setReturnArrays(true)
  return st.all(...params)
}

const totalChanges = (): bigint => (array('SELECT total_changes()')[0]?.[0] as bigint | undefined) ?? 0n

function open(o: OpenOptions): Reply {
  if (db !== null) throw new Refusal('invalid', 'The connection is already open')
  const common = {
    timeout: Math.max(0, Math.trunc(o.busyTimeout)),
    enableForeignKeyConstraints: o.foreignKeys,
    enableDoubleQuotedStringLiterals: o.doubleQuotedStrings,
    // the default, said: no extension is ever loaded into this process
    allowExtension: false,
  }
  let file = ''
  let readOnly = false
  if (o.database === null) {
    db = new DatabaseSync(':memory:', common) as unknown as Database
  } else {
    const found = resolveDatabase(o.settings, o.database)
    db = new DatabaseSync(found.path, { ...common, readOnly: found.readOnly }) as unknown as Database
    if (!sameFile(found)) {
      db.close()
      db = null
      throw new Refusal('permission', `"${o.database}" changed while it was being opened`)
    }
    file = found.path
    readOnly = found.readOnly
  }
  options = o
  // a schema cannot make a view or trigger run what only top-level SQL may; corrupt pages are noticed
  db.exec('PRAGMA trusted_schema = OFF; PRAGMA cell_size_check = ON')
  db.function(
    'bma_fingerprint',
    { deterministic: true, varargs: true, useBigIntArguments: true },
    fingerprint,
  )
  db.function('bma_regexp', { deterministic: true }, regexpMatch)
  db.function('bma_regexp_replace', { deterministic: true }, regexpReplace)
  return { ok: true, readOnly, file }
}

/**
 * ATTACH as the rules allow it: the text names a database of this server (or a new database in
 * memory), and what is attached is the file the rules resolve that name to. The text's own file
 * name never reaches SQLite.
 */
function attach(file: string | null, alias: string | null): void {
  if (options === null) throw new Refusal('invalid', 'The connection is not open')
  if (file === null || alias === null)
    throw new Refusal(
      'permission',
      "ATTACH takes the name of a database of this server as a string constant, and AS with a name: ATTACH 'name' AS alias",
    )
  let found: ReturnType<typeof resolveDatabase> | null = null
  if (file !== ':memory:') {
    try {
      found = resolveDatabase(options.settings, file)
    } catch (e) {
      if (e instanceof FileRuleError)
        throw new Refusal(
          'permission',
          `ATTACH opens only the databases of this server, by their names: ${e.message}`,
        )
      throw e
    }
  }
  const key = alias.toLowerCase()
  const before = attached.get(key)
  const restore = () => {
    if (before === undefined) attached.delete(key)
    else attached.set(key, before)
  }
  attached.set(key, found?.path ?? '')
  try {
    // a file the rules make read-only is attached through a URI, the one form that can say so
    const target = found === null ? ':memory:' : found.readOnly ? readOnlyUri(found.path) : found.path
    database()
      .prepare(`ATTACH DATABASE ? AS ${quoteSqliteName(alias)}`)
      .run(target)
  } catch (e) {
    restore()
    throw e
  }
  if (found !== null && !sameFile(found)) {
    database().exec(`DETACH DATABASE ${quoteSqliteName(alias)}`)
    restore()
    throw new Refusal('permission', `"${file}" changed while it was being attached`)
  }
}

/** What a statement of the user's may not do, whatever the database would allow. */
function guard(sql: string): { attach: { file: string | null; alias: string | null } } | null {
  const facts = classifyStatement(sql)
  // an explained statement is not run; a PRAGMA is acted on when it is compiled, explained or not
  if (facts.explain && facts.pragma === null) return null
  // never SQLite's own ATTACH on the user's text, however little of the statement was understood
  if (facts.kind === 'attach') return { attach: facts.attach ?? { file: null, alias: null } }
  if (facts.kind === 'vacuum' && facts.vacuumInto)
    throw new Refusal('permission', 'VACUUM INTO writes a file: it is not allowed here')
  if (
    facts.pragma !== null &&
    (facts.pragma.name === 'temp_store_directory' || facts.pragma.name === 'data_store_directory') &&
    facts.pragma.assigns
  )
    throw new Refusal('permission', `PRAGMA ${facts.pragma.name} names a directory: it cannot be set here`)
  return null
}

/**
 * After a statement of the user's: every attached schema is one the rules attached. Whatever else
 * is there is detached, and the statement fails: this does not depend on how the text was read.
 */
function checkAttached(): void {
  const strangers: string[] = []
  const present = new Set<string>()
  for (const row of array('PRAGMA database_list')) {
    const name = String(row[1])
    if (Number(row[0]) < 2) continue
    const expected = attached.get(name.toLowerCase())
    if (expected === undefined || expected !== String(row[2] ?? '')) strangers.push(name)
    else present.add(name.toLowerCase())
  }
  // what the user detached is no longer one of them
  for (const key of [...attached.keys()]) if (!present.has(key)) attached.delete(key)
  if (strangers.length === 0) return
  for (const name of strangers) {
    try {
      database().exec(`DETACH DATABASE ${quoteSqliteName(name)}`)
    } catch {
      // still attached: the connection must not go on with it
      process.exit(3)
    }
  }
  throw new Refusal('permission', 'A database was attached that is not one of this server: it was detached')
}

function batch(limit: number, columns?: ColumnInfo[]): RunReply {
  const state = running
  if (state === null) throw new Refusal('invalid', 'No statement is running')
  const rows: SqlValue[][] = []
  const until = performance.now() + SLICE_MS
  let done = false
  try {
    while (rows.length < limit) {
      const next = state.rows.next()
      if (next.done === true) {
        done = true
        break
      }
      rows.push(next.value)
      if (performance.now() >= until) break
    }
  } catch (e) {
    running = null
    // a statement that failed is put back, or it stays "in progress" and holds its locks
    try {
      state.rows.return?.()
    } catch {}
    throw e
  }
  let changes: number | null = null
  let lastInsertRowid: bigint | null = null
  if (done) {
    running = null
    if (totalChanges() !== state.before) {
      const [c, r] = array('SELECT changes(), last_insert_rowid()')[0] as [bigint, bigint]
      changes = Number(c)
      lastInsertRowid = r
    }
    if (state.user) checkAttached()
  }
  return {
    ok: true,
    ...(columns !== undefined ? { columns } : {}),
    rows,
    done,
    changes,
    lastInsertRowid,
    inTransaction: database().isTransaction,
  }
}

function run(req: Extract<Request, { op: 'run' }>): RunReply {
  const d = database()
  if (running !== null) {
    running.rows.return?.()
    running = null
  }
  const empty: RunReply = {
    ok: true,
    columns: [],
    rows: [],
    done: true,
    changes: null,
    lastInsertRowid: null,
    inTransaction: d.isTransaction,
  }
  if (statementTokens(req.sql).length === 0) return empty
  if (req.user) {
    const special = guard(req.sql)
    if (special !== null) {
      if (req.params.length > 0) throw new Refusal('invalid', 'ATTACH takes no parameters')
      attach(special.attach.file, special.attach.alias)
      checkAttached()
      return { ...empty, changes: 0 }
    }
  }
  const st = d.prepare(req.sql)
  // SQLite compiles the first statement of a text: what the text holds beyond it would be dropped
  if (statementTokens(req.sql.slice(st.sourceSQL.length)).length > 0)
    throw new Refusal('invalid', 'The text holds more than one statement')
  st.setReadBigInts(true)
  st.setReturnArrays(true)
  const columns = st.columns().map(
    (c): ColumnInfo => ({
      name: c.name,
      schema: c.database,
      table: c.table,
      column: c.column,
      type: c.type,
    }),
  )
  running = { rows: st.iterate(...req.params), before: totalChanges(), user: req.user }
  return batch(req.batch, columns)
}

function handle(req: Request): Reply {
  switch (req.op) {
    case 'open':
      return open(req)
    case 'run':
      return run(req)
    case 'more':
      return batch(req.batch)
    case 'stop': {
      const state = running
      running = null
      state?.rows.return?.()
      if (state?.user === true) checkAttached()
      return { ok: true }
    }
    case 'close':
      running = null
      db?.close()
      db = null
      return { ok: true }
  }
}

function failure(e: unknown): ErrorReply {
  const inTransaction = db?.isTransaction ?? false
  if (e instanceof Refusal)
    return { ok: false, message: e.message, errcode: null, refused: e.refused, inTransaction }
  if (e instanceof FileRuleError)
    return {
      ok: false,
      message: e.message,
      errcode: null,
      refused: e.kind === 'not-found' ? 'not-found' : e.kind === 'config' ? 'config' : 'permission',
      inTransaction,
    }
  const err = e as { message?: unknown; errcode?: unknown; code?: unknown }
  const message = typeof err?.message === 'string' ? err.message : String(e)
  if (typeof err?.errcode === 'number') return { ok: false, message, errcode: err.errcode, inTransaction }
  // a value that cannot be bound, a statement used wrongly: the driver's own refusals
  return { ok: false, message, errcode: null, refused: 'invalid', inTransaction }
}

process.on('message', (message: { id: number; request: Request }) => {
  let reply: Reply
  try {
    reply = handle(message.request)
  } catch (e) {
    reply = failure(e)
  }
  process.send?.({ id: message.id, reply })
  if (message.request.op === 'close') process.disconnect?.()
})
// the application is gone: so is the connection
process.on('disconnect', () => process.exit(0))
process.send?.({ ready: true })
