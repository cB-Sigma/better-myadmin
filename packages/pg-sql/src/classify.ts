/**
 * What a query pipeline needs to know about one statement before running it: what kind it is,
 * whether it returns rows, whether it may run inside a transaction block, and whether a row limit
 * can be added. It reads tokens, not a parse tree, so every answer is a best effort that errs on
 * the safe side (`null` for "cannot tell", wrapping instead of rewriting).
 */
import { type LexOptions, type Token, lex } from './lexer.ts'

export type StatementKind =
  | 'select'
  | 'values'
  | 'table'
  | 'insert'
  | 'update'
  | 'delete'
  | 'merge'
  | 'explain'
  | 'show'
  | 'set'
  | 'copy'
  | 'do'
  | 'call'
  | 'transaction'
  | 'ddl'
  | 'utility'
  | 'unknown'

export interface StatementInfo {
  kind: StatementKind
  /** The leading keywords in upper case: 'SELECT', 'CREATE TABLE', 'ALTER SYSTEM'; '' when unknown. */
  keyword: string
  /** For WITH …: true, and `kind` is that of the main statement. */
  with: boolean
  /** Whether a result set comes back; null when it depends on what is executed (EXECUTE, CALL). */
  returnsRows: boolean | null
  /** A statement that only reads: a plain query, SHOW, or EXPLAIN without ANALYZE. */
  readOnly: boolean
  /** VACUUM, CREATE DATABASE, CREATE INDEX CONCURRENTLY, …: fails inside a transaction block. */
  noTransactionBlock: boolean
  /** A LIMIT, OFFSET or FETCH FIRST clause at the top level of a query. */
  hasLimit: boolean
  /** FOR UPDATE / FOR SHARE … at the top level of a query. */
  hasLocking: boolean
  /** SELECT … INTO table. */
  hasInto: boolean
  /** A WITH clause containing INSERT, UPDATE, DELETE or MERGE. */
  modifyingCte: boolean
  /** A RETURNING clause at the top level of a data change. */
  hasReturning: boolean
}

const QUERY_KINDS = new Set<StatementKind>(['select', 'values', 'table'])
const MAIN_WORDS: Record<string, StatementKind> = {
  select: 'select',
  values: 'values',
  table: 'table',
  insert: 'insert',
  update: 'update',
  delete: 'delete',
  merge: 'merge',
}
const TRANSACTION_WORDS = new Set([
  'begin',
  'start',
  'commit',
  'end',
  'rollback',
  'abort',
  'savepoint',
  'release',
])
const DDL_WORDS = new Set([
  'create',
  'alter',
  'drop',
  'truncate',
  'comment',
  'grant',
  'revoke',
  'security',
  'refresh',
  'import',
  'reassign',
])
/** kinds of object named right after CREATE / ALTER / DROP, for `keyword` */
const OBJECT_WORDS = new Set([
  'access',
  'aggregate',
  'cast',
  'collation',
  'conversion',
  'database',
  'default',
  'domain',
  'event',
  'extension',
  'foreign',
  'function',
  'group',
  'index',
  'language',
  'large',
  'materialized',
  'operator',
  'policy',
  'procedure',
  'publication',
  'role',
  'routine',
  'rule',
  'schema',
  'sequence',
  'server',
  'statistics',
  'subscription',
  'system',
  'table',
  'tablespace',
  'text',
  'transform',
  'trigger',
  'type',
  'user',
  'view',
])
/** words between CREATE and the object kind */
const CREATE_MODIFIERS = new Set([
  'or',
  'replace',
  'temp',
  'temporary',
  'unlogged',
  'global',
  'local',
  'unique',
  'recursive',
  'trusted',
  'procedural',
  'constraint',
])

export interface Word {
  /** lower case text of a keyword or identifier; the text itself for other tokens */
  text: string
  token: Token
  /** parenthesis depth before the token */
  depth: number
  isWord: boolean
}

function significant(statement: string, options: LexOptions): Word[] {
  const out: Word[] = []
  let depth = 0
  for (const token of lex(statement, { ...options, psql: false })) {
    if (token.kind === 'whitespace' || token.kind === 'lineComment' || token.kind === 'blockComment') continue
    if (token.kind === 'punctuation' && token.text === ')') depth = Math.max(0, depth - 1)
    const isWord = token.kind === 'keyword' || token.kind === 'identifier'
    out.push({ text: isWord ? token.text.toLowerCase() : token.text, token, depth, isWord })
    if (token.kind === 'punctuation' && token.text === '(') depth++
  }
  // a trailing semicolon is not part of the statement
  while (out.length > 0 && out[out.length - 1]!.text === ';' && out[out.length - 1]!.depth === 0) out.pop()
  return out
}

/** Describes one statement (as {@link split} returns them). */
export function classify(statement: string, options: LexOptions = {}): StatementInfo {
  return analyse(significant(statement, options)).info
}

/** The words of a statement with where its main statement starts: what changes.ts reads names from. */
export function analyseStatement(statement: string, options: LexOptions = {}): Analysis {
  return analyse(significant(statement, options))
}

export interface Analysis {
  info: StatementInfo
  words: Word[]
  /** index in `words` where the main statement (after WITH) starts */
  main: number
}

function analyse(words: Word[]): Analysis {
  const info: StatementInfo = {
    kind: 'unknown',
    keyword: '',
    with: false,
    returnsRows: false,
    readOnly: false,
    noTransactionBlock: false,
    hasLimit: false,
    hasLocking: false,
    hasInto: false,
    modifyingCte: false,
    hasReturning: false,
  }
  let main = 0
  // (SELECT …) UNION …: the first word inside the parentheses names the statement
  while (words[main]?.text === '(') main++
  const first = words[main]
  if (first === undefined || !first.isWord) return { info, words, main }

  if (first.text === 'with') {
    info.with = true
    const found = mainAfterWith(words, main, info)
    if (found < 0) return { info, words, main }
    main = found
    while (words[main]?.text === '(') main++
  }
  const head = words[main]!
  const next = words[main + 1]?.isWord ? words[main + 1]!.text : ''
  const kind = MAIN_WORDS[head.text]
  const upper = (...parts: string[]) =>
    parts
      .filter((p) => p !== '')
      .join(' ')
      .toUpperCase()

  if (kind !== undefined) {
    info.kind = kind
    info.keyword = upper(head.text)
    scanClauses(words, main, info)
    if (QUERY_KINDS.has(kind)) {
      info.returnsRows = !info.hasInto
      info.readOnly = !info.hasInto && !info.hasLocking && !info.modifyingCte
    } else info.returnsRows = info.hasReturning
    return { info, words, main }
  }
  info.keyword = upper(head.text)
  const has = (word: string) => words.some((w, i) => i > main && w.isWord && w.text === word)
  switch (head.text) {
    case 'explain': {
      info.kind = 'explain'
      info.returnsRows = true
      // EXPLAIN ANALYZE runs the statement
      info.readOnly = !explainAnalyzes(words, main)
      break
    }
    case 'show':
      info.kind = 'show'
      info.returnsRows = true
      info.readOnly = true
      break
    case 'set':
    case 'reset':
      info.kind = 'set'
      break
    case 'copy':
      info.kind = 'copy'
      break
    case 'do':
      info.kind = 'do'
      break
    case 'call':
      info.kind = 'call'
      info.returnsRows = null
      break
    case 'execute':
      info.kind = 'utility'
      info.returnsRows = null
      break
    case 'fetch':
      info.kind = 'utility'
      info.returnsRows = true
      break
    case 'prepare':
      if (next === 'transaction') {
        info.kind = 'transaction'
        info.keyword = 'PREPARE TRANSACTION'
      } else info.kind = 'utility'
      break
    default:
      if (TRANSACTION_WORDS.has(head.text)) {
        info.kind = 'transaction'
        if (next === 'prepared' || (head.text === 'start' && next === 'transaction')) {
          info.keyword = upper(head.text, next)
        }
        info.noTransactionBlock = next === 'prepared'
      } else if (DDL_WORDS.has(head.text)) {
        info.kind = 'ddl'
        info.keyword = upper(head.text, ...objectWords(words, main))
        info.noTransactionBlock = ddlOutsideTransaction(head.text, words, main, has)
      } else if (head.token.kind === 'keyword') {
        info.kind = 'utility'
        info.noTransactionBlock = utilityOutsideTransaction(head.text, words, main, has)
      }
  }
  return { info, words, main }
}

/** Skips the common table expressions after WITH; returns the index of the main statement. */
function mainAfterWith(words: Word[], withIndex: number, info: StatementInfo): number {
  const depth = words[withIndex]!.depth
  let i = withIndex + 1
  if (words[i]?.text === 'recursive') i++
  for (;;) {
    // name [ (columns) ] AS [ [NOT] MATERIALIZED ] ( query )
    while (i < words.length && !(words[i]!.depth === depth && words[i]!.text === 'as')) i++
    if (i >= words.length) return -1
    i++
    if (words[i]?.text === 'not') i++
    if (words[i]?.text === 'materialized') i++
    if (words[i]?.text !== '(') return -1
    const inner = words[i + 1]
    if (inner?.isWord && ['insert', 'update', 'delete', 'merge'].includes(inner.text))
      info.modifyingCte = true
    i++
    while (i < words.length && words[i]!.depth > depth) i++
    // at the closing parenthesis
    i++
    // SEARCH … / CYCLE … clauses, then a comma or the main statement
    for (;;) {
      const w = words[i]
      if (w === undefined) return -1
      if (w.depth === depth && w.text === ',') {
        i++
        break
      }
      if (w.depth === depth && (w.text === '(' || (w.isWord && MAIN_WORDS[w.text] !== undefined))) return i
      i++
    }
  }
}

/** Finds the clauses at the top level of the statement that starts at `main`. */
function scanClauses(words: Word[], main: number, info: StatementInfo): void {
  const depth = words[main]!.depth
  const isQuery = QUERY_KINDS.has(info.kind)
  for (let i = main + 1; i < words.length; i++) {
    const w = words[i]!
    // a query in parentheses, (SELECT …) LIMIT 1, has its outer clauses one level up
    if (w.depth > depth || w.token.kind !== 'keyword') continue
    const next = words[i + 1]?.isWord ? words[i + 1]!.text : ''
    if (isQuery) {
      if (w.text === 'limit' || w.text === 'offset') info.hasLimit = true
      else if (w.text === 'fetch' && (next === 'first' || next === 'next')) info.hasLimit = true
      else if (w.text === 'for' && ['update', 'no', 'share', 'key'].includes(next)) info.hasLocking = true
      else if (w.text === 'into' && w.depth === depth && info.kind === 'select') info.hasInto = true
    } else if (w.text === 'returning' && w.depth === depth) info.hasReturning = true
  }
}

function explainAnalyzes(words: Word[], main: number): boolean {
  const next = words[main + 1]
  if (next === undefined) return false
  if (next.text === 'analyze' || next.text === 'analyse') return true
  if (next.text !== '(') return false
  // EXPLAIN (ANALYZE, BUFFERS) / (ANALYZE false)
  for (let i = main + 2; i < words.length && words[i]!.depth > words[main]!.depth; i++) {
    const w = words[i]!
    if (w.text !== 'analyze' && w.text !== 'analyse') continue
    const value = words[i + 1]?.text.toLowerCase().replace(/'/g, '') ?? ''
    return !['false', 'off', '0', 'no', 'f'].includes(value)
  }
  return false
}

/** 'TABLE' for CREATE TEMP TABLE, 'MATERIALIZED VIEW', 'INDEX' for CREATE UNIQUE INDEX. */
function objectWords(words: Word[], main: number): string[] {
  let i = main + 1
  while (words[i]?.isWord && CREATE_MODIFIERS.has(words[i]!.text)) i++
  const first = words[i]
  if (first === undefined || !first.isWord || !OBJECT_WORDS.has(first.text)) return []
  const second = words[i + 1]?.isWord ? words[i + 1]!.text : ''
  const pairs: Record<string, string[]> = {
    materialized: ['view'],
    foreign: ['table', 'data'],
    event: ['trigger'],
    access: ['method'],
    large: ['object'],
    default: ['privileges'],
    text: ['search'],
    operator: ['class', 'family'],
    user: ['mapping'],
  }
  return pairs[first.text]?.includes(second) ? [first.text, second] : [first.text]
}

type Has = (word: string) => boolean

function ddlOutsideTransaction(head: string, words: Word[], main: number, has: Has): boolean {
  const object = objectWords(words, main).join(' ')
  if (head === 'create' || head === 'drop') {
    if (object === 'database' || object === 'tablespace') return true
    if (object === 'index' && has('concurrently')) return true
    // creating one makes a replication slot unless told otherwise; dropping one drops the slot
    if (object === 'subscription') return true
  }
  if (head === 'alter') {
    if (object === 'system') return true
    // ALTER DATABASE … SET TABLESPACE
    if (object === 'database' && has('tablespace')) return true
    if (object === 'table' && has('detach') && has('concurrently')) return true
  }
  return false
}

function utilityOutsideTransaction(head: string, words: Word[], main: number, has: Has): boolean {
  if (head === 'vacuum') return true
  if (head === 'reindex') {
    const target = words.find((w, i) => i > main && w.depth === words[main]!.depth && w.isWord)?.text
    return has('concurrently') || target === 'database' || target === 'system'
  }
  // CLUSTER and REPACK without a table work through every table, each in its own transaction
  if (head === 'cluster' || head === 'repack') {
    const named = words.some(
      (w, i) => i > main && w.depth === words[main]!.depth && w.token.kind !== 'keyword',
    )
    return !named || has('concurrently')
  }
  if (head === 'discard') return words[main + 1]?.text === 'all'
  return false
}

/**
 * The statement with a row limit: `LIMIT limit OFFSET offset` appended to a plain query, or the
 * query wrapped in a sub-select when it has a limit or locking clause of its own. Null when the
 * statement is not a query that can be limited (a data change, SELECT INTO, a WITH that changes
 * data, anything that is not SELECT / VALUES / TABLE, or more than one statement).
 */
export function withLimit(
  statement: string,
  limit: number,
  offset = 0,
  options: LexOptions = {},
): string | null {
  if (!Number.isSafeInteger(limit) || limit < 0 || !Number.isSafeInteger(offset) || offset < 0) {
    throw new RangeError('limit and offset must be non-negative integers')
  }
  const words = significant(statement, options)
  const { info } = analyse(words)
  if (!QUERY_KINDS.has(info.kind) || info.hasInto || info.modifyingCte) return null
  const last = words[words.length - 1]
  if (last === undefined) return null
  // psql variables and parameters are left for the caller; an unclosed token cannot be extended
  if (words.some((w) => w.token.kind === 'error')) return null
  if (lex(statement, { ...options, psql: false }).some((t) => t.unterminated)) return null
  // more than one statement: a limit would only reach the last
  if (words.some((w) => w.token.kind === 'punctuation' && w.text === ';')) return null
  const body = statement.slice(words[0]!.token.start, last.token.end)
  const clause = `LIMIT ${limit}` + (offset > 0 ? ` OFFSET ${offset}` : '')
  if (!info.hasLimit && !info.hasLocking) return `${body}\n${clause}`
  return `SELECT * FROM (\n${body}\n) AS bma_page\n${clause}`
}
