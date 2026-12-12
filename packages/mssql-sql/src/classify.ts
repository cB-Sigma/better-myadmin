/**
 * What a query pipeline needs to know about one batch before running it. A batch may hold several
 * statements and T-SQL does not require a separator between them, so finding them takes a parser;
 * this reads words. Every answer errs on the safe side: `single` is true only when the words leave
 * no doubt, and a batch that is not single is never rewritten.
 */
import { isReserved } from './keywords.ts'
import { type Token, isTrivia, lexTsql } from './lexer.ts'
import { unquoteName } from './quote.ts'

export type StatementKind =
  | 'select'
  | 'insert'
  | 'update'
  | 'delete'
  | 'merge'
  /** EXEC, or a batch that starts with a name: the name of a procedure */
  | 'exec'
  | 'ddl'
  | 'transaction'
  | 'set'
  | 'use'
  | 'declare'
  /** IF, WHILE, BEGIN … END, and what goes with them */
  | 'control'
  | 'utility'
  | 'unknown'

export type Effect = 'read' | 'data' | 'structure' | 'session' | 'other'

export interface BatchInfo {
  /** Of the first statement. */
  kind: StatementKind
  /** The leading keywords in upper case: 'SELECT', 'CREATE TABLE', 'EXEC'; '' when unknown. */
  keyword: string
  /** The batch starts with WITH (a common table expression); `kind` is that of its main statement. */
  with: boolean
  /** The batch is one statement, as far as its words can tell. */
  single: boolean
  /** CREATE or ALTER of a procedure, function, trigger or view: the rest of the batch is its body. */
  module: boolean
  /**
   * The first word is a name, not a keyword: the server runs the procedure of that name
   * (`sp_who`, and also `SELEC 1`, which fails as "could not find stored procedure").
   */
  procedure: string | null
  /** Whether a result comes back: null when it depends on what is executed. */
  returnsRows: boolean | null
  /** The strongest effect of the batch's statements. */
  effect: Effect
  /** The database of a single `USE`. */
  use: string | null
  /** A statement the server refuses inside a transaction (CREATE DATABASE, BACKUP, …). */
  noTransaction: boolean
  /** Of a single query: clauses at its top level. */
  distinct: boolean
  hasTop: boolean
  hasInto: boolean
  setOperator: boolean
  hasOrderBy: boolean
  hasOffset: boolean
  /** FOR XML, FOR JSON, FOR BROWSE. */
  hasFor: boolean
  hasOption: boolean
}

/** Words that begin a statement when they are not part of the one before. */
const STARTERS = new Set(
  `select insert update delete merge exec execute with declare set if while begin end else create
  alter drop truncate print use return waitfor raiserror throw grant revoke deny commit rollback save
  backup restore dbcc kill goto break continue open close fetch deallocate checkpoint reconfigure
  shutdown revert bulk enable disable readtext writetext updatetext setuser dump load`.split(/\s+/),
)

const KIND: Readonly<Record<string, StatementKind>> = {
  select: 'select',
  insert: 'insert',
  bulk: 'insert',
  update: 'update',
  delete: 'delete',
  merge: 'merge',
  exec: 'exec',
  execute: 'exec',
  declare: 'declare',
  set: 'set',
  use: 'use',
  if: 'control',
  while: 'control',
  begin: 'control',
  end: 'control',
  else: 'control',
  return: 'control',
  goto: 'control',
  break: 'control',
  continue: 'control',
  create: 'ddl',
  alter: 'ddl',
  drop: 'ddl',
  truncate: 'ddl',
  grant: 'ddl',
  revoke: 'ddl',
  deny: 'ddl',
  enable: 'ddl',
  disable: 'ddl',
  commit: 'transaction',
  rollback: 'transaction',
  save: 'transaction',
}

const EFFECT: Readonly<Record<StatementKind, Effect>> = {
  select: 'read',
  insert: 'data',
  update: 'data',
  delete: 'data',
  merge: 'data',
  exec: 'other',
  ddl: 'structure',
  transaction: 'session',
  set: 'session',
  use: 'session',
  declare: 'read',
  control: 'read',
  utility: 'other',
  unknown: 'other',
}
const RANK: readonly Effect[] = ['read', 'session', 'other', 'data', 'structure']
const stronger = (a: Effect, b: Effect): Effect => (RANK.indexOf(b) > RANK.indexOf(a) ? b : a)

const LOOSE = new Set(['load', 'dump', 'open', 'close', 'save', 'disable', 'enable'])
const MODULES = new Set(['procedure', 'proc', 'function', 'trigger', 'view'])
/** Words between CREATE and the kind of object. */
const CREATE_MODIFIERS = new Set([
  'or',
  'alter',
  'unique',
  'clustered',
  'nonclustered',
  'external',
  'primary',
])
const TWO_WORD_OBJECTS = new Set([
  'table',
  'index',
  'view',
  'procedure',
  'proc',
  'function',
  'trigger',
  'database',
  'schema',
  'type',
  'sequence',
  'synonym',
  'login',
  'user',
  'role',
  'statistics',
  'xml',
  'columnstore',
  'assembly',
  'certificate',
  'partition',
  'queue',
  'service',
  'fulltext',
  'default',
  'rule',
  'aggregate',
  'credential',
  'endpoint',
  'server',
  'availability',
  'security',
  'master',
  'symmetric',
  'asymmetric',
  'application',
  'contract',
  'message',
  'route',
  'event',
  'resource',
  'workload',
  'spatial',
  'selective',
  'column',
  'broker',
  'remote',
  'search',
  'cryptographic',
  'authorization',
])

interface Word {
  /** Lower case; '' for a token that is not a word. */
  w: string
  t: Token
  depth: number
}

/** The tokens that are not white space or comments, with the parenthesis depth each is at. */
function significant(text: string): Word[] {
  const out: Word[] = []
  let depth = 0
  for (const t of lexTsql(text)) {
    if (isTrivia(t)) continue
    if (t.kind === 'punctuation' && t.text === ')') depth = Math.max(0, depth - 1)
    out.push({ w: t.kind === 'word' ? t.text.toLowerCase() : '', t, depth })
    if (t.kind === 'punctuation' && t.text === '(') depth++
  }
  return out
}

interface Statement {
  /** Index of its first word. */
  from: number
  word: string
}

/**
 * Where statements begin at the top level of the batch. Returns null when the batch has a
 * construct whose extent words cannot tell (a block, a MERGE without its semicolon).
 */
function statements(words: readonly Word[]): Statement[] | null {
  const out: Statement[] = []
  let current = null as Statement | null
  /** Of the current statement. */
  let cteMainSeen = false
  let sourceSeen = false
  let setSeen = false
  let cursor = false
  let caseDepth = 0
  let ended = true
  for (let i = 0; i < words.length; i++) {
    const { w, t, depth } = words[i] as Word
    if (w === 'case') caseDepth++
    else if (w === 'end' && caseDepth > 0) {
      caseDepth--
      continue
    }
    if (depth > 0 || (w === 'else' && caseDepth > 0)) continue
    if (t.kind === 'punctuation' && t.text === ';') {
      ended = true
      continue
    }
    const prev = i > 0 ? (words[i - 1] as Word).w : ''
    const prev2 = i > 1 ? (words[i - 2] as Word).w : ''
    const start = (): void => {
      current = { from: i, word: w }
      out.push(current)
      cteMainSeen = false
      sourceSeen = false
      setSeen = false
      cursor = false
      ended = false
    }
    if (ended || current === null) {
      start()
      continue
    }
    if (!STARTERS.has(w)) {
      if (w === 'cursor' && current.word === 'declare') cursor = true
      if (w === 'values' || w === 'default') sourceSeen = sourceSeen || current.word === 'insert'
      continue
    }
    const kind: string = current.word
    // statements whose words include other statements' first words, up to their semicolon
    if (kind === 'merge' || kind === 'grant' || kind === 'revoke' || kind === 'deny') continue
    if (kind === 'with' && !cteMainSeen) {
      // WITH a AS (…), b AS (…) SELECT …: the first statement word after the lists is the main one
      if (w === 'select' || w === 'insert' || w === 'update' || w === 'delete' || w === 'merge') {
        cteMainSeen = true
        if (w === 'merge') return null
        current.word = `with ${w}`
        continue
      }
    }
    const main = kind.startsWith('with ') ? kind.slice(5) : kind
    if (w === 'with') continue // a hint or an option; a CTE follows a semicolon
    if (w === 'select') {
      if (prev === 'union' || prev === 'all' || prev === 'except' || prev === 'intersect') continue
      if ((main === 'insert' || main === 'bulk') && !sourceSeen) {
        sourceSeen = true
        continue
      }
      if (kind === 'declare' && cursor && prev === 'for') continue
    }
    if ((w === 'exec' || w === 'execute') && main === 'insert' && !sourceSeen) {
      sourceSeen = true
      continue
    }
    if (w === 'insert' && prev === 'bulk') continue
    if (w === 'set') {
      if (main === 'update' && !setSeen) {
        setSeen = true
        continue
      }
      if ((prev === 'delete' || prev === 'update') && prev2 === 'on') continue
      if (main === 'alter') continue
    }
    if ((w === 'update' || w === 'delete') && (prev === 'on' || prev === 'for')) continue
    if (w === 'fetch' && (prev === 'rows' || prev === 'row')) continue
    if (
      w === 'if' &&
      (words[i + 1] as Word | undefined)?.w === 'exists' &&
      (main === 'drop' || main === 'alter')
    )
      continue
    if (main === 'alter' && (w === 'drop' || w === 'alter' || w === 'enable' || w === 'disable')) continue
    if ((main === 'begin' || main === 'commit' || main === 'rollback' || main === 'save') && w === 'tran')
      continue
    // option words of other statements as well (WITH … LOAD, CLOSE of a key, ENABLE of a trigger
    // in ALTER TABLE): a statement of their own only after a semicolon
    if (LOOSE.has(w)) continue
    start()
  }
  return out
}

/** `CREATE OR ALTER PROCEDURE` → the kind of object, lower case; '' when there is none. */
function objectWord(words: readonly Word[], from: number): { object: string; keyword: string } {
  const head = (words[from] as Word).w
  let i = from + 1
  while (i < words.length && CREATE_MODIFIERS.has((words[i] as Word).w)) i++
  const object = (words[i] as Word | undefined)?.w ?? ''
  if (!TWO_WORD_OBJECTS.has(object)) return { object: '', keyword: head.toUpperCase() }
  return { object, keyword: `${head} ${object === 'proc' ? 'procedure' : object}`.toUpperCase() }
}

const NO_TRANSACTION = new Set(['database', 'fulltext'])

/** Describes a batch from its words. */
export function classifyBatch(text: string): BatchInfo {
  const words = significant(text)
  const info: BatchInfo = {
    kind: 'unknown',
    keyword: '',
    with: false,
    single: false,
    module: false,
    procedure: null,
    returnsRows: false,
    effect: 'other',
    use: null,
    noTransaction: false,
    distinct: false,
    hasTop: false,
    hasInto: false,
    setOperator: false,
    hasOrderBy: false,
    hasOffset: false,
    hasFor: false,
    hasOption: false,
  }
  const first = words[0]
  if (first === undefined) {
    info.effect = 'read'
    return info
  }

  // a name where a statement would start: the procedure of that name, without EXEC
  if (
    first.t.kind === 'bracketed' ||
    first.t.kind === 'quoted' ||
    (first.t.kind === 'word' && !isReserved(first.w) && !STARTERS.has(first.w) && !first.w.startsWith('@'))
  ) {
    const rest = statements(words.slice(1))
    info.kind = 'exec'
    info.keyword = 'EXEC'
    info.procedure = unquoteName(first.t.text)
    info.returnsRows = null
    info.effect = 'other'
    // its arguments are not statement words; anything that is one starts another statement
    info.single =
      rest !== null &&
      (rest.length === 0 || (rest.length === 1 && !STARTERS.has((rest[0] as Statement).word)))
    if (!info.single) info.effect = batchEffect(words, 'other')
    return info
  }

  if ((first.w === 'create' || first.w === 'alter') && MODULES.has(objectWord(words, 0).object)) {
    info.kind = 'ddl'
    info.keyword = objectWord(words, 0).keyword
    info.module = true
    info.single = true
    info.effect = 'structure'
    return info
  }

  const list = statements(words)
  const head = list?.[0]
  const word = head?.word ?? first.w
  info.with = word.startsWith('with')
  const main = word.startsWith('with ') ? word.slice(5) : word
  info.kind = KIND[main] ?? (STARTERS.has(main) ? 'utility' : 'unknown')
  if (main === 'begin') {
    const next = (words[1] as Word | undefined)?.w ?? ''
    if (next === 'tran' || next === 'transaction' || next === 'distributed') info.kind = 'transaction'
  }
  const object = info.kind === 'ddl' ? objectWord(words, 0) : null
  info.keyword =
    object !== null
      ? object.keyword
      : info.kind === 'exec'
        ? 'EXEC'
        : info.kind === 'unknown' && !STARTERS.has(main)
          ? ''
          : info.with
            ? `WITH ${main.toUpperCase()}`.trim()
            : main.toUpperCase()
  info.single = list !== null && list.length === 1 && info.kind !== 'control' && info.kind !== 'unknown'
  if (main === 'merge') {
    // a MERGE ends with its semicolon: single when nothing follows it
    const semi = words.findIndex((x) => x.depth === 0 && x.t.text === ';' && x.t.kind === 'punctuation')
    info.single = list !== null && list.length === 1 && (semi < 0 || semi === words.length - 1)
  }
  info.effect = batchEffect(words, EFFECT[info.kind])
  if (object !== null && NO_TRANSACTION.has(object.object)) info.noTransaction = true
  if (
    main === 'backup' ||
    main === 'restore' ||
    main === 'reconfigure' ||
    main === 'kill' ||
    main === 'shutdown'
  )
    info.noTransaction = true

  if (info.single && info.kind === 'use') {
    const name = words[1]?.t
    if (name !== undefined && (name.kind === 'word' || name.kind === 'bracketed' || name.kind === 'quoted'))
      info.use = unquoteName(name.text)
  }

  if (info.single && info.kind === 'select') {
    const from = head?.from ?? 0
    // the main SELECT of a WITH is the first one at the top level
    let at = from
    if (info.with)
      while (at < words.length && !((words[at] as Word).depth === 0 && (words[at] as Word).w === 'select'))
        at++
    for (let i = at + 1; i < words.length; i++) {
      const x = words[i] as Word
      if (x.depth > 0) continue
      const next = (words[i + 1] as Word | undefined)?.w ?? ''
      if (x.w === 'distinct' && i === at + 1) info.distinct = true
      else if (x.w === 'top' && i <= at + 2) info.hasTop = true
      else if (x.w === 'into') info.hasInto = true
      else if (x.w === 'union' || x.w === 'except' || x.w === 'intersect') info.setOperator = true
      else if (x.w === 'order' && next === 'by') info.hasOrderBy = true
      else if (x.w === 'offset' && info.hasOrderBy) info.hasOffset = true
      else if (x.w === 'for' && (next === 'xml' || next === 'json' || next === 'browse')) info.hasFor = true
      else if (x.w === 'option' && (words[i + 1] as Word | undefined)?.t.text === '(') info.hasOption = true
    }
    info.returnsRows = !info.hasInto
    if (info.hasInto) info.effect = 'structure'
  } else if (info.single) {
    info.returnsRows = info.kind === 'exec' ? null : false
    // OUTPUT without INTO sends the changed rows back
    if (info.kind === 'insert' || info.kind === 'update' || info.kind === 'delete' || info.kind === 'merge') {
      const output = words.findIndex((x) => x.depth === 0 && x.w === 'output')
      if (output >= 0) info.returnsRows = null
    }
    if (main === 'dbcc' || main === 'restore' || main === 'fetch') info.returnsRows = null
  } else {
    // several statements: rows come when one of them is a query or runs something
    const queries = words.some(
      (x) => x.w === 'select' || x.w === 'exec' || x.w === 'execute' || x.w === 'fetch',
    )
    info.returnsRows = queries ? null : false
  }
  return info
}

/** The strongest effect any word of the batch stands for, starting from `least`. */
function batchEffect(words: readonly Word[], least: Effect): Effect {
  let effect = least
  for (let i = 0; i < words.length; i++) {
    const { w } = words[i] as Word
    const kind = KIND[w]
    if (kind === undefined || kind === 'control' || kind === 'declare' || kind === 'select') continue
    if (w === 'set') {
      // UPDATE … SET and ON DELETE SET NULL are not the SET statement
      continue
    }
    if (w === 'end' || w === 'else') continue
    effect = stronger(effect, EFFECT[kind])
  }
  // SELECT … INTO makes a table; INSERT INTO, OUTPUT … INTO and FETCH … INTO do not
  let owner = ''
  for (const x of words) {
    if (x.depth > 0) continue
    if (x.w === 'select' || x.w === 'insert' || x.w === 'merge' || x.w === 'output' || x.w === 'fetch')
      owner = x.w
    else if (x.w === 'into' && owner === 'select') effect = stronger(effect, 'structure')
  }
  return effect
}
