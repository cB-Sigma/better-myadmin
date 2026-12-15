/**
 * What a query pipeline needs to know about one statement before running it, read from its words.
 * The tokens are SQLite's own, so the first word found here is the first word SQLite's parser
 * sees: whitespace, comments and stray semicolons before it are skipped as the parser skips them.
 */
import { type Significant, lexSqlite, significant } from './lexer.ts'
import { unquoteSqliteName } from './quote.ts'

export type StatementKind =
  | 'select'
  | 'insert'
  | 'update'
  | 'delete'
  | 'ddl'
  | 'transaction'
  | 'pragma'
  | 'attach'
  | 'detach'
  | 'vacuum'
  | 'explain'
  | 'utility'
  | 'unknown'

export type Effect = 'read' | 'data' | 'structure' | 'session' | 'other'

export interface StatementFacts {
  kind: StatementKind
  /** The first word in upper case ('SELECT', 'CREATE', 'WITH', 'REPLACE'); '' when there is none. */
  keyword: string
  /** The statement starts with WITH; `verb` is the word of the statement the WITH clause belongs to. */
  with: boolean
  /** The word that says what the statement does: `keyword`, or after a WITH clause the next one. */
  verb: string
  /**
   * EXPLAIN or EXPLAIN QUERY PLAN: the rest is described, not run. `kind` is 'explain'. One kind of
   * statement is an exception: SQLite acts on a PRAGMA while it compiles it, so an explained PRAGMA
   * that sets a value sets it. `pragma` says what it is, and `effect` is then 'session'.
   */
  explain: boolean
  /** null: it depends on the statement (a PRAGMA that sets a value may answer it). */
  returnsRows: boolean | null
  effect: Effect
  /** Refused inside a transaction (VACUUM). */
  noTransaction: boolean
  /** Of CREATE, DROP and ALTER: what is made, in upper case ('TABLE', 'UNIQUE INDEX', 'VIRTUAL TABLE'). */
  object: string | null
  /** Clauses at the top level of the statement. */
  hasLimit: boolean
  hasOrderBy: boolean
  compound: boolean
  hasReturning: boolean
  pragma: { schema: string | null; name: string; assigns: boolean } | null
  /**
   * Of ATTACH: the file as written when it is a string constant (null for any other expression),
   * and the name it is attached under (null when the statement does not end with `AS name`).
   */
  attach: { file: string | null; alias: string | null } | null
  /** Of DETACH: the name. */
  detach: string | null
  /** VACUUM … INTO: writes a new database file. */
  vacuumInto: boolean
  transaction: 'begin' | 'commit' | 'rollback' | 'savepoint' | 'release' | null
}

const NONE: StatementFacts = {
  kind: 'unknown',
  keyword: '',
  with: false,
  verb: '',
  explain: false,
  returnsRows: null,
  effect: 'other',
  noTransaction: false,
  object: null,
  hasLimit: false,
  hasOrderBy: false,
  compound: false,
  hasReturning: false,
  pragma: null,
  attach: null,
  detach: null,
  vacuumInto: false,
  transaction: null,
}

/** Pragmas that take an argument in parentheses and only read. */
const READING_PRAGMAS = new Set([
  'table_info',
  'table_xinfo',
  'table_list',
  'index_list',
  'index_info',
  'index_xinfo',
  'foreign_key_list',
  'foreign_key_check',
  'integrity_check',
  'quick_check',
  'function_list',
  'module_list',
  'pragma_list',
  'collation_list',
  'database_list',
  'compile_options',
  'stats',
])

const MAIN_VERBS = new Set(['select', 'values', 'insert', 'replace', 'update', 'delete'])

/** The tokens of a statement the parser would see, without the semicolons before its first word. */
export function statementTokens(text: string): Significant[] {
  const sig = significant(lexSqlite(text))
  let i = 0
  while (i < sig.length && (sig[i] as Significant).token.text === ';') i++
  return sig.slice(i)
}

const nameOf = (s: Significant | undefined): string | null => {
  if (s === undefined) return null
  const k = s.token.kind
  if (k === 'word' || k === 'quoted' || k === 'bracketed' || k === 'backtick' || k === 'string')
    return unquoteSqliteName(s.token.text)
  return null
}

/** What the PRAGMA whose word is at `at` names, and whether it sets a value. */
function pragmaOf(sig: readonly Significant[], at: number): NonNullable<StatementFacts['pragma']> {
  const second = sig[at + 1]
  const dotted = sig[at + 2]?.token.text === '.'
  const name = (dotted ? nameOf(sig[at + 3]) : nameOf(second)) ?? ''
  const after = sig[at + (dotted ? 4 : 2)]?.token.text
  const assigns = after === '=' || (after === '(' && !READING_PRAGMAS.has(name.toLowerCase()))
  return { schema: dotted ? nameOf(second) : null, name: name.toLowerCase(), assigns }
}

export function classifyStatement(text: string): StatementFacts {
  const sig = statementTokens(text)
  const first = sig[0]
  if (first === undefined || first.word === '') return { ...NONE }
  const out: StatementFacts = { ...NONE, keyword: first.word.toUpperCase(), verb: first.word.toUpperCase() }
  let at = 0
  if (first.word === 'explain') {
    out.explain = true
    out.kind = 'explain'
    out.returnsRows = true
    out.effect = 'read'
    const inner = sig[1]?.word === 'query' && sig[2]?.word === 'plan' ? 3 : 1
    if (sig[inner]?.word === 'pragma') {
      out.pragma = pragmaOf(sig, inner)
      if (out.pragma.assigns) out.effect = 'session'
    }
    return out
  }
  if (first.word === 'with') {
    out.with = true
    const main = sig.findIndex((s, i) => i > 0 && s.depth === 0 && MAIN_VERBS.has(s.word))
    if (main < 0) return out
    at = main
    out.verb = (sig[main] as Significant).word.toUpperCase()
  }
  const verb = (sig[at] as Significant).word
  const top = sig.slice(at).filter((s) => s.depth === 0)
  const has = (w: string) => top.some((s) => s.word === w)
  out.hasLimit = has('limit')
  out.hasOrderBy = top.some((s, i) => s.word === 'order' && top[i + 1]?.word === 'by')
  out.compound = has('union') || has('intersect') || has('except')
  out.hasReturning = has('returning')
  const second = sig[at + 1]
  switch (verb) {
    case 'select':
    case 'values':
      out.kind = 'select'
      out.returnsRows = true
      out.effect = 'read'
      break
    case 'insert':
    case 'replace':
      out.kind = 'insert'
      out.returnsRows = out.hasReturning
      out.effect = 'data'
      break
    case 'update':
    case 'delete':
      out.kind = verb
      out.returnsRows = out.hasReturning
      out.effect = 'data'
      break
    case 'create':
    case 'drop':
    case 'alter': {
      out.kind = 'ddl'
      out.returnsRows = false
      out.effect = 'structure'
      const words: string[] = []
      for (const s of sig.slice(at + 1, at + 4)) {
        if (s.word === 'temp' || s.word === 'temporary') continue
        if (s.word === '' || s.word === 'if') break
        words.push(s.word.toUpperCase())
        if (s.word !== 'unique' && s.word !== 'virtual') break
      }
      out.object = words.length > 0 ? words.join(' ') : null
      break
    }
    case 'begin':
    case 'commit':
    case 'end':
    case 'rollback':
    case 'savepoint':
    case 'release':
      out.kind = 'transaction'
      out.returnsRows = false
      out.effect = 'session'
      out.transaction = verb === 'end' ? 'commit' : verb
      break
    case 'pragma': {
      out.kind = 'pragma'
      out.pragma = pragmaOf(sig, at)
      out.returnsRows = out.pragma.assigns ? null : true
      out.effect = out.pragma.assigns ? 'session' : 'read'
      break
    }
    case 'attach': {
      out.kind = 'attach'
      out.returnsRows = false
      out.effect = 'session'
      const from = second?.word === 'database' ? at + 2 : at + 1
      // the alias is what follows the last AS at the top level; the file everything before it
      let as = -1
      for (let i = sig.length - 1; i >= from; i--) {
        const s = sig[i] as Significant
        if (s.depth === 0 && s.word === 'as') {
          as = i
          break
        }
      }
      const end = as < 0 ? sig.length : as
      const one = end - from === 1 ? (sig[from] as Significant).token : null
      const aliasAt = as >= 0 && sig.length - as === 2 ? sig[as + 1] : undefined
      out.attach = {
        file:
          one !== null && one.kind === 'string' && one.unterminated !== true
            ? unquoteSqliteName(one.text)
            : null,
        alias: nameOf(aliasAt),
      }
      break
    }
    case 'detach':
      out.kind = 'detach'
      out.returnsRows = false
      out.effect = 'session'
      out.detach = nameOf(second?.word === 'database' ? sig[at + 2] : second)
      break
    case 'vacuum':
      out.kind = 'vacuum'
      out.returnsRows = false
      out.noTransaction = true
      out.vacuumInto = has('into')
      break
    case 'analyze':
    case 'reindex':
      out.kind = 'utility'
      out.returnsRows = false
      break
    default:
      break
  }
  return out
}
